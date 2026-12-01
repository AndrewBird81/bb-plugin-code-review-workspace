# Developing Code Review Workspace

How to build and test the plugin. [DESIGN.md](../DESIGN.md) describes the interface system, [PRODUCT.md](../PRODUCT.md) what the plugin is for, and [CHANGELOG.md](../CHANGELOG.md) each release's changes.

## Development

```sh
npm ci
bb plugin types
npm run check
bb plugin install .
bb plugin dev
```

- Development checks use the SDK test harness, temporary Git repositories, and mocked GitHub writes. A backend test that runs the real `gh` fails: a stand-in `gh` goes first on `PATH`.
- Frontend tests are collected from `components/`, `lib/`, and `hooks/`, in `.ts` or `.tsx`.
- `npm run typecheck` covers the server's tests, the browser tests, and the vitest config too.
- `src/public-contract.ts`, `reviews.v1.status` and `reviewThreadChanges`, is the one contract other plugins rely on ([plugin-api.md](plugin-api.md)), registered on its own so BB's RPC discovery lists it and none of the panel's methods; a module gives its handlers as `published`. Add fields only, and give a change that would break a caller a new name, as `reviews.v2.status`, beside the old. `src/rpc-contract.ts` is the panel's, free to change.
- `server.ts` opens the store and starts what runs on it. Each area of the server is a module in `src/` whose `register(deps)` registers its agent tools and returns its RPC handlers, its listeners to BB's events, and the `bb review` subcommands it runs; `src/server-modules.ts` has what they get and give, the subcommand table, and the tools each thread gets. `src/registrations.test.ts` snapshots everything the plugin registers: a change that adds or changes a tool, RPC method or subcommand updates it with `npx vitest run src/registrations.test.ts -u`.
- The plugin builds and tests against the SDK pinned in devDependencies (0.6.104), the one BB 0.48.1 runs. Its floor is BB 0.48.0, whose bundled Git plugin a folder's review reads through, and SDK 0.6.79, which the 0.47.1 desktop app runs the panel with: the app registers each experimental slot with `?.()`, so a client without one skips it. `src/engines.test.ts` keeps `engines` at or above them.
- Use a Node.js version compatible with the installed `better-sqlite3` package (this release was verified on Node.js 24).
- BB builds the plugin from source when it installs or updates it, so the build output in `dist/` isn't committed.
- BB installs a Git plugin's dependencies without dev or optional packages (`--omit=dev --omit=optional`), so whatever the server's bundle takes code from must be a dependency of its own, as `pg-cloudflare` is for `pg`. `src/server-bundle.test.ts` checks every package in the bundle.
- Keep published tags immutable.
- The README's icon is two copies of `assets/icon.svg` with GitHub's text colour in place of `currentColor`, which an `<img>` draws black. When the icon changes, regenerate them from the repo root: `sed 's/currentColor/#1f2328/' assets/icon.svg > docs/images/icon-light.svg && sed 's/currentColor/#f0f6fc/' assets/icon.svg > docs/images/icon-dark.svg`.

## Backend tests on Postgres

The backend tests run the Store on SQLite. To run them on Postgres, `scripts/test-postgres.sh [name] [port]` starts a throwaway `postgres:18` container in Docker, initialised with `--locale=C` and serving TLS 1.3 as the homelab cluster does, and prints `CRW_TEST_PG_URL=…` for it:

```sh
export "$(scripts/test-postgres.sh crw-test-pg 55432)"
npm test -- --project backend
docker rm -f crw-test-pg
```

- With `CRW_TEST_PG_URL` set, `createStore` returns the Store over a Postgres schema of each fake host's own, migrated by its first statement and dropped once its test ends (`src/test-backend.test-support.ts`). The plugin a test starts and the test's own `testStore(bb)` share that schema, and `testSql(bb)` reaches its tables.
- `src/store-backends.test.ts` runs a seeded random sequence of Store calls on SQLite and on Postgres, and compares each call's answer and every read after it. `src/storage-postgres.test.ts` starts the plugin on Postgres storage, as its settings choose it, and `src/storage-cli.test.ts` moves seeded reviews to Postgres and back with `bb review storage`. They, and the tests in `src/db/` that connect to Postgres, are skipped without the URL.
- `scripts/storage-round-trip.ts` does the same with a copy of a real `data.db`, such as a production snapshot, as an operator would, and writes the table checksums and reads dumps of what came back, to compare with `scripts/store-dump.ts`'s of the snapshot: `npx vite-node scripts/storage-round-trip.ts <data.db> <out dir>`, with `CRW_TEST_PG_URL` set.
- A few tests are SQLite's alone: the former install's import, the dump script, the SQLite executor's own, a query plan's index, and `src/data-1.7.0.test.ts`, which reads the rows 1.7.0 wrote in `src/fixtures/1.7.0` (made by `scripts/fixture-1.7.0.ts` in a v1.7.0 checkout) and checks every Store read and GitHub payload against 1.7.0's, and `src/data-1.8.1.test.ts`, the same for 1.8.1's rows in `src/fixtures/1.8.1` (made by `scripts/fixture-1.8.0.ts write` in a v1.8.1 checkout). The other way, 1.7.0 reading 1.8.0's data, is [docs/fixture-1.8.0.md](fixture-1.8.0.md), and 1.8.1 reading 1.9.0's, [docs/fixture-1.9.0.md](fixture-1.9.0.md).

