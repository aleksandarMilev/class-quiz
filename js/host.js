import {
  db,
  ref,
  get,
  update,
  remove,
  onValue,
  onDisconnect,
  runTransaction,
  serverTimestamp,
  signIn,
  serverNow,
  watchConnection,
  isLocal,
  configMissing,
} from "./firebase.js";
import {
  applyQuestion,
  rank,
  validateQuiz,
  questionDurationMs,
  extendDurationMs,
  GRACE_MS,
  MAX_TIME_S,
} from "./scoring.js";
import {
  $,
  esc,
  shapeSvg,
  showScreen,
  fmt,
  connectionBanner,
  prefersReducedMotion,
  errorText,
} from "./ui.js";
import registry from "../quizzes/index.js";

const params = new URLSearchParams(location.search);

const TEST_QUIZ = {
  id: "test-quiz",
  title: "Тестова викторина",
  load: () => import("../tests/fixtures/test-quiz.js"),
};
const quizzes =
  isLocal && params.get("testQuiz") === "1"
    ? [TEST_QUIZ, ...registry]
    : registry;

const PIN_KEY = "klasna-viktorina:host-pin";
const LAST_QUIZ_KEY = "klasna-viktorina:last-quiz";
const TIME_SCALE_KEY = "klasna-viktorina:time-scale";
const TIME_SCALES = [0.5, 1, 1.5, 2]; // must match games/$pin/timeScale in database.rules.json
const RING_LENGTH = 2 * Math.PI * 52;

let uid = null;
let pin = null;
let gameRef = null;
let quiz = null;
// Time multiplier of the attached game. Stored immutably in games/{pin}/timeScale, read back on resume.
let timeScale = 1;
let state = null;
let players = {};
let answers = {};
let answersQ = null;
let stopAnswers = null;
let listeners = [];
let shown = "";
let selectedUid = null;
let ending = false;
let busy = false;
let questionTimer = null;
let frame = null;
let stopConfetti = null;
let wakeLock = null;

init();

async function init() {
  wireUi();
  if (configMissing)
    return fail(
      "Сайтът не е настроен",
      "Попълни js/firebase-config.js с данните от твоя Firebase проект (виж README).",
    );

  try {
    uid = (await signIn()).uid;
  } catch (err) {
    return fail("Неуспешен вход", errorText(err));
  }
  watchConnection(connectionBanner);
  requestWakeLock();

  const resumePin = params.get("pin") || sessionStorage.getItem(PIN_KEY);
  if (resumePin && (await resume(resumePin))) return;
  showSetup();
}

function showSetup(notice = "") {
  const select = $("#quiz-select");
  select.innerHTML = quizzes
    .map((q) => `<option value="${esc(q.id)}">${esc(q.title)}</option>`)
    .join("");
  const last = safeStorage(() => localStorage.getItem(LAST_QUIZ_KEY));
  if (last && quizzes.some((q) => q.id === last)) select.value = last;
  const scale = Number(safeStorage(() => localStorage.getItem(TIME_SCALE_KEY)));
  setChosenTimeScale(TIME_SCALES.includes(scale) ? scale : 1);
  syncTimerControls();
  $("#setup-error").textContent = notice;
  showScreen("setup");
  describeQuiz();
}

async function describeQuiz() {
  const entry = quizzes.find((q) => q.id === $("#quiz-select").value);
  $("#quiz-meta").textContent = "";
  if (!entry) return;
  try {
    const q = (await entry.load()).default;
    const n = q?.questions?.length ?? 0;
    if ($("#quiz-select").value === entry.id)
      $("#quiz-meta").textContent = `${n} ${n === 1 ? "въпрос" : "въпроса"}`;
  } catch {}
}

async function loadQuiz(entry) {
  let q;
  try {
    q = (await entry.load()).default;
  } catch (err) {
    throw new Error(`Файлът на викторината не се зарежда: ${err.message}`);
  }
  const errors = validateQuiz(q);
  if (errors.length)
    throw new Error(
      `Грешка във викторината „${entry.title}“: ${errors.slice(0, 3).join(" ")}`,
    );
  return q;
}

