# Contributing to dsh-plugin-fenggu

Thanks for your interest in improving the plugin. This document describes the
development environment, the test and style conventions, and the pull-request
flow.

## Development environment

- **DeepSeek Harness** `0.2.3-alpha.3` (the `engines.dsh` range is
  `^0.2.3-alpha.3`).
- **Node.js 20 or newer** (CI covers 20 and 22; the current development
  machine runs a newer release, but the code must stay compatible with 20).
- No package manager install step: the package has **no `dependencies`** and
  no build tooling.

The plugin resolves host packages such as `@deepseek-ai/dsh-tools`,
`@deepseek-ai/dsh-llm`, and `@deepseek-ai/schemastery` at runtime from the DSH
installation directory and falls back to built-in equivalents when they are
not resolvable. Keep it that way: do not add runtime `dependencies`, and do not
import Harness packages at module top level in `index.js`.

## Running the tests

```bash
node --test
```

The suite is plain `node:test` and needs no fixtures beyond what each test
builds. Keep every test independent of the wall clock: inject `now` through
the fake host instead of calling `Date.now()` in production code paths.

Before opening a pull request, also run a syntax check. `node --check`
accepts a single file, so loop over every source file:

```bash
for file in index.js client.js lib/*.js test/*.js; do
  node --check "$file"
done
```

CI (`.github/workflows/ci.yml`) runs the same checks on Node 20 and 22.

## Code style

- **Plain ESM, no build step.** `index.js`, `lib/*.js`, and `test/*.js` are
  native ES modules. `client.js` is a hand-written browser bundle loaded
  through `window.__ModuleLoader__.load`; it may only `require('react')` and
  must not import Harness client packages or use JSX (use
  `React.createElement`).
- **Comments in Chinese.** Source comments and JSDoc are written in Chinese to
  match the existing code; identifiers, API names, and user-facing English
  strings stay in English.
- **Pure functions where possible.** Time math lives in `lib/core.js`, route
  validation and authorization in `lib/web.js`, and the state machine in
  `lib/engine.js`. The engine imports no DSH package so it can be tested
  standalone. Prefer extending these pure modules over adding host coupling.
- **No build scripts.** Do not add `build` or `prepare` scripts to
  `package.json`: a Git install would then require `allowBuilds` approval.
- Do not add runtime dependencies, and do not change the public command, tool,
  route, or configuration contracts without updating the README, both locale
  files (`locale/*.json`), and the tests.

## Pull request flow

1. Fork the repository and create a topic branch.
2. Make the change, including tests for new behaviour and updates to the
   English and Chinese READMEs when user-facing behaviour changes.
3. Run `node --test` and `node --check` locally.
4. Describe in the PR what changed, why, and which tests cover it. Reference
   the issue number when applicable.
5. Keep each PR focused: unrelated refactors or formatting churn make review
   harder.

## Never commit local data

Do **not** commit anything from a DSH profile or user home directory, in
particular:

- `~/.dsh-020/` (profile configs, settings, credentials, session logs,
  storages);
- `storages/fenggu.json` or any storage dump;
- Web launch tokens, cookies, API keys, or `settings.yaml` / `credentials`
  files;
- local absolute paths in committed files (examples may use placeholders such
  as `/path/to/dsh-plugin-fenggu`).

`.gitignore` already excludes `node_modules/`, logs, `.env`, coverage output,
`.idea/`, and `.vscode/`. If you used a local profile to test manually, check
`git status` before committing.

## Security

Please do not report security issues in public pull requests or issues; see
[SECURITY.md](SECURITY.md) for the private reporting path.
