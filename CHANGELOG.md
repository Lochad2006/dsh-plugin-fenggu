# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Package renamed from the local-only `@local/dsh-fenggu` to the publishable
  `dsh-fenggu`. The bundle id, the `cordis.patch.yml` row name, the client
  bundle id, and every documentation example now use the new name; historical
  entries below keep the old name where they describe the package as it was.
- Removed `"private": true`, added `author`, `repository`, `homepage`, `bugs`,
  `main`, an expanded `files` list, and the `deepseek-harness`, `dsh-plugin`,
  `plugin`, `scheduler`, `peak`, `off-peak`, `token-cost`, and `bundle`
  keywords so the package can be published and installed from GitHub.
- Added the open-source repository files: `LICENSE` (MIT), `README.md`
  (English), `README.zh-CN.md` (Chinese), `CONTRIBUTING.md`, `SECURITY.md`,
  `.gitignore`, and a GitHub Actions CI workflow.

## [0.2.1] - 2026-12-11

### Fixed

- Off-peak wake-up when only a notice turn was blocked by the gate: releasing the
  `agent/pre-step` gate only resumes the turn that was waiting on it, and a turn
  that merely processes injected notices (the peak notice or `subagent-settled`)
  ends as `completed` without resuming the interrupted task. `settle()` no longer
  assumes “gate released ⇒ the turn continues by itself”: after releasing the
  gate it reads `agent.inbox.nextTurn` and, when it is empty **and** the session
  still carries its pause mark, sends one `followup` (`MANUAL_RELEASE_PROMPT` for
  a manual `/fenggu release`, otherwise `resumePrompt`) instead of only deleting
  the pause record. When pending messages remain, no followup is sent, so a
  duplicate turn is never created; when the pause mark is already gone (task
  completed or user stopped), the record is dropped without waking.
- `test/engine.test.js`: the former “gate-released sessions receive no followup”
  case encoded the buggy behaviour and is rewritten to the three inbox/pause-mark
  outcomes (empty → exactly one followup, pending messages → none, pause mark
  revoked → none). `createFakeHost().addAgent()` now accepts an `inbox` override.

## [0.2.0] - 2026-12-10

### Added

- Settings UI: the Settings panel gains a **Peak/off-peak scheduling** section
  (`settings.section`, id `fenggu`, order 65, half-moon icon) and the
  `dsh-plugin-fenggu` row on the Plugins page gains a **Configure** action that
  opens the same page. The form edits all nine volatile config fields
  (`enabled`, `dryRun`, `timeZone`, `peakWindows`, `holidays`,
  `pauseSubagents`, `pauseGoals`, `resumePrompt`, `tickMs`) with zh/en labels,
  per-field hints, inline validation, an “overridden” badge, per-field and bulk
  reset to the inherited layer, save/discard actions, a read-only state, and a
  loading/unavailable state. Saves are written only to the profile user layer
  through `ctx.configForms`; because every field is volatile, a change takes
  effect on the next tick without a plugin restart.
- Host-side settings page policy: `registerSettingsPolicy(ctx)` registers
  `settings.configure({ auto: false })` under the plugin's own fiber when the
  optional `settings` service is available, and is a no-op when it is not.

### Changed

- README (English and Chinese) documents the Settings UI: entry points, field
  groups, save behaviour, read-only/unavailable states, and its equivalence to
  the `/fenggu` command and manual `cordis.patch.yml` configuration.

## [0.1.5]

### Changed

- Renamed the package and the GitHub repository to `dsh-plugin-fenggu`. The
  package name, the `repository` / `homepage` / `bugs` URLs, the
  `cordis.patch.yml` row name, the client bundle id, and every
  documentation/install example now use the new name; entries below keep the
  old `dsh-fenggu` name where they describe the package as it was.

## [0.1.4]

### Added

- Sidebar integration: the Web left-sidebar session “…” menu now offers an
  off-peak scheduling item (`ctx.contextMenus` `session` target, order 500),
  with a half-moon icon, zh/en labels, success toasts, a disabled
  “unavailable” placeholder, and hiding when the injected token is absent
  (e.g. Desktop `file://` pages).