function chosenTimeScale() {
  const value = Number($('input[name="time-scale"]:checked')?.value);
  return TIME_SCALES.includes(value) ? value : 1;
}

function setChosenTimeScale(value) {
  for (const input of document.querySelectorAll('input[name="time-scale"]'))
    input.checked = Number(input.value) === value;
}

/** Timer label + multiplier control follow the timer toggle. */
function syncTimerControls() {
  const on = $("#timer-toggle").checked;
  $("#timer-label").textContent = on ? "Таймер вкл." : "Таймер изкл.";
  $("#time-scale").hidden = !on;
  $("#time-scale").disabled = !on;
}

async function createGame(event) {
  event.preventDefault();
  const button = $("#create-btn");
  const entry = quizzes.find((q) => q.id === $("#quiz-select").value);
  if (!entry || button.disabled) return;
  button.disabled = true;
  $("#setup-error").textContent = "";
  try {
    const q = await loadQuiz(entry);
    const timed = $("#timer-toggle").checked;
    const scale = timed ? chosenTimeScale() : 1;
    const newPin = await reservePin(entry.id, q, timed, scale);
    safeStorage(() => localStorage.setItem(LAST_QUIZ_KEY, entry.id));
    quiz = q;
    timeScale = scale;
    attach(newPin);
  } catch (err) {
    $("#setup-error").textContent = err.code ? errorText(err) : err.message;
  } finally {
    button.disabled = false;
  }
}

async function reservePin(quizId, q, timed, scale) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = String(
      100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000),
    );
    const game = {
      hostUid: uid,
      quizId,
      createdAt: serverTimestamp(),
      timeScale: scale,
      state: {
        phase: "lobby",
        qIndex: 0,
        answerCount: q.questions[0].answers.length,
        duration: 0,
        timed,
      },
    };
    try {
      const result = await runTransaction(
        ref(db, `games/${candidate}`),
        (current) => (current === null ? game : undefined),
        {
          applyLocally: false,
        },
      );
      if (result.committed && result.snapshot.child("hostUid").val() === uid)
        return candidate;
    } catch (err) {
      if (
        !String(err?.code || err?.message)
          .toLowerCase()
          .includes("permission")
      )
        throw err;
    }
  }
  throw new Error("Не успях да създам игра. Опитай пак.");
}

async function resume(candidate) {
  if (!/^\d{6}$/.test(candidate)) return false;
  let game = null;
  try {
    game = (await get(ref(db, `games/${candidate}`))).val();
  } catch {
    game = null;
  }
  if (!game || game.hostUid !== uid) {
    forgetPin();
    return false;
  }
  const entry = quizzes.find((q) => q.id === game.quizId);
  if (!entry) {
    fail(
      "Викторината липсва",
      `Играта използва викторина „${game.quizId}“, която я няма в quizzes/index.js.`,
    );
    return true;
  }
  try {
    quiz = await loadQuiz(entry);
  } catch (err) {
    fail("Грешка във викторината", err.message);
    return true;
  }
  timeScale = TIME_SCALES.includes(game.timeScale) ? game.timeScale : 1; // games created before the multiplier existed: ×1
  attach(candidate);
  return true;
}

function attach(newPin) {
  detach();
  pin = newPin;
  gameRef = ref(db, `games/${pin}`);
  safeStorage(() => sessionStorage.setItem(PIN_KEY, pin));
  setUrlPin(pin);
  renderJoinInfo();
  listeners.push(
    onValue(ref(db, `games/${pin}/players`), (snap) => {
      players = snap.val() || {};
      if (selectedUid && !players[selectedUid]) selectedUid = null;
      render();
    }),
  );
  listeners.push(
    onValue(
      ref(db, `games/${pin}/state`),
      (snap) => onState(snap.val()),
      () => onState(null),
    ),
  );
}

function detach() {
  listeners.forEach((stop) => stop());
  listeners = [];
  watchAnswers(null);
  clearTimers();
  stopConfetti?.();
  pin = null;
  gameRef = null;
  state = null;
  players = {};
  shown = "";
  selectedUid = null;
  ending = false;
}

function forgetPin() {
  safeStorage(() => sessionStorage.removeItem(PIN_KEY));
  setUrlPin(null);
}

