<img src="web/brand/mark-day.svg" alt="" width="88" align="right">

# Brain Town

**A living, hand-drawn town where real work becomes people.** Brain Town turns events from the
platforms you run (issues, pull requests, test runs, published articles, videos, site visits) into
small citizens who walk the streets: a courier carries a new article to the press, a QA bot walks
through each step of a test run, an agent picks up a task in its product hall and leaves when it
is done.

It is a single HTML page drawn on a `<canvas>` (no framework, no build step), plus a static
back-office for managing integrations.

- **Live demo (simulated events):** https://town.demo.mfardiansyah.id
- **Back-office demo:** https://town.demo.mfardiansyah.id/backoffice/
- **Production (the author's real platforms):** https://town.mfardiansyah.id

> Status: **v1, static.** The town runs a built-in simulator today. The ingest/events backend
> (ArcadeDB-backed) that will feed real events is on the [roadmap](#roadmap). The integration
> contracts it will accept are already written: see [`docs/integrations/`](docs/integrations/).

<!-- Screenshot: add docs/img/town.png and docs/img/backoffice.png -->

The brand mark and its three treatments (live, demo, back-office) are in [`web/brand/`](web/brand/).

---

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Real-world integration](#real-world-integration)
- [Configuration](#configuration)
- [Repository layout](#repository-layout)
- [Deployment](#deployment)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

## Features

**The town** (`web/town/index.html`)
- An ink-on-paper isometric town with districts: Town Park, Castle, Press Quarter,
  LinkedIn Street, Social Row, Video Generator, YouTube, Facebook, Instagram and TikTok companies,
  GitHub Valley, Kampung,
  Perumahan and the Countryside. Buildings are in Javanese, European, Arabic, Chinese and
  Japanese styles.
- A day/night cycle with times of day, a clock, and speed controls (pause, 1×, 2×, 4×).
- Pan and zoom, plus "go there" jumps to each district.
- A live feed panel and counters: magazine issues, articles, illustrations, videos shipped,
  issues in queue and issues closed. Animora videos leave the Video Generator when rendered and
  arrive at the vendor's company when published.
- Every visible change is driven by an **event**. Halls per product, couriers, QA bots, farm
  harvests, visitors arriving from other countries and the occasional sky crash are all
  reactions to the event stream.
- Runs fully offline apart from web fonts. The simulator emits realistic events until you
  connect a real source.

**The back-office** (`web/backoffice/index.html`)
- Dashboard with event rate ("events per 10 seconds"), integration health and a live tail.
- Integrations: add one, get its ingest URL and token, and read the setup guide for each
  platform (the task files in `docs/integrations/` are embedded).
- Products and their visibility in the town, an event log, and settings (service, database,
  account).
- v1 ships with sample data; it does not talk to a server yet.

## Quick start

No build is needed. Pick one:

```bash
# 1. Just open it
xdg-open web/town/index.html          # macOS: open web/town/index.html

# 2. Any static server
python3 -m http.server -d web 8080    # town: /town/  back-office: /backoffice/

# 3. Container (same layout as production: town at /, back-office at /backoffice/)
docker compose up --build             # http://127.0.0.1:8080
```

### Feeding it real events

The town listens to one event bus. On load it opens `/events` (SSE) on its own origin; when
the stream opens the simulator stops and the pill reads "live SSE". If `/events` is unreachable,
or the URL has `?sim=1`, the built-in simulator plays a static demo. To read another stream,
run this in the browser console:

```js
brainTown.connect('https://town.mfardiansyah.id/events')
```

Each SSE message is a named event (`event: task.moved`) whose data is the stored event with the
public (masked) emitter envelope in `payload`. The town converts it into its own bus events
(`fromPublic` in the town script), mapping GAOS tasks to issues, QA `product` to a repo and
unknown products to a free hall:

```json
{ "seq": 12, "id": "post-shipping-reports", "type": "article.published", "source": "site",
  "at": "2026-11-21T09:14:03Z",
  "payload": { "id": "post-shipping-reports", "type": "article.published", "at": "2026-11-21T09:14:03Z",
    "data": { "title": "Shipping reports as images", "url": "https://mfardiansyah.id/blog/shipping-reports", "to": "blog" } } }
```

The full list of event types is documented at the top of the town's script (the `EVENT BUS`
comment) and in [`docs/integrations/`](docs/integrations/). Org, repo, channel and creator
names live in the `CONFIG` block near the top of the same script: rename them to yours.

## How it works

```
 your platforms ──POST /ingest/<platform>/<id>──▶  Brain Town backend  ──SSE /events──▶  town page
 (GAOS, QA tool,      Bearer token per             (planned; stores events,          (canvas; animates
  your website, …)    integration                   integrations in ArcadeDB)          each event)
                                                            ▲
                                       back-office ─────────┘  manage integrations, products, tokens
```

- **Push, never pull back.** Platforms only send events. Brain Town never calls them.
- **Idempotent.** Every event carries a stable `id`, so an item seen twice (for example by a
  feed and a webhook) is counted once.
- **Best effort.** A failed send must never fail the sender's deploy or test run (short
  timeouts, no retries for visits).
- **Privacy first.** Visit beacons carry only the page and a two-letter country code: no IPs,
  user agents, cookies or identifiers.

More in [`docs/architecture.md`](docs/architecture.md).

## Real-world integration

Brain Town is built to show **the author's own working life**, so the production town at
https://town.mfardiansyah.id is wired to five real platforms. Each has a full integration
contract in `docs/integrations/` that you can copy for your own platforms.

| Platform | What it is | What appears in the town | Integration doc |
| --- | --- | --- | --- |
| **[mfardiansyah.id](https://mfardiansyah.id)** | The author's personal site and blog. | A pendopo (open pavilion). Couriers carry new articles and illustrations to it, and visitors travel in from their countries. Links to [`/office`](https://mfardiansyah.id/office). | [mfardiansyah-id.md](docs/integrations/mfardiansyah-id.md) |
| **[GAOS](https://github.com/ardihikaru/gaos)** | A graph-native agent operating system: product and task management for AI coding agents, with a design gate, a kanban, and integrations for an AI gateway and QA tools. Open source. | Every GAOS product is a hall, and every task is a person who queues, waits at the design gate, gets worked on by an agent and leaves when done. | [gaos.md](docs/integrations/gaos.md) |
| **QA Tool** | The author's Playwright end-to-end testing tool. *Not open source yet; it will be released later.* | Each test run is a QA bot walking through its steps in the QA Lab, passing or failing each one. | [qa-tool.md](docs/integrations/qa-tool.md) |
| **Animora** | The author's video studio: turns a script (naskah) into a rendered video and publishes it to YouTube, Facebook, Instagram and TikTok. | Rendered videos leave the Video Generator; published videos arrive at the YouTube, Facebook, Instagram or TikTok company, with schedules, failed publishes and newly connected accounts shown there too. Pushed by both Animora services, with a public `/feed.json` as pull fallback. | [animora.md](docs/integrations/animora.md) |
| **AI Company** | The author's AI services: ai-manager (chat, vision), stt-manager (speech to text) and tts-manager (text to speech). | Each request is a person queuing at the AI Company in the AI, STT or TTS lane: waiting, then processing, then done. Pushed by the three services (request metadata only, never prompts or text). | [ai-company.md](docs/integrations/ai-company.md) |
| **GitHub** | Organisation webhooks, or one webhook per repo for a personal account, signed with a per-owner secret. No code in another repo. | Issues are people at the org gate in GitHub Valley, pull requests are scrolls, CI runs are carts with job boxes, discussions are guests at the Tea House and stars are lanterns. Bursts are grouped; private repos arrive hidden. | [github.md](docs/integrations/github.md) |
| **GitLab** | Self-hosted GitLab CE/EE project webhooks with a Secret token Brain Town generates. No access token, no code in another repo. | Same Valley as GitHub: groups are gates, projects are halls, issues are people, merge requests are scrolls and pipelines are carts. Private and internal projects arrive hidden. | [gitlab.md](docs/integrations/gitlab.md) |

Nothing in Brain Town is specific to these platforms: any system that can send an HTTP POST
with the documented JSON can join the town.

## Configuration

The static pages take no server configuration. Container and server settings come from an
env file (copy [`.env.example`](.env.example)):

| Variable | Default | Purpose |
| --- | --- | --- |
| `BRAIN_TOWN_MODE` | `demo` | `demo` (simulated events) or `prod`. |
| `PUBLIC_URL` | `http://127.0.0.1:8080` | Public base URL of this instance. |
| `BIND_ADDR` | `127.0.0.1` | Host address the container is published on. |
| `PORT` | `8080` | Host port. |
| `ARCADEDB_URL` | `http://127.0.0.1:2480` | ArcadeDB HTTP API. *For the planned backend.* |
| `ARCADEDB_DATABASE` | `braintown` | Database name. |
| `ARCADEDB_USER` / `ARCADEDB_PASSWORD` | | Database credentials. Keep them in the env file only. |
| `BRAIN_TOWN_SECRET_KEY` | | 32 bytes, base64 (`openssl rand -base64 32`). Encrypts GitHub and GitLab webhook secrets. Required in `prod`. |

In the page itself, `CONFIG` (orgs, repos, channels, creators, `dayLength`) controls names and
pacing.

## Repository layout

```
web/
  town/index.html          the town (single file)
  backoffice/index.html    the back-office (single file, task docs embedded)
src/
  backoffice.src.html      back-office source before the task files are embedded
deploy/
  Dockerfile               nginx 1.30.7 image: town at /, back-office at /backoffice/
  nginx/site.conf          container vhost (+ /healthz)
  edge/brain-town.conf     reference copy of the public TLS edge vhost
compose.yml                one service; one compose project per environment
docs/                      documentation (start at docs/README.md)
artifacts/v1/              the original v1 package, kept as the frozen source of record
```

## Deployment

The pages are static, so they can be hosted anywhere. The author's deployment:

- **Edge:** nginx 1.30.7 terminates TLS (Let's Encrypt) and proxies over WireGuard.
- **App:** two containers from this repo: `demo` (`town.demo.mfardiansyah.id`) and `prod`
  (`town.mfardiansyah.id`).
- **Database:** a shared ArcadeDB server (database `braintown`), wired into prod via env vars.

Step-by-step, including redeploys: [`docs/deployment.md`](docs/deployment.md).

## Roadmap

- [x] Ingest + events backend (Go, `backend/`): `POST /ingest/{gaos,qa,site}/<integration-id>`
      with Bearer tokens, dedupe, validation, rate limit, and `/events` + `/admin/events` SSE.
- [x] Storage in ArcadeDB (graph of integrations, products, events; `docs/api.md`).
- [x] Back-office backed by the real API (login, integrations, tokens, products, event log).
      Still sample data: Settings (retention, account), Pause.
- [x] GitHub organisation webhooks (`POST /ingest/github/<integration-id>`): HMAC-signed, encrypted
      secret, 15 s rollups, private repos hidden; GitHub Valley shows issues, PRs, CI, refs,
      discussions and stars.
- [x] One GitHub integration per owner (personal account or organization), with per-repo hook events, an owner page
      in the back-office and an editable public name for hidden repos.
- [x] GitLab project webhooks (`POST /ingest/gitlab/<integration-id>`): Secret-token auth, same town events and
      rollups as GitHub, private and internal projects hidden.
- [x] Feed puller for JSON Feed 1.1 (`site` and `animora` integrations with a `feedUrl`).
- [x] Animora (`POST /ingest/animora/<integration-id>`): rendered, scheduled, published and failed videos and
      connected accounts from both Animora services, plus its `/feed.json` pulled as a fallback.
- [x] AI Company (`POST /ingest/ai/<integration-id>`): request started/finished events from ai-manager, stt-manager
      and tts-manager.
- [x] Prod town connects to `/events` by default; the demo keeps the simulator (`?sim=1`).
- [ ] Screenshots and a short screen recording in the docs.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). For security
reports, see [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE) © Muhammad Febrian Ardiansyah
