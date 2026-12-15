# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A live classroom quiz game (Kahoot-style): `host.html` runs on the projector, students join on phones via `play.html`. Static site with plain HTML/CSS/ES modules: no build step, no framework, no bundler. Hosted on GitHub Pages. Real-time sync uses Firebase Realtime Database + Anonymous Auth. npm is used only for dev tooling (emulators and tests).

- **UI text is Bulgarian; code, comments and README are English.** Keep user-facing strings (including `validateQuiz` errors) in Bulgarian.
- Firebase JS SDK **13.2.0** is loaded from the gstatic CDN, and its URLs appear **only** in `js/firebase.js`. Every other module imports Firebase functions through `js/firebase.js` re-exports. The npm `firebase` devDependency must stay on the same version; it's only for tests.
- `js/firebase-config.js` holds the public web config. These values aren't secrets. Security comes from `database.rules.json`.

## Commands

Requires Node 22+ and Java 21+ (for the Firebase emulators).

```bash
npm run emulators      # auth :9099, database :9000, emulator UI :4000 (project demo-klasna-viktorina)
npm run serve          # static server at http://127.0.0.1:5173 (no cache)

npm run test:unit      # node --test tests/scoring.test.js — no emulator needed
npm run test:rules     # security rules tests; starts the database emulator itself
npm run test:e2e       # Playwright: host + 5 phones, full game; starts auth+database emulators
npm test               # all three

# single test
node --test --test-name-pattern="streak bonus" tests/scoring.test.js
npx firebase emulators:exec --only database --project demo-klasna-viktorina "node --test --test-name-pattern=\"<name>\" tests/rules.test.js"
npx playwright install chromium   # once, before e2e
```

On `localhost`/`127.0.0.1` the app **always** connects to the emulators and ignores `firebase-config.js`, so local runs never touch production.

Windows gotcha: if a test run leaves `Port 9000 is not open`, a stray `java.exe` from the emulator is still running. This happens when Oracle's `javapath` shim is first on PATH.

## Architecture

**Modules** (`js/`):

- `firebase.js`: Firebase init, emulator switch (`isLocal`), anonymous `signIn()`, `serverNow()` (built on `.info/serverTimeOffset`), `watchConnection()`, and re-exports of the database functions.
- `scoring.js`: pure logic with no DOM and no Firebase (`pointsFor`, `streakBonus`, `isLate`, `applyQuestion`, `rank`, `validateQuiz`). It runs unchanged in the browser and in `node --test`, so keep it free of imports.
- `host.js`: the authoritative game controller, a single big module with module-level state.
- `play.js`: the phone client.
- `ui.js`: shared DOM helpers (shapes, colors, `esc`, `showScreen`).

**Data model** at `games/{pin}` (6-digit PIN, reserved with a transaction so an existing game is never overwritten):

- `hostUid`, `quizId`, `createdAt`, `timeScale` (time multiplier 0.5/1/1.5/2, optional, defaults to 1): written once in the creation transaction, immutable, readable only by the host. `resume()` reads `timeScale` from here.
- `state`: `{ phase, qIndex, startedAt, duration, baseDuration, answerCount, timed, correct }`. Phases run `lobby → question → reveal → leaderboard → (question …) → ended`. Only the host writes `state`. `duration` is the current total, which grows with each „+15 с“ (max 600000). `baseDuration` is the duration the question opened with (`question.time × timeScale`, clamped to 3–600 s) and never changes during the question.
- `players/{uid}`: `{ name, joinedAt, online, score, streak, lastGain }`. Players create their own entry and may change only `name` and `online`. Only the host writes `score`, `streak` and `lastGain`.
- `answers/{qIndex}/{uid}`: `{ choice, at }`. Each player writes once, only while that question is open, and `at` must be `serverTimestamp()`.

**Key invariants (enforced in `database.rules.json`; keep the rules and the code in sync):**

- Phones never receive question text or the correct answer before the reveal. `state` carries only `answerCount` (the number of buttons); the question content lives in the quiz file, which only the host loads. `state.correct` is written at reveal time.
- The host scores everything. `endQuestion()` in `host.js` reads the answers, runs `applyQuestion`, and writes `state/phase = reveal`, `state/correct` and every player's score/streak/lastGain in **one atomic multi-path update**.
- Timing uses server timestamps only. An answer later than `startedAt + duration + GRACE_MS` (500 ms) scores 0, where `duration` is the extended deadline. Speed points use `baseDuration`, so added time never lowers anyone's points. The answer rules don't check the deadline, only the phase: lateness is decided only in `scoring.js`.
- Phones key their time bar on `duration` as well as the question (`timerKey` in `play.js`), so an extension is picked up live.
- The rules are allow-list style (`$other: { ".validate": false }`). A new field in `state` or `players` must be added to the rules, or writes will fail with `permission_denied`.
- Host resume: the PIN is kept in `sessionStorage` (`klasna-viktorina:host-pin`) and in `?pin=`, so a reloaded host tab reattaches to the running game.

## Quizzes

- Each quiz is one file `quizzes/<id>.js` that does `export default { id, title, questions: [{ q, answers (2–4), correct (0-based), time (3–600 s), explain? }] }`. The `id` must match the file name and its registry entry.
- `quizzes/index.js` is the registry that the host's quiz picker shows. Only quizzes listed there are offered. Files that aren't registered (several exist) are kept on purpose and simply not shown. Commit messages sometimes call this file "main.js".
- `npm run test:unit` loads and validates **every registered quiz**, so run it after editing a quiz or the registry.
- The e2e test uses only `tests/fixtures/test-quiz.js`, which `host.html?testQuiz=1` injects (honored only on localhost). Changing real quizzes never breaks e2e.

## Working rules

- **Never commit, push or create branches.** The human reviews and commits.
- **Definition of done:** `npm test` passes in full (unit + rules + e2e). If you can't run it, say so explicitly. Don't claim it passes.
- **Plan first:** for any non-trivial change, list the files you'll touch and the approach before editing.
- **Every feature ships with a test.** Use e2e (`tests/e2e.spec.js`) for user-visible flows, `tests/rules.test.js` for any data-model change, and `tests/scoring.test.js` for pure logic. Extend `tests/fixtures/test-quiz.js` if the feature needs new quiz fields. Never edit real quizzes to make tests pass.
- **Data-model changes are three-part:** code + `database.rules.json` (allow-list, including `$other` handling) + rules tests for both allowed and rejected writes.
- **Security invariant is non-negotiable:** nothing in `state`, `players` or anywhere readable by phones may reveal question text or the correct answer before the reveal phase. If a feature seems to need it, stop and ask.
- **No new runtime dependencies, frameworks or build steps.** Anything for the browser must load as an ES module from a pinned CDN URL, in one place only, like `js/firebase.js`. Ask before adding one.
- **Quiz format changes must stay backward-compatible.** Existing files in `quizzes/` must keep validating without edits. New fields are optional, with defaults in `validateQuiz`.
- **UI must work on small phones (360 px wide) and on a projector.** Large touch targets on `play.html`, readable at a distance on `host.html`.
- **Bulgarian UI strings, English code.** This includes new error messages and button labels.
- **Keep `scoring.js` pure:** no imports, no DOM, no Firebase.
- **Don't refactor unrelated code** (e.g., splitting `host.js`) unless the task asks for it.
- **At the end, report:** what changed (file list), how it was tested, and anything I should check manually with a real phone.