function onState(next) {
  if (!next) {
    if (pin) {
      detach();
      forgetPin();
      showSetup("Играта беше изтрита.");
    }
    return;
  }
  state = next;
  watchAnswers(
    state.phase === "question" || state.phase === "reveal"
      ? state.qIndex
      : null,
  );
  render();
}

function watchAnswers(qIndex) {
  if (qIndex === answersQ) return;
  stopAnswers?.();
  stopAnswers = null;
  answers = {};
  answersQ = qIndex;
  if (qIndex === null) return;
  stopAnswers = onValue(ref(db, `games/${pin}/answers/${qIndex}`), (snap) => {
    answers = snap.val() || {};
    render();
  });
}

function render() {
  if (!state || !quiz) return;
  const key = `${state.phase}:${state.qIndex}`;
  const entering = key !== shown;
  shown = key;
  if (state.phase !== "question") clearTimers();
  switch (state.phase) {
    case "lobby":
      renderLobby();
      break;
    case "question":
      renderQuestion(entering);
      break;
    case "reveal":
      renderReveal();
      break;
    case "leaderboard":
      renderLeaderboard();
      break;
    case "ended":
      renderEnd(entering);
      break;
  }
  if (entering) {
    showScreen(state.phase);
    if (document.activeElement instanceof HTMLButtonElement)
      document.activeElement.blur();
  }
}

