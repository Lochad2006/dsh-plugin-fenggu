# dsh-plugin-fenggu — peak/off-peak auto-scheduler for DeepSeek Harness

**English** | [中文](README.zh-CN.md)

DeepSeek API charges double during peak hours. This plugin lets you **manually mark** the sessions you want to save on: a marked session is paused automatically at peak (together with its subagents) and resumed automatically off-peak, while **unmarked sessions are never touched**.

![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![node: 20+](https://img.shields.io/badge/node-20%2B-brightgreen.svg)

- Plugin type: Host plugin + Web client half (no third-party dependencies, no build step, plain ESM)
- Version: `0.1.5`
- Runtime: DeepSeek Harness `0.2.3-alpha.3` (`engines.dsh: ^0.2.3-alpha.3`)
- Entry points: the `/fenggu` command, the `fenggu` tool, and the Web sidebar “…” session menu — all three share one engine implementation
- License: [MIT](LICENSE)

## Features

- **Per-session marking**: marks are explicit, manual, and revocable at any time. Unmarked sessions produce no `cancel` / `inject` / `followup` at all.
- **Peak-hour stop-loss**: a marked root session and its subagents (following `parentSession`) are cancelled immediately at peak with `cancel({kind:'hook'}, {keepInbox:true})`, so queued messages are kept rather than dropped.
- **Off-peak resume**: only roots that still carry the plugin's “pause mark” are woken. Sessions whose task completed, or that the user stopped, are not woken for nothing.
- **Pre-step gate**: the next `pre-step` of a managed session awaits an off-peak gate, so a message sent during peak waits for off-peak instead of being lost.
- **Two independent kinds of marks**: the user maintains the scheduling mark; the plugin maintains the pause mark. Their meaning and lifecycle are different.
- **Three consistent entry points**: the `/fenggu` command, the `fenggu` tool, and the Web sidebar menu all go through the same implementation.
- **Configurable**: peak windows, holidays, time zone, subagent/goal behaviour, and tick interval are all configurable; changes apply on the next tick.
- **Persistent**: marks, pause records, and pause marks live in a `storage` KV unit and are reconciled against the current phase after a restart.
- **Safe Web integration**: the routes behind the sidebar menu require a process-local token that is injected only into the same-origin index page, is never written to disk or logs, and is rotated on reload.

## Peak/off-peak definition

The defaults are **exactly DeepSeek's official peak hours** (<https://api-docs.deepseek.com/quick_start/pricing/>):

| Item | Official wording | Plugin default |
| --- | --- | --- |
| Peak | UTC 01:00–04:00 and 06:00–10:00, Monday to Friday, excluding Chinese public holidays | `Asia/Shanghai` Monday–Friday `09:00–12:00` and `14:00–18:00` |
| Off-peak | Everything else (including whole weekend and holiday days) | Any time outside the windows above |
| Price gap | Off-peak price = half the peak price | — |

The default `holidays` value expands the State Council notice of 2026-11-05 (“Notice on the arrangement of public holidays in 2027”, Guobanfamingdian [2026] No. 10) day by day into **29 days**:

- New Year: 2027-01-01 to 01-03 (3 days)
- Spring Festival: 2027-02-05 to 02-13 (9 days)
- Qingming: 2027-04-03 to 04-05 (3 days)
- Labour Day: 2027-05-01 to 05-05 (5 days)
- Dragon Boat: 2027-06-09 (1 day)
- Mid-Autumn: 2027-09-15 (1 day)
- National Day: 2027-10-01 to 10-07 (7 days)

**Make-up workdays** (2027-01-31, 2027-02-14, 2027-05-08, 2027-09-26, 2027-10-09) already fall on weekends; under the official literal “Monday to Friday” rule they remain off-peak, and this plugin **does not implement make-up-day logic**. The holiday table covers 2027 only; update it after the year rolls over (the plugin does not fail when the table is out of date — it simply treats weekdays as potentially peak).

## Installation

Install through the DeepSeek Harness plugin manager. Pick one of three ways:

### 1. From a local directory (development / local link)

Pass the absolute directory as the install target with the `plugin_manager` tool:

```json
{ "action": "install_bundle", "target": "/path/to/dsh-plugin-fenggu" }
```

Manual equivalent — add to the profile's `package.json`:

```json
{
  "dependencies": { "dsh-plugin-fenggu": "link:/path/to/dsh-plugin-fenggu" },
  "dsh": { "profile": { "bundles": ["...", "dsh-plugin-fenggu"] } }
}
```

then let DSH reload the profile. The package is plain ESM with no build step, so a `link:` install needs no `allowBuilds` approval.

### 2. From GitHub

```json
{ "action": "install_bundle", "target": "github:Lochad2006/dsh-plugin-fenggu" }
```

The package ships **no** `build` / `prepare` script, so installing from Git never triggers a build-script approval (`allowBuilds`).

### 3. Manually

Open the Web UI → **Plugins** → **Add plugin** → select this directory (or paste the GitHub address), then enable `dsh-plugin-fenggu` in the plugin list.

### Uninstall

Use the plugin manager's remove operation (`remove_bundle` in `plugin_manager`, or the Plugins page). Uninstalling resets every gate, and messages that were waiting continue in their original turn; the three tables in `storages/fenggu.json` (`marks` / `paused` / `pause_marks`) are **not** deleted and are read back if you reinstall.

## Usage

### Sidebar menu

In the Web UI, the “…” menu on each session row in the left sidebar (the `session` target menu of `ctx.contextMenus`) gains an **off-peak scheduling** entry:

| Session state | Menu item | On click |
| --- | --- | --- |
| Not marked | “Add to off-peak scheduling” | Marks the session: pauses at peak (including subagents) and resumes off-peak |
| Marked | “Remove from off-peak scheduling” | Unmarks it; if a pause record exists at peak it is released immediately |
| Marked and paused at peak | “Remove from off-peak scheduling (paused at peak)” | Same as above, and clears the pause mark and pause record |
| Host not responding / plugin disabled | “Off-peak scheduling unavailable (host not responding)” | Greyed out: tells the user the plugin is present but the host side is unavailable |

- The menu item has order `500`: after pin / rename / fork (100–300) and before archive (600).
- Clicking never opens or activates the session: the host only reads and writes the mark by `sessionId`, without touching the agent.
- Success raises a toast (“Added to off-peak scheduling: the session pauses at peak and resumes off-peak” / “Removed from off-peak scheduling”); failures show the menu frame's “Action failed: check that the peak/off-peak scheduler plugin is enabled”.
- Labels follow the UI language (Chinese / English); the icon is a 16×16 half moon that inherits the menu text colour.

**When it takes effect:**

- After the first install or an upgrade, **open or refresh the page** to see the menu item (the client half declares `dsh.client.immediately`, so registration runs at page startup).
- After a plugin reload (e.g. `plugin_manager` `set_plugin`), already-open pages update their bundle through client HMR; **a reload rotates the process-local token**, so refresh the page to pick up the new one (until then the menu item shows as unavailable).
- When the plugin is disabled or the host disconnects, the item shows “Off-peak scheduling unavailable” instead of silently disappearing.

### The `/fenggu` command

| Input | Behaviour |
| --- | --- |
| `/fenggu` | Toggles the mark of the **current session** and prints the full status |
| `/fenggu status` | Prints the full status |
| `/fenggu list` | Lists marked sessions |
| `/fenggu mark [session-id]` | Marks a session (omit the id for the current session) |
| `/fenggu unmark [session-id]` | Unmarks a session (omit the id for the current session) |
| `/fenggu hold` | Manually forces peak: pauses marked running sessions immediately and installs the gate for managed sessions (**process-local, not persisted**) |
| `/fenggu release` | Manually forces off-peak: releases every gate, settles pause records, and wakes root sessions with the **manual-release wording** (**process-local, not persisted**) |
| `/fenggu auto` | Clears the manual override and returns to real-time evaluation (**process-local, not persisted**) |

The three manual actions only change the in-memory **effective phase** (`override`) and never write to the store; a restart or unload returns to automatic evaluation. The “current peak/off-peak” in the `status` header is the **effective phase**, while “next automatic switch” always shows the next phase transition by **real time**, so a manual override cannot be confused with it.

Sample status text (`Asia/Shanghai`):

```
峰谷调度：已启用 · 当前 谷时 · 下次自动切换 2026-12-10 09:00（峰时，约 14 小时 11 分钟后）
标记：2 个会话（session-3 运行中；session-7 空闲）
暂停标记：1 个会话（session-3）
本会话：已标记
```

### The `fenggu` tool

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | `status` / `mark` / `unmark` / `list` | Required |
| `session_id` | string | Target session id for `mark` / `unmark` / `status`; ignored by `list`; omit for the current session |

It returns JSON (`ok`, `action`, `phase`, `enabled`, `dryRun`, `timeZone`, `nextBoundary`, `nextBoundaryLocal`, `nextPhase`, `marked[]`, `currentSession`, `currentMarked`, `currentManaged`, `paused`, `pauseMarked`, `waiting`, `changed`, `target`, `text`); the model only needs `text`.

**Caution**: marking a **running** session during peak aborts its current turn immediately — and if the call came from that session, the turn that issued the call is aborted too. This is expected (`cancel({kind:'hook'}, {keepInbox:true})`, the queue is preserved).

## Settings UI

Besides the command and the configuration file, the plugin registers its own page in the Web **Settings** panel:

- **Entry 1**: Settings → **Peak/off-peak scheduling** in the left navigation (with a half-moon icon).
- **Entry 2**: Settings → **Plugins** → `dsh-plugin-fenggu` → **Configure** on the `fenggu` row (the Plugins page does not render the form on the bundle card; Configure opens the same page).

The page covers all nine fields, grouped by purpose:

| Group | Fields |
| --- | --- |
| Schedule | `enabled`, `dryRun`, `pauseSubagents`, `pauseGoals` (switches) |
| Time | `timeZone` (IANA time zone), `tickMs` (1000–3600000 milliseconds) |
| Peak windows | `peakWindows`: each window selects weekdays 1 = Monday … 7 = Sunday and edits `HH:MM` start/end times; windows can be added or removed |
| Holidays | `holidays`: a `YYYY-MM-DD` list that can be added to or removed from |
| Off-peak resume | `resumePrompt`: the prompt sent when a root session is woken off-peak |

**Save behaviour**:

- Saves are written only to the profile's `cordis.patch.yml` **user layer** (`configForms.mutate` → host `settings.mutate` → `configEditor.edit`).
- All nine fields are volatile: a saved change takes effect on the **next tick** (within 20 seconds by default) or the next `pre-step`, with **no plugin restart**.
- Only changed fields are submitted; “Reset to default” sends `unset` for one field or for all fields so they re-inherit the composition layer.
- Values are validated locally before saving (time zone, `tickMs` range, window times and weekdays, real dates, non-empty prompt); invalid values are never submitted.
- A field overridden by the user shows an “Overridden” badge and a “Reset to default” button.

**States**:

- When the profile is read-only, every input is disabled and a read-only notice is shown; when the host does not serve the namespace, the page reports it as unavailable. Neither affects the `/fenggu` command or the sidebar menu.
- In deployments without `configForms` / Settings, the page does not appear and the sidebar menu and icon keep working.

The Settings UI is **equivalent** to the `/fenggu` command and a hand-written `cordis.patch.yml`: all three end up in the same volatile configuration; the UI just turns the user-layer write path into a form, and the UI takes precedence (no need to remember field names or formats).

## Recommended companion: dsh-client-auto-continue

The scheduler pauses sessions at peak and resumes them off-peak, but it does not recover a **failed turn**. We recommend installing [`dsh-client-auto-continue`](https://github.com/HsiangNianian/dsh-auto-continue) alongside it: it sends a continuation prompt when a turn is interrupted by a network error, a timeout, `max-tokens`, or a turn that completes without visible output.

The two can coexist safely:

- This plugin's peak pause produces `turn/end: aborted(hook)`, which `dsh-client-auto-continue` does not treat as a recoverable interruption, so it **does not wake a session during peak**;
- A continuation it queues during peak is held by this plugin's `agent/pre-step` gate and only runs off-peak;
- Off-peak, when this plugin sees the session still waiting on the gate, it checks that session's inbox: if pending messages remain it skips its own wake-up prompt (so nothing is sent twice); if the inbox is empty — meaning only a notice turn was unblocked — it sends one follow-up wake-up so the task does not stall.

Install:

```bash
dsh plugin --profile web add dsh-client-auto-continue
```

You can also install it from **Settings → Plugins** in the Web UI. Its autonomous loop `resumeCompletedTurns` is off by default; when enabled, normally completed turns continue too — that is independent of this plugin.

## Configuration

Besides editing `cordis.patch.yml` directly, you can change these fields in the **Settings UI** described above. To edit the file, override the `config` of the `fenggu` row in the profile's `cordis.patch.yml`. Every field is a schemastery `.volatile()` field: **no plugin restart is required**; the next tick (within 20 seconds by default) or the next `pre-step` picks up the new value.

| Field | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master switch. Disabling releases every gate and stops pausing or waking, but keeps the marks. |
| `dryRun` | `false` | Rehearsal mode: logs what would be paused/resumed without actually calling `cancel` / `goal.pause` / `inject` / `followup`, and installs **no gate and no pause mark**. |
| `timeZone` | `'Asia/Shanghai'` | IANA time zone for windows and holidays. An invalid value falls back to `Asia/Shanghai`. |
| `peakWindows` | The two official weekday windows | Array of peak windows, each `{ weekdays, start, end }`. `weekdays` uses ISO numbering 1 = Monday … 7 = Sunday; `start` / `end` are local `HH:MM`; the interval is `[start, end)`; `end < start` means **it crosses midnight and belongs to the start day**; overlapping windows on the same day are merged; `end == start` is invalid and dropped. |
| `holidays` | The official 29 days of 2027 | A matched **local date** has no peak for the whole day (cross-midnight windows are judged by their start day). Invalid entries are ignored. |
| `pauseSubagents` | `true` | Whether to pause subagents too: when enabled, descendants of a marked session (following `session.header.parentSession`) become managed as well. |
| `pauseGoals` | `true` | Whether to pause `active` goals on the session at peak and resume them off-peak from the recorded `{id, revision}`. |
| `resumePrompt` | see below | Prompt sent when a root session is woken off-peak. |
| `tickMs` | `20000` | Reconciliation interval in milliseconds, range 1000–3600000. Re-read every round. |

Default `resumePrompt`:

```
（峰谷调度）谷时已开始，峰时暂停已解除。请从中断处继续完成原任务；已完成的步骤不要重做，任务已无必要时简要说明即可。
```

Example:

```yaml
- insert:
    - id: fenggu
      name: 'dsh-plugin-fenggu'
      config:
        enabled: true
        timeZone: Asia/Shanghai
        peakWindows:
          - weekdays: [1, 2, 3, 4, 5]
            start: '09:00'
            end: '12:00'
          - weekdays: [1, 2, 3, 4, 5]
            start: '14:00'
            end: '18:00'
        holidays:
          - '2027-01-01'
        tickMs: 20000
```

## Two kinds of marks

The plugin maintains **two independent kinds of marks**:

| | Scheduling mark (`marks`) | Pause mark (`pause_marks` table) |
| --- | --- | --- |
| Set by | The user: `/fenggu mark` / `unmark` (or the tool's `mark` / `unmark`) | The plugin: **automatically** when it actually freezes a session at peak |
| Role | Decides whether a session participates in scheduling | Decides whether the session is **woken off-peak** |
| When set | When the user marks it | When a **resumable** session's `paused` record is registered/refreshed at peak (`hadRunning` or `hadQueued`) and `dryRun` is off; sessions waiting on the gate and unmanaged sessions are not marked |
| When cleared | User `unmark` | ① `turn/end` with `reason.kind === 'completed'`; ② `turn/end` with `aborted` and `reason.reason.kind === 'user'` (user pressed stop); ③ the user clears the scheduling mark; ④ the session no longer exists / was archived (`session/not-found`); ⑤ at startup when `markedAt` is older than 24 hours |
| Manually settable | Yes | **No** (cannot be set by hand; cleared together with `unmark`) |

**Wake rule**: when settling a root session's pause record off-peak, only a root that **still carries the pause mark**, has `(hadRunning || hadQueued)`, is not currently running, and is not in the gate-waiting set receives one `followup`; without the pause mark the task either completed or was stopped by the user, so the record is deleted without waking anything. A root in the gate-waiting set does not take that regular path, but after the gate is released it is still checked: if its `agent.inbox.nextTurn` is empty (only a notice turn was unblocked) and the pause mark is still present, one `followup` is sent; if pending messages remain, nothing is sent (no duplicate turn); without the pause mark the record is deleted without waking. This prevents both waking sessions whose task already finished and leaving a session stalled just because only a notice turn was unblocked. `turn/end` with `aborted(hook)` (the plugin's own peak pause), `parent`, `disposed`, `blocked`, or `error` **does not clear** the pause mark, so off-peak still retries. Under `dryRun` no gate is installed and no pause mark is set.

## Behaviour contract

1. **Managed set**: a session is managed if it is marked itself or, when `pauseSubagents !== false`, its parent chain reaches a marked root. The ancestry comes from synchronous bookkeeping on `agent/created` plus a `session.header.parentSession` fallback; before pausing a root it is cross-checked with `subagents.listDescendants()` and `ctx.agents.list()`, with cycle protection.
2. **Peak begins** (including when the plugin starts during peak): enumerate descendants of every marked root → for each session whose `status === 'running'` or whose queue is non-empty, register a `paused` record (`{sessionId, rootId, pausedAt, hadRunning, hadQueued, attempts, goal?}`) and call `agent.cancel({kind:'hook', reason:'fenggu:peak'}, {keepInbox:true})` → set the in-memory pause mark (`state.pauseMarks`) for those resumable sessions → pause `active` goals → `agent.inject()` a Chinese note into the root (next-step only, no wake). Under `dryRun` it only logs, installs no gate, and sets no pause mark. Whether the queue is non-empty comes from the real passive session state (`sessionController.state(request, signal)`, where `signal` is the engine's lifecycle signal), not from an `agent.inbox` fallback.
3. **During peak**: `agent/pre-step` makes managed sessions `await` an off-peak gate and **never returns a reject-type result** — a reject would make the loop silently drop the inbox messages it just claimed at `turn/end`. The gate is released on “off-peak / unmark makes it unmanaged / plugin disabled / plugin unloaded / user abort”; on a user abort the `signal.reason` is rethrown into the loop so its abort path `returnClaims()` returns the message to the queue.
4. **Off-peak begins** (including when the plugin starts off-peak): first release every gate and record the set S of sessions that were still waiting, then settle each `paused` record:
   - the session is no longer managed → delete the record;
   - it has a `goal` → `goals.resume(agent, {id, revision})` (on a revision conflict, warn and drop the goal field without affecting the wake);
   - `sessionId ∈ S` → a released gate only guarantees that the blocked turn continues, not that the task can still proceed. Read the session's `agent.inbox.nextTurn`: **non-empty** (user/agent messages will continue the work) → delete the record and **do not send another followup** (avoiding a duplicate turn); **empty while the pause mark is still present** → send one `followup` (the manual `release` path uses `MANUAL_RELEASE_PROMPT`, otherwise `resumePrompt`), because only a notice turn may have been unblocked; empty with no pause mark → delete the record without waking;
   - only for a **root session**, with (`hadRunning` or `hadQueued`), not currently running, and **still pause-marked** → send one `followup(resumePrompt)`; a settlement triggered by manual `release` uses `MANUAL_RELEASE_PROMPT`; **without the pause mark nothing is woken** (the task completed or was revoked);
   - delete the record.
5. **Resume failure fallback**: when `resolveAgent()` fails (no cwd, agent busy, …) the record is **kept**, `attempts` is incremented, and it is retried on the next tick or on any (off-peak) `agent/created`; **the first 10 failures warn one by one, then retries continue silently without deleting the record**. The only exception is the `session/not-found` error code (deleted/archived session): the pause record and pause mark are dropped (the **scheduling mark is kept**) with an info log, and no more retries.
6. **mark / unmark**: `mark` writes the store idempotently and, based on the **effective phase**, optionally runs the pause flow immediately; `unmark` deletes the store entry, releases the gate of that session (and of descendants that are no longer managed), removes the pause mark, and, if a pause record exists at peak, releases it immediately with a `followup` and deletes the record.
7. **Unmarked sessions**: `managed()` is always `false`, `pre-step` calls `next()` immediately, and no `cancel` / `inject` / `followup` ever happens.
8. **Persistence**: scheduling marks, pause records, and pause marks are written to the `storage` KV unit (`name: 'fenggu'`, `version: 1`, tables `marks` / `paused` / `pause_marks`; the **unit version stays 1**, missing tables are treated as empty and remain backward compatible) and loaded at startup. **After loading, entries whose `pausedAt` or `markedAt` is older than 24 hours are dropped first** (removed from memory and store together; marks are untouched), then the state is reconciled against the effective phase: at peak the pause flow is redone (idempotently), off-peak leftover records are cleaned up and restored by the rules above. Without a usable KV backend the plugin degrades to memory state (lost on restart) and says so in the log.
9. **Manual phase override**: `/fenggu hold` / `release` / `auto` only change the in-process effective phase (`effectivePhase(now) = override ?? phaseAt(now, cfg)`); they write nothing to the store and are not persisted, so a restart or unload returns to automatic evaluation. `tick()`, the gate, `pre-step`, `agent/created`, and `status` all judge by the effective phase; when `enabled = false` the manual actions only change the override and produce no `cancel` / `followup`.
10. **Pause mark lifecycle**: in `session/event`'s `turn/end`, `completed` or `aborted(user)` clears the pause mark and deletes the matching paused record, while the plugin's own `aborted(hook)`, `parent`, `disposed`, `blocked`, and `error` do not clear it (off-peak keeps retrying). The listener is fire-and-forget and fully wrapped in try/catch so it can never affect the session itself. Both the status text and the tool result show the pause-mark count (`暂停标记：N 个会话` / `pauseMarked`).

## Security

### Token injection and authentication

The browser bundle reads and writes state only through two same-origin JSON routes (the host does not rely on typert / Remote artifacts):

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/fenggu/state?sessionId=<id>` | Returns the menu state for that session (`marked` / `managed` / `pauseMarked` / `phase` / `enabled` / `dryRun` / `nextLocal` / `text`) |
| `POST` | `/fenggu/mark` | Body `{"sessionId":"<id>","marked":true\|false}`; `true` calls `mark`, `false` calls `unmark`, and the same state is returned |

Both routes are registered on `webServer` with `auth: 'anonymous'`, and **authentication is performed by the plugin's own process-local token**:

- The plugin generates a `randomUUID()` token on activation; it is **never written to disk, logs, or config**;
- `webServer.tapIndex()` injects the token only into the **index HTML** (`window.__DSH_FENGGU__={"token":"…"}`), so only a browser bundle in the same-origin page can see it;
- The routes require the `x-fenggu-token: <current token>` header; a **missing or wrong token is always 403**;
- **`x-fenggu-client: 1` is not a credential**: it is a public constant that any client can forge, kept only as a diagnostic marker;
- The token rotates on every plugin reload / process restart; a stale page using the old token gets 403 and shows “unavailable”, and refreshing the page recovers;
- Desktop (`file://` pages) has no host injection, so the client cannot read the token and **hides the menu item** rather than showing an entry that is guaranteed to fail.

Additional protections:

1. If `sec-fetch-site` is present, its value must be `same-origin` / `none` / `same-site`, otherwise **403**;
2. Each route accepts only its own method (state: GET only, mark: POST only), otherwise **405** (with `allow`);
3. POST accepts only `application/json` (including `+json`), otherwise **415**; the body limit is 4096 bytes, exceeding it is **413**;
4. Responses always use `content-type: application/json; charset=utf-8` and `cache-control: no-store`;
5. Unknown paths are **404**; any handler exception is caught and turned into a **500 JSON** response and never bubbles up to the webserver;
6. `sessionId` must be a non-empty string, otherwise **400**.

Self-test example (`<base>` is the actual Web address, `http://127.0.0.1:3080` by default). The token is read from `window.__DSH_FENGGU__` in the index HTML; the first request to the index needs the launch token from the DSH startup log:

```bash
# 1) Fetch the index HTML and extract the injected token (reuse cookies, follow the 303)
curl -s -L -c /tmp/fenggu.jar -b /tmp/fenggu.jar \
  '<base>/?token=<launch-token>' > /tmp/fenggu-home.html
FENGGU_TOKEN=$(grep -o 'window.__DSH_FENGGU__={"token":"[^"]*"' /tmp/fenggu-home.html | sed 's/.*"token":"//; s/"$//')

# 2) Read state with the token
curl -s -H "x-fenggu-token: $FENGGU_TOKEN" '<base>/fenggu/state?sessionId=session-nonexistent'

# 3) Mark / unmark
curl -s -X POST -H "x-fenggu-token: $FENGGU_TOKEN" -H 'content-type: application/json' \
  -d '{"sessionId":"session-nonexistent","marked":true}' '<base>/fenggu/mark'
# → {"ok":true,"sessionId":"session-nonexistent","marked":true,...}
curl -s -X POST -H "x-fenggu-token: $FENGGU_TOKEN" -H 'content-type: application/json' \
  -d '{"sessionId":"session-nonexistent","marked":false}' '<base>/fenggu/mark'
# → {"ok":true,"sessionId":"session-nonexistent","marked":false,...}

# 4) No token / only x-fenggu-client → 403
curl -s -o /dev/null -w '%{http_code}\n' '<base>/fenggu/state?sessionId=session-nonexistent'
curl -s -o /dev/null -w '%{http_code}\n' -H 'x-fenggu-client: 1' '<base>/fenggu/state?sessionId=session-nonexistent'
```

When the `webServer` service is unavailable (non-Web profiles such as CLI / Electron), the plugin skips route registration and logs an info line; the `/fenggu` command and the `fenggu` tool still work.

> **Registration is not idempotent**: `registerFengguRoutes()` registers two exact routes on every call, and the webserver throws on a duplicate registration for the same path; this plugin does not swallow it. The disposer returned by the plugin unload removes all routes registered in that call, after which registration can happen again.

**Vulnerability reports** are handled per [SECURITY.md](SECURITY.md). **Never paste tokens or session contents into an issue.**

## Architecture

```
index.js        Host entry: Config, service access, pre-step gate, agent/created|disposed,
                session/event(turn/end) pause-mark cleanup, command and tool registration,
                timer chain, KV storage (marks/paused/pause_marks), Web route registration,
                tapIndex token injection, unload cleanup
client.js       Web client half: locale (zh/en), half-moon icon, session-target menu item,
                GET /fenggu/state when the menu opens, POST /fenggu/mark on click
lib/web.js      Menu routes: pure token authorization (authorizeFengguRequest), index token
                injection (injectToken), query/body validation, state projection (buildMenuState),
                the two handlers, and registration/teardown
lib/core.js     Pure functions: IANA local-time fields, window parsing/merging, phaseAt,
                nextBoundary (next phase transition, second precision), formatting
lib/engine.js   State machine: gate, pause, pause marks (in-memory state.pauseMarks),
                resume (idempotent settle), retries, mark/unmark/command actions
lib/render.js   Status text and tool JSON rendering (depends only on core)
```

- `index.js` drives `engine` through an injected host adapter; the engine itself **imports no DSH package**, so it can be unit-tested standalone.
- `client.js` is a hand-written browser bundle (`window.__ModuleLoader__.load` + `React.createElement`) that only `require('react')` and imports no Harness client package; `@deepseek-ai/dsh-client-modules` serves it directly based on the `dsh.client` declaration in `package.json`, with no build step.
- Authorization and parsing in `lib/web.js` are pure functions; the handlers depend only on the injected `engine` and `webServer` services and skip registration when `webServer` is missing.
- The plugin declares **no `dependencies`**: `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-llm`, and `@deepseek-ai/schemastery` are resolved at runtime from the **DSH installation directory** (`process.argv[1]`'s `bin.js` → the flat `.pnpm/node_modules` store); if resolution fails it falls back to built-in equivalents (hand-written JSON Schema for the tool definition, an equivalent built-in constructor for user messages) and the plugin still works.
- The timer is a `ctx.timeout` chain: the next round is scheduled only after the previous one finishes, and `tickMs` is re-read every round; on unload the chain is stopped first and then `engine.dispose()` resets every gate, so no further `cancel` / `followup` can happen.

## Known limitations

1. **Only root sessions are woken off-peak; subagents are never woken on their own.** A subagent woken alone would return its result to a stopped parent, producing orphan results. Subagent pause records therefore only do goal restoration and record cleanup, never a `followup`.
2. **A message sent during peak waits until off-peak, and is never lost.** It is blocked by the gate in `pre-step` (the claim is not committed) and continues in the same turn once the gate is released; a user abort returns it to the queue through the abort path.
3. **Marking a running session during peak aborts its current turn immediately**, including the turn that issued the mark (expected, see above).
4. **Make-up workdays are treated as off-peak under the official literal “Monday to Friday” rule**; no make-up-day logic is implemented.
5. **The holiday table ends in 2027** and is maintained for the default time-zone definition only; re-check holidays after changing the time zone.
6. **Off-peak resume failures keep their record and keep retrying** (triggered by a tick or by the session becoming active again): the first 10 failures warn individually, then retries continue silently without deleting the record; a session that no longer exists or was archived (`session/not-found`) drops that record immediately.
7. **Sessions are paused; model routing is never changed.** The plugin does not switch your requests to another model or provider.
8. **`dryRun` never really pauses**: at peak it still writes pause records and reports status, but it does not `cancel` / `goal.pause` / `inject`, **does not install a gate, and does not set a pause mark**, and it does not `followup` off-peak.
9. **The sidebar menu only exists in the Web UI**: CLI and Desktop have no sidebar session rows, so use the `/fenggu` command or the `fenggu` tool; when the host exposes no `webServer` (non-Web profile) the routes are not registered. Desktop's `file://` page also has no index token injection, so the client **hides** the menu item when it cannot read the token (instead of showing an entry guaranteed to 403).
10. **The menu only changes the mark; it never activates a session**: clicking does not open, switch to, or wake the session; marking a running session at peak still aborts its current turn immediately (same as the command and tool).

## Development and testing

Requires Node.js 20+ (CI covers 20 and 22). No third-party dependencies and no build step:

```bash
node --test
```

- `test/core.test.js`: official peak boundaries (`01:30Z/04:00Z/05:59Z/06:00Z/10:00Z`, Saturday), whole-day off-peak for New Year and Spring Festival 2027 and the next phase transition, custom time zones and cross-midnight windows (including DST gaps), invalid windows/holidays/time zones not crashing, overlapping-window merging, `end == start` dropped, **seams between overlapping/adjacent windows are not transitions** (`22:00–02:00 + 00:30–05:00 → Tuesday 05:00`; `09:00–12:00 + 12:00–14:00 → 14:00`), formatting and relative time.
- `test/engine.test.js`: peak root + 2 descendants all `cancel({kind:'hook'},{keepInbox:true})`, unmarked sessions with zero side effects, pending/released/`null` gates, exactly one off-peak followup to the root only, gate-release wake decided by the inbox (empty → one followup, pending → none, revoked pause mark → none), immediate release on unmark, `enabled=false`, `dryRun=true` (**no gate, no pause mark**), persistence round-trip, idempotent repeated ticks in the same interval, `resolveAgent` failing then succeeding, warning-threshold noise reduction, goal revision conflicts, `agent/created` off-peak catch-up restore (**with manual-release wording**), `agent/disposed` releasing the real gate, ancestry cycles, command entry, no side effects after `dispose`, state reads receiving an AbortSignal with no warnings on the normal path, 24h stale-record dropping, `session_id` in `status`, `session/not-found` dropping records and pause marks, `hadQueued` wake, manual hold/release/auto, **both `mark` directions using the effective phase**, **`unmark` + hadQueued**, **pause-mark set/wake/clear (completed, aborted(user), aborted(hook), …)**, **stale pause marks and restart round-trip**.
- `test/index.test.js`: `waitForGate` releasing normally, throwing `signal.reason` immediately when already aborted, and the race “aborted after the check but before the listener is installed”; `parseCommandInput` for hold/release/auto/status/mark/unmark/list/invalid input/default toggle; `pauseMarked` counting in `buildToolValue`.
- `test/web.test.js`: `authorizeFengguRequest` (missing / wrong token, only `x-fenggu-client`, host without a token, the three allowed `sec-fetch-site` values plus cross-site, 405 + `allow` on a wrong method, 404 on unknown paths, auth before method), `injectToken` (injection before `</head>`, case and whitespace, malicious-token escaping, fallback without a head, no double injection, non-string not throwing), `readHeaderValue` (plain object, array, `Headers`), `isJsonContentType`, `parseStateQuery`, `parseMarkPayload`, `readJsonBody` (normal / 413 / stream error), `buildMenuState`, the full 200/400/403/405/413/415/500 path of both handlers, and `registerFengguRoutes` registration/teardown/failure rollback/**duplicate registration throwing while the first routes stay usable**.
- `test/client.test.js`: simulates `window.__ModuleLoader__` and a minimal Cordis context in Node, and verifies the bundle id, `inject`, zh/en dictionaries, the half-moon icon, the order-500 `session` menu item, `resolve` (unmarked / marked+paused / non-2xx / invalid JSON / missing sessionId / **hiding the item when no injected token is readable or `window` is absent**), `run` (POST payload, `x-fenggu-token` header, toast, throwing on failure), **locale/icon/menu all torn down after unload**, and **static constraints (no DOM writes, only `require('react')`)**.
- `test/storage.test.js`: every table name in the descriptor matches `UNIT_NAME_RE`; **real JSON backend integration** — resolves `@deepseek-ai/dsh-storage-json` from the DSH installation directory, opens the plugin descriptor in a `mkdtemp` directory, runs `putRecord('marks', …)` / `putRecord('pause_marks', …)` / `loadAll` / close-and-reopen round-trips, and checks that the old invalid table names are still rejected. When the real backend cannot be resolved it skips explicitly and prints the reason.

Tests never depend on the wall clock: `now` is injected by the fake host. Code style is described in [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [docs/DETAIL.md](docs/DETAIL.md) (plugin detail page, English)
- [docs/DETAIL.zh.md](docs/DETAIL.zh.md) (plugin detail page, Chinese)
- [CHANGELOG.md](CHANGELOG.md)

## Contributing

Issues and pull requests are welcome; please read [CONTRIBUTING.md](CONTRIBUTING.md) first. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Lochad2006