- Host JSON routes `GET /fenggu/state?sessionId=<id>` and
  `POST /fenggu/mark`, projector and validation helpers, uniform JSON error
  responses, and route registration/teardown that rolls back on partial
  failure.
- Process-local authentication for those routes: a `randomUUID()` token is
  generated on activation, injected only into the index HTML through
  `webServer.tapIndex()` (`window.__DSH_FENGGU__`), and required in the
  `x-fenggu-token` header; `x-fenggu-client: 1` is a diagnostic marker, not a
  credential. The token is never written to disk, logs, or config.
- Manual phase override: `/fenggu hold`, `/fenggu release`, and
  `/fenggu auto`. They are process-local, never persisted, and never change
  the “next automatic switch” real-time display.
- `dryRun` mode, which logs intended actions without cancelling, pausing
  goals, injecting, sending followups, installing gates, or setting pause
  marks.
- Configurable `peakWindows`, `holidays`, `timeZone`, `pauseSubagents`,
  `pauseGoals`, `resumePrompt`, and `tickMs`, all volatile (picked up without
  a restart).
- 2027 official holiday table (29 days, expanded from the State Council
  notice).
- A real JSON storage-backend integration test, and static client-bundle
  constraint tests.

### Fixed

- Off-peak wake no longer wakes sessions whose task already completed or was
  stopped by the user: the plugin now keeps a separate pause-mark table
  (`pause_marks`) that is set only when a session is actually frozen at peak
  and needed for a resume, and is cleared on `completed`, `aborted(user)`,
  `unmark`, and `session/not-found`.
- Persistence: stale entries (`pausedAt` / `markedAt` older than 24 hours) are
  discarded on load from both memory and store; the unit version stays `1`
  and missing tables are treated as empty for backward compatibility.
- Resume failures keep their record and retry; the first 10 failures warn
  individually, later retries are silent, and the record is never removed
  except for a missing/archived session.
- The pre-step gate never returns a reject-type result, so claimed inbox
  messages are not silently dropped at `turn/end`; a user abort rethrows
  `signal.reason` so the loop's abort path returns the claims to the queue.
- Duplicate route registration throws (and is not swallowed); the disposer
  still removes only the routes registered by that call.

### Changed

- Scheduled marks and pause marks are two independent concepts with distinct
  lifecycles, documented in the README and covered by tests.
- The status text and tool JSON report the pause-mark count (`pauseMarked`).

## [0.1.3]

### Fixed

- Corrected wake behaviour and record cleanup for sessions resumed off-peak,
  including avoiding duplicate followups for sessions that were still waiting
  on the gate.
- Hardened the gate release paths on unmark, plugin disable, plugin unload,
  and user abort.

## [0.1.2]

### Added

- Goal pause/resume (`pauseGoals`) with revision handling.
- Subagent coverage (`pauseSubagents`): descendants of a marked root are
  managed as well, with cycle protection on the parent chain.
- `agent/created` catch-up recovery and `agent/disposed` gate release.
- 24-hour stale-record dropping on startup.

### Fixed

- Idempotent repeated ticks within the same phase interval.
- Goal revision conflicts no longer block session resume.

## [0.1.1]

### Added

- `dryRun` mode and configurable peak windows / holidays / time zone.
- `status`, `list`, `mark`, and `unmark` actions on both the command and the
  tool.

### Fixed

- Storage unit table names now match the KV `UNIT_NAME_RE` contract
  (`pause_marks` with an underscore), so the real JSON backend can open the
  unit instead of falling back to memory state.

## [0.1.0]

### Added

- Initial implementation (under the old local name `@local/dsh-fenggu`): mark
  sessions manually, pause marked root sessions and their subagents at
  DeepSeek peak hours with `cancel({kind:'hook'}, {keepInbox:true})`, gate
  their next `pre-step`, and resume them off-peak with a followup.
- `/fenggu` command and `fenggu` tool entry points.
- KV persistence for scheduling marks and pause records.