function renderJoinInfo() {
  const joinUrl = new URL(`play.html?pin=${pin}`, location.href).href;
  $("#pin").textContent = pin;
  $("#join-url").textContent = joinUrl.replace(/^https?:\/\//, "");
  const box = $("#qr");
  box.innerHTML = "";
  if (window.QRCode) {
    new window.QRCode(box, {
      text: joinUrl,
      width: 640,
      height: 640,
      colorDark: "#1a1340",
      colorLight: "#ffffff",
      correctLevel: window.QRCode.CorrectLevel.M,
    });
    box.title = joinUrl;
  } else {
    box.hidden = true;
  }
}

function playerEntries() {
  return Object.entries(players).sort(
    ([, a], [, b]) => (a.joinedAt || 0) - (b.joinedAt || 0),
  );
}

function renderLobby() {
  $("#lobby-title").textContent = quiz.title;
  const entries = playerEntries();
  $("#player-list").innerHTML = entries
    .map(
      ([
        id,
        p,
      ]) => `<li class="player-chip${p.online ? "" : " offline"}" data-uid="${esc(id)}">
        <button class="name" type="button" aria-expanded="${selectedUid === id}">${esc(p.name)}</button>
        ${selectedUid === id ? '<button class="kick" type="button">Премахни</button>' : ""}
      </li>`,
    )
    .join("");
  $("#player-count").textContent = entries.length;
  $("#player-count-label").textContent =
    entries.length === 1 ? "играч" : "играчи";
  $("#start-btn").disabled = entries.length === 0;
  $("#lobby-empty").hidden = entries.length > 0;
}

function tilesHtml(question, correct = null) {
  return question.answers
    .map(
      (
        text,
        i,
      ) => `<div class="tile c${i}${i === correct ? " correct" : ""}" data-index="${i}">
        ${shapeSvg(i)}<span class="tile-text">${esc(text)}</span>${i === correct ? '<span class="tile-mark" aria-label="верен отговор">✓</span>' : ""}
      </div>`,
    )
    .join("");
}

function counterText() {
  return `${state.qIndex + 1} / ${quiz.questions.length}`;
}

function progressWidth() {
  return `${((state.qIndex + 1) / quiz.questions.length) * 100}%`;
}

function answerStats() {
  const ids = Object.keys(players);
  const answered = ids.filter((id) => answers[id]);
  const expected = ids.filter((id) => players[id].online || answers[id]);
  const online = ids.filter((id) => players[id].online);
  return {
    answered: answered.length,
    expected: expected.length,
    allAnswered: online.length > 0 && online.every((id) => answers[id]),
  };
}

function renderQuestion(entering) {
  const question = quiz.questions[state.qIndex];
  if (entering) {
    ending = false;
    $("#q-counter").textContent = counterText();
    $("#q-progress").style.width = progressWidth();
    $("#q-text").textContent = question.q;
    $("#q-tiles").innerHTML = tilesHtml(question);
    $("#ring").hidden = !state.timed;
  }
  const extend = $("#extend-btn");
  extend.hidden = !state.timed;
  extend.disabled = !canExtend();
  const stats = answerStats();
  $("#answered").textContent =
    `Отговориха: ${stats.answered} / ${stats.expected}`;
  if (state.timed) startCountdown();
  if (answersQ === state.qIndex && stats.allAnswered) endQuestion();
}

function startCountdown() {
  clearTimers();
  const deadline = state.startedAt + state.duration;
  const ringFg = $("#ring-fg");
  ringFg.style.strokeDasharray = RING_LENGTH;
  const draw = () => {
    const left = Math.max(0, deadline - serverNow());
    const seconds = Math.ceil(left / 1000);
    $("#ring-text").textContent = seconds;
    ringFg.style.strokeDashoffset = RING_LENGTH * (1 - left / state.duration);
    $("#ring").classList.toggle("low", seconds <= 5);
    if (left > 0) frame = requestAnimationFrame(draw);
    else $("#extend-btn").disabled = true;
  };
  draw();
  questionTimer = setTimeout(
    endQuestion,
    Math.max(0, deadline - serverNow()) + GRACE_MS + 150,
  );
}

function clearTimers() {
  clearTimeout(questionTimer);
  cancelAnimationFrame(frame);
  questionTimer = null;
  frame = null;
}

function renderReveal() {
  const question = quiz.questions[state.qIndex];
  const correct = state.correct ?? question.correct;
  $("#r-counter").textContent = counterText();
  $("#r-progress").style.width = progressWidth();
  $("#r-text").textContent = question.q;
  $("#r-tiles").innerHTML = tilesHtml(question, correct);
  $("#explain").textContent = question.explain || "";
  $("#explain").hidden = !question.explain;

  const counts = question.answers.map(() => 0);
  for (const a of Object.values(answers))
    if (counts[a.choice] !== undefined) counts[a.choice]++;
  const max = Math.max(1, ...counts);
  $("#chart").innerHTML = counts
    .map(
      (
        n,
        i,
      ) => `<div class="bar${i === correct ? "" : " dim"}" data-index="${i}" data-count="${n}">
        <span class="bar-count">${n}</span>
        <div class="bar-fill c${i}" style="height:${(n / max) * 100}%"></div>
        <div class="bar-base c${i}">${shapeSvg(i)}${i === correct ? '<span class="sr-only">верен</span>' : ""}</div>
      </div>`,
    )
    .join("");
  const right = Object.entries(answers).filter(
    ([id, a]) => players[id] && a.choice === correct,
  ).length;
  $("#r-answered").textContent =
    `Верни: ${right} / ${Object.keys(players).length}`;
}

function renderLeaderboard() {
  const top = rank(players).slice(0, 5);
  $("#leader-list").innerHTML = top.length
    ? top
        .map(
          (
            p,
          ) => `<li class="leader-row${p.rank === 1 ? " first" : ""}" data-uid="${esc(p.uid)}" data-name="${esc(p.name)}" data-score="${p.score}" data-rank="${p.rank}">
            <span class="r">${p.rank}</span><span class="n">${esc(p.name)}</span>
            <span class="g">${p.lastGain ? `+${fmt(p.lastGain)}` : ""}</span><span class="s">${fmt(p.score)}</span>
          </li>`,
        )
        .join("")
    : '<li class="hint">Няма играчи.</li>';
  const last = state.qIndex >= quiz.questions.length - 1;
  $("#next-btn").textContent = last ? "Към финала" : "Следващ въпрос";
}

function renderEnd(entering) {
  const ranked = rank(players);
  $("#end-title").textContent = ranked.length ? "Край на играта!" : "Край";
  const podium = [ranked[1], ranked[0], ranked[2]];
  $("#podium").innerHTML = podium
    .map((p, slot) =>
      p
        ? `<div class="step step-${[2, 1, 3][slot]}">
            <span class="who">${esc(p.name)}</span><span class="pts">${fmt(p.score)}</span>
            <div class="block">${p.rank}</div>
          </div>`
        : '<div class="step"></div>',
    )
    .join("");
  $("#final-list").innerHTML = ranked
    .map(
      (
        p,
      ) => `<li data-uid="${esc(p.uid)}" data-name="${esc(p.name)}" data-score="${p.score}" data-rank="${p.rank}">
        <span>${p.rank}.</span><span class="n">${esc(p.name)}</span><b>${fmt(p.score)}</b>
      </li>`,
    )
    .join("");
  if (entering) {
    onDisconnect(gameRef)
      .remove()
      .catch(() => {});
    startConfetti();
  }
}

async function startGame() {
  if (state?.phase !== "lobby" || !Object.keys(players).length) return;
  await step(() => openQuestion(0));
}

function openQuestion(i) {
  const question = quiz.questions[i];
  const duration = state.timed ? questionDurationMs(question.time, timeScale) : 0;
  return update(ref(db, `games/${pin}/state`), {
    phase: "question",
    qIndex: i,
    startedAt: serverTimestamp(),
    duration, // grows with "+15 с"; the deadline is startedAt + duration
    baseDuration: duration, // never changes during the question; speed points use it
    answerCount: question.answers.length,
    correct: null,
  });
}

function canExtend() {
  return (
    state?.phase === "question" &&
    state.timed &&
    !ending &&
    state.duration < MAX_TIME_S * 1000 &&
    state.startedAt + state.duration > serverNow()
  );
}

/** "+15 с": moves the current question's deadline; phones and the ring follow the new `duration`. */
async function extendQuestion() {
  if (!canExtend()) return;
  await step(() =>
    update(ref(db, `games/${pin}/state`), {
      duration: extendDurationMs(state.duration),
    }),
  );
}

/** Ends the current question: scores every player and reveals the answer in ONE multi-path update. */
async function endQuestion() {
  if (ending || state?.phase !== "question") return;
  ending = true;
  clearTimers();
  const qIndex = state.qIndex;
  const question = quiz.questions[qIndex];
  try {
    const latest =
      (await get(ref(db, `games/${pin}/answers/${qIndex}`))).val() || {};
    const scored = applyQuestion(players, latest, question, state);
    const changes = {
      "state/phase": "reveal",
      "state/correct": question.correct,
    };
    for (const [id, r] of Object.entries(scored)) {
      changes[`players/${id}/score`] = r.score;
      changes[`players/${id}/streak`] = r.streak;
      changes[`players/${id}/lastGain`] = r.lastGain;
    }
    await update(gameRef, changes);
  } catch (err) {
    console.error(err);
    ending = false;
  }
}

async function next() {
  if (!state) return;
  if (state.phase === "reveal") {
    await step(() =>
      update(ref(db, `games/${pin}/state`), { phase: "leaderboard" }),
    );
  } else if (state.phase === "leaderboard") {
    const nextIndex = state.qIndex + 1;
    await step(() =>
      nextIndex < quiz.questions.length
        ? openQuestion(nextIndex)
        : update(ref(db, `games/${pin}/state`), { phase: "ended" }),
    );
  }
}

async function step(action) {
  if (busy) return;
  busy = true;
  try {
    await action();
  } catch (err) {
    console.error(err);
  } finally {
    busy = false;
  }
}

async function newGame() {
  const oldRef = gameRef;
  detach();
  forgetPin();
  showSetup();
  if (oldRef) await remove(oldRef).catch(() => {});
}

function kick(playerUid) {
  selectedUid = null;
  remove(ref(db, `games/${pin}/players/${playerUid}`)).catch((err) =>
    console.error(err),
  );
}

function wireUi() {
  $("#setup-form").addEventListener("submit", createGame);
  $("#quiz-select").addEventListener("change", describeQuiz);
  $("#timer-toggle").addEventListener("change", syncTimerControls);
  $("#time-scale").addEventListener("change", () => {
    const scale = chosenTimeScale();
    safeStorage(() => localStorage.setItem(TIME_SCALE_KEY, String(scale)));
  });
  $("#start-btn").addEventListener("click", startGame);
  $("#reveal-btn").addEventListener("click", endQuestion);
  $("#extend-btn").addEventListener("click", (e) => {
    e.currentTarget.blur(); // otherwise the next Space/Enter would press "+15 с" again instead of "Покажи отговора"
    extendQuestion();
  });
  $("#to-leaderboard-btn").addEventListener("click", next);
  $("#next-btn").addEventListener("click", next);
  $("#new-game-btn").addEventListener("click", newGame);
  $("#fullscreen-btn").addEventListener("click", toggleFullscreen);

  $("#player-list").addEventListener("click", (e) => {
    const chip = e.target.closest(".player-chip");
    if (!chip) return;
    if (e.target.closest(".kick")) return kick(chip.dataset.uid);
    selectedUid = selectedUid === chip.dataset.uid ? null : chip.dataset.uid;
    renderLobby();
  });

  document.addEventListener("keydown", (e) => {
    if (
      e.target.closest?.("input, select, textarea, button, a") ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey
    )
      return;
    if (e.code === "KeyF") {
      e.preventDefault();
      toggleFullscreen();
    } else if (e.code === "Equal" || e.code === "NumpadAdd" || e.key === "+") {
      // "+" (the =/+ key or numpad +): add 15 s to the current question.
      if (document.body.dataset.current === "question") {
        e.preventDefault();
        extendQuestion();
      }
    } else if (e.code === "Space" || e.key === "Enter") {
      const button = $(
        `[data-screen="${document.body.dataset.current}"] [data-primary]`,
      );
      if (button && !button.disabled) {
        e.preventDefault();
        button.click();
      }
    }
  });

  addEventListener("pagehide", () => {
    if (state?.phase === "ended" && gameRef) remove(gameRef).catch(() => {});
  });
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  else document.documentElement.requestFullscreen?.().catch(() => {});
}

async function requestWakeLock() {
  try {
    wakeLock = await navigator.wakeLock?.request("screen");
  } catch {}
}

document.addEventListener("visibilitychange", () => {
  if (
    document.visibilityState === "visible" &&
    (!wakeLock || wakeLock.released)
  )
    requestWakeLock();
});

function setUrlPin(value) {
  const url = new URL(location.href);
  if (value) url.searchParams.set("pin", value);
  else url.searchParams.delete("pin");
  history.replaceState(null, "", url);
}

function fail(title, text) {
  $("#error-title").textContent = title;
  $("#error-text").textContent = text;
  showScreen("error");
}

function safeStorage(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

function startConfetti() {
  stopConfetti?.();
  if (prefersReducedMotion()) return;
  const canvas = $("#confetti");
  const ctx = canvas.getContext("2d");
  const colors = [
    "#e2364b",
    "#2f6fe0",
    "#e8a417",
    "#1f9e5a",
    "#ffffff",
    "#f5c542",
  ];
  const resize = () => {
    canvas.width = innerWidth * devicePixelRatio;
    canvas.height = innerHeight * devicePixelRatio;
  };
  resize();
  addEventListener("resize", resize);
  const pieces = Array.from({ length: 180 }, () => ({
    x: Math.random() * canvas.width,
    y: -Math.random() * canvas.height,
    w: (6 + Math.random() * 8) * devicePixelRatio,
    h: (10 + Math.random() * 10) * devicePixelRatio,
    vy: (2 + Math.random() * 3) * devicePixelRatio,
    vx: (Math.random() - 0.5) * 2 * devicePixelRatio,
    a: Math.random() * Math.PI,
    va: (Math.random() - 0.5) * 0.2,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));
  const until = performance.now() + 7000;
  let id;
  const tickFrame = (now) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      p.a += p.va;
      if (p.y > canvas.height && now < until) p.y = -p.h;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.a);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    if (now < until + 4000) id = requestAnimationFrame(tickFrame);
    else stopConfetti();
  };
  id = requestAnimationFrame(tickFrame);
  stopConfetti = () => {
    cancelAnimationFrame(id);
    removeEventListener("resize", resize);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    stopConfetti = null;
  };
}

if (isLocal)
  window.__host = {
    get pin() {
      return pin;
    },
    get state() {
      return state;
    },
  };
