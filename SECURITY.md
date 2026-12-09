# Security Policy

## Supported versions

Security fixes are applied to the latest released version. As a general rule,
please reproduce issues against a current `0.1.x` release before reporting
them.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Prefer a private report through GitHub's **Report a vulnerability** feature
(the repository's *Security* tab). If that is not possible, contact the
maintainer privately and include:

- the affected version and the DeepSeek Harness version;
- a minimal reproduction (commands, request, or session steps);
- the impact you believe is possible;
- any suggested fix, if you have one.

Please give the maintainer a reasonable window to respond and ship a fix
before any public disclosure.

## Security model

### Process-local route token

The Web integration exposes two same-origin JSON routes:

- `GET /fenggu/state?sessionId=<id>`
- `POST /fenggu/mark` (body `{sessionId, marked}`)

Both are registered with `auth: 'anonymous'` on the host `webServer`, and the
plugin performs its own authorization:

- On activation it generates a `randomUUID()` token. The token is **never
  written to disk, logs, or configuration**.
- `webServer.tapIndex()` injects it only into the index HTML as
  `window.__DSH_FENGGU__ = {"token": "…"}`, so only a browser bundle running
  in the same-origin page can read it.
- Every request must carry `x-fenggu-token: <current token>`. A missing or
  wrong token is rejected with **403**.
- `x-fenggu-client: 1` is a **public constant and is not a credential**; it
  exists only as a diagnostic marker and must never be treated as
  authentication in reviews or patches.
- The token rotates on plugin reload and process restart, so a stale page is
  rejected until it is refreshed.
- Desktop (`file://`) pages receive no injection; the client cannot read a
  token and hides the menu item instead of sending a request that would fail.

Additional hardening on the routes:

- `sec-fetch-site`, when present, must be `same-origin`, `none`, or
  `same-site` (otherwise **403**);
- state accepts only `GET`, mark accepts only `POST` (otherwise **405** with
  `allow`);
- mark accepts only `application/json` (including `+json`, otherwise **415**)
  and bodies are capped at 4096 bytes (otherwise **413**);
- unknown paths are **404**, and any handler exception becomes a **500 JSON**
  response that never bubbles into the webserver;
- `sessionId` must be a non-empty string (otherwise **400**).

### Scope of the plugin

The plugin can pause and resume sessions, cancel running turns, pause and
resume goals, and inject/follow-up messages — all only for sessions the user
explicitly marked (plus their descendants while `pauseSubagents` is on). It
does **not** change model routing, read session transcripts, or persist
secrets. The only data it persists is scheduling marks, pause records, and
pause marks in the `fenggu` storage unit.

## What not to paste

Never paste any of the following into a public issue, pull request, or
discussion:

- the DSH Web launch token (the `?token=…` query parameter) or session
  cookies;
- the injected `window.__DSH_FENGGU__` token;
- API keys, `.credentials.yaml`, `settings.yaml`, or any `storages/` dump;
- session ids or conversation contents that you do not want public.

Scrub reproductions down to placeholders such as `<base>`, `<launch-token>`,
and `session-nonexistent`.