## Browser regression test

Use Node 24, matching the installed SQLite native module. The rehearsal used npm's `bb-app@0.49.0`: start it with `HOME='<FRESH_TEST_HOME>' npx --yes --package=bb-app@0.49.0 bb-app --data-dir '<TEST_BB_DATA_DIR>' --server-port <TEST_SERVER_PORT> --host-daemon-port <TEST_HOST_DAEMON_PORT>`.
Keep `BB_SERVER_URL=http://127.0.0.1:<TEST_SERVER_PORT>` explicit on every BB command, using the test install's `bb`, not the live `BB_CLI`.
- Unset `BB_CLI` and every other `BB_*` thread variable first (in a shell inside a BB thread: `for v in $(env | grep -o '^BB_[A-Z_]*'); do unset "$v"; done`). The test install's `bb` hands itself over to whatever `BB_CLI` names, which is your live BB. Then set `BB_SERVER_URL` and, for commands that need the machine (`bb thread spawn`), `BB_HOST_DAEMON_PORT=<TEST_HOST_DAEMON_PORT>`.
- A fresh HOME has no browser cache, so every browser test fails with `browserType.launch: Executable doesn't exist`. Point `PLAYWRIGHT_BROWSERS_PATH` at an existing one (`~/Library/Caches/ms-playwright` on macOS, `~/.cache/ms-playwright` on Linux), or run `npx playwright install chromium` under that HOME.
- A fresh test BB opens on its first-run setup; the tests click its Skip setup whenever it shows (`e2e/bb-setup.ts`).
Build and reload this plugin in that isolated test BB, then run (4331 below must match `<TEST_SERVER_PORT>`):

```sh
npm ci
npx playwright install chromium
BB_SERVER_URL=http://127.0.0.1:4331 bb plugin build
BB_SERVER_URL=http://127.0.0.1:4331 bb plugin reload code-review-workspace
BB_E2E_URL=http://127.0.0.1:4331 npm test -- --project e2e
```

`BB_E2E_URL` must point at a BB on this machine (`127.0.0.1`, `localhost`, or `[::1]`): the test writes reviews and settings to the BB it reaches.

- The browser uses the running BB shell and built plugin UI. Code Review Workspace RPC requests are intercepted into the official SDK test host with real temporary SQLite. GitHub and agent calls are stubbed at their external boundaries, so no real PR review or agent thread is created.
- The flow covers settings persistence, the Overview and Start reading, Comments from BB's title bar and its state across a reload, adding a comment by line and editing it in the code, keyboard tooltips, Finish review's summary, verdict, and private notes, Finish in a 390px phone's Comments sheet above the dock, full screen's verdict and Submit, reload, starting a review agent conversation in BB's side panel, its half-typed message kept as the panel closes and Comments opens beside it, All reviews' sections, and merge archival.
- Without `BB_E2E_URL`, this test is skipped.

A third, `e2e/native-panel.test.ts`, goes between a review and its main thread: Show beside review, an unsent reply in the Main thread tab kept through BB's panel closing and on the thread's own page, Send now then Watch, where the focus goes as a tab opens, Main thread ↗ and back by Review · N open ↗ with the review's scroll kept, the thread's Review tab with its comment row and the agent's first message there, and the switch key both ways. BB draws a thread's page and chat only for a real thread, so it needs a test BB with a machine of its own (`bb-host-daemon join` under the test BB's HOME), a project, and a thread in it, whose id `BB_E2E_THREAD` gives, and for the agent's first message on the thread, another, `BB_E2E_AGENT_THREAD`; no agent needs to run:

```sh
BB_E2E_URL=http://127.0.0.1:4331 BB_E2E_THREAD=thr_… npm test -- --project e2e
```

Without `BB_E2E_THREAD`, it is skipped. Both tests close BB's side panel first: BB keeps it open or closed on the server, across sessions.

A second browser test checks Needs You notifications: a finished guide's popup, opening the review from it, the retained inbox row, and Dismiss. It needs a separate isolated test BB on port 4333 with Needs You installed, and saves a screenshot to `docs/verification/` (gitignored):

```sh
BB_ACTIVITY_E2E_URL=http://127.0.0.1:4333 npm test -- --project e2e
```

Without `BB_ACTIVITY_E2E_URL`, it is skipped.
