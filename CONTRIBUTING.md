# Contributing to Bambu Controller

## Run locally

Use Node.js 24 or newer. From the repository root, run the following in a development
environment with its own data directory and no production database settings.

```sh
npm ci
npm run dev
```

Open [localhost:5173](http://localhost:5173). Vite proxies `/api` to the server on port
8080. Node watches the server source. Set `DATA_DIR` in your shell to isolate test data
from the default `./data`. For the production build, see the [README](README.md#running).

| Area | Start here |
|---|---|
| Server startup and HTTP app | [server/index.ts](server/index.ts), [server/app.ts](server/app.ts) |
| Printer connections | [server/manager.ts](server/manager.ts), [LAN protocol](docs/PROTOCOL.md) |
| Storage | [Database adapters](server/database), [migrations](server/migrations.ts) |
| API types and validation | [shared](shared), [compatibility policy](docs/API.md#versioning-and-compatibility) |
| Svelte interface | [web/src](web/src) |

## Try a simulated printer

In another terminal run `npm run fake-printer`. Add a P1S manually at `127.0.0.1`
with serial `01P00A000000001` and access code `12345678`. Disable certificate
verification **only for this simulator**, which uses a self-signed certificate.
Install ffmpeg for the simulated camera.

The [simulator](scripts/fake-printer.ts) queues demo prints automatically. Set
`FAKE_AUTO_PRINT=0` to disable that behavior. Type a key and press Enter in its terminal.

| Keys | Effect |
|---|---|
| `s`, `p`, `r` | Start, pause, resume |
| `f`, `x`, `h` | Finish, fail, raise an HMS alert |
| `z` | Stop or resume status reports to test stale data |
| `?` | List controls |

## Check a change

| Command | Coverage |
|---|---|
| `npm run check` | TypeScript and Svelte checks |
| `npm test` | Unit and API tests on SQLite |
| `npm run test:postgres` | Same suite against isolated in-memory PostgreSQL using PGlite |
| `npm run build` | Production frontend in `web/dist` |
| `npm run test:e2e` | Chromium workflows against the built app and simulated printer |

Before the first browser run, install Chromium with `npx playwright install chromium`.
Stop any standalone simulator. [Playwright](playwright.config.ts) starts its own server
and printer and uses a temporary data directory. Ports 8883, 6000 and 990 must be free.
On Linux, check that your test environment permits binding to port 990.

## Pull requests and releases

`main` is protected: every change goes through a pull request that must pass CI (tests, type
checks, build, dependency review, secret scan, image scan, CodeQL). PRs are squash-merged and
the **PR title must follow [Conventional Commits](https://www.conventionalcommits.org)** — it
becomes the commit on `main` and decides the next version:

| PR title | Release |
|---|---|
| `fix: …`, `perf: …`, `refactor: …`, `deps: …` | patch (`0.2.0 → 0.2.1`) |
| `feat: …` | minor (`0.2.1 → 0.3.0`) |
| `feat!: …` or `BREAKING CHANGE:` in the body | major |
| `build(deps): …`, `chore(deps): …` | patch |
| `docs:`, `test:`, `ci:`, `chore:`, `style:` | no release |

On merge, the release pipeline re-runs CI, lets semantic-release tag `vX.Y.Z` and publish the
GitHub Release, then builds, scans, pushes and attests the image. Repository policies
(rulesets, merge settings, Actions restrictions) are kept in
[`scripts/apply-repo-policies.sh`](scripts/apply-repo-policies.sh).

See the [release rules](.releaserc.json) and [roadmap](docs/ROADMAP.md).
When moving documentation, preserve the README headings used by [Settings help links](web/src/components/settings/SetupHelp.svelte).
