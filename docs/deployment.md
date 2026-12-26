# Deployment

Brain Town is two static HTML files plus a small Go service (`backend/`) for the back-office
API, ingest and SSE. The pages alone can be hosted anywhere (the back-office then runs on
sample data); the service is needed for real integrations. This repo ships both containers and
documents the author's own setup as a worked example.

## Local

```bash
cp .env.example .env          # set ADMIN_EMAIL and ADMIN_PASSWORD
docker compose up --build     # http://127.0.0.1:8080  and  /backoffice/
```

Without Docker: `python3 -m http.server -d web 8080`, then open `/town/` and `/backoffice/`.

## The container

| Path | Serves |
| --- | --- |
| `/` | `web/town/index.html` |
| `/backoffice` | 301 to `/backoffice/` |
| `/backoffice/` | `web/backoffice/index.html` |
| `/healthz` | `200 ok` |

- `/api/`, `/ingest/`, `/events` and `/admin/events` are proxied to the `api` service (port
  8081, not published). SSE is unbuffered with a 1 h read timeout. If `api` is down the pages
  still serve and the back-office falls back to sample data.
- Image: `nginx:1.30.7-alpine3.24-slim`, read-only root filesystem, 64 MB memory cap.
- `api`: static Go binary on `scratch`, read-only root, 256 MB cap. Data lives in ArcadeDB
  (`ARCADEDB_*`, see `.env.example`). It refuses to start without `ADMIN_EMAIL` and
  `ADMIN_PASSWORD`, and in `prod` mode without `ARCADEDB_URL`.
- **When the database cannot be reached** the api keeps accepting events. Unwritten changes are retried in order
  (1 s, up to 30 s apart) and copied to the `api-data` volume (`DATA_DIR`), so a restart does not lose them. A change
  ArcadeDB refuses for what it is goes to `rejected.jsonl` on that volume and does not block the rest.
  A prune (the hourly delete of old events) that ArcadeDB answers with an error is logged and skipped, since the next
  one covers a later cut; one that gets no answer stays queued.
- `/api/healthz` answers JSON with the queue's state, and `503` once writes have failed for more than two minutes.
  `/healthz` only says that the pages are served.
- Locally, `docker compose --profile db up --build` also runs an ArcadeDB container. Production
  uses the existing ArcadeDB and does not run that service.
- The edge vhost must forward `/ingest/`, `/events`, `/admin/events`, `/consumer/events` and
  `/api/` to the same upstream and must not buffer the streams (`proxy_buffering off`).
- HTML is sent with `Cache-Control: no-cache`, so a redeploy shows at once. An unchanged page answers `304`. HTML and
  SVG files are compressed when the image is built and sent as they are to `https://town.mfardiansyah.id`.
- On stop, both services end open SSE streams at once (web after 1 s); browsers reconnect by themselves.
- Brand assets are served from `/brand/`, plus `/favicon.ico` and `/apple-touch-icon.png`, with a
  one-week cache. The link-preview tags in the HTML are rewritten when another host is
  requested, so the edge must forward `Host` and `X-Forwarded-Proto`.
- TLS and the public hostname belong to the reverse proxy in front.

`compose.yml` runs one project per environment, each with its own env file:

```bash
cp .env.example .env.demo   # edit
ENV_FILE=.env.demo docker compose -p brain-town-demo --env-file .env.demo up -d --build
```

## The author's deployment (worked example)

| Environment | URL | Container | Database |
| --- | --- | --- | --- |
| demo | https://town.demo.mfardiansyah.id (+ `/backoffice/`) | `brain-town-demo`, host port `19202` | none (simulator only) |
| prod | https://town.mfardiansyah.id (+ `/backoffice/`) | `brain-town-prod`, host port `18202` | ArcadeDB, database `braintown`, user `braintown` |

```
 internet ─▶ edge (nginx 1.30.7, TLS, Let's Encrypt) ─WireGuard─▶ app host: brain-town-{demo,prod} containers
                                                                     │
                                                                     └─WireGuard─▶ db host: shared ArcadeDB (:2480)
```

- **Edge vhost:** [`deploy/edge/brain-town.conf`](../deploy/edge/brain-town.conf) is a reference
  copy. Each hostname has its own certificate lineage (`brain-town`, `brain-town-demo`).
  Unknown hosts get `444`. `/` keeps buffering off and a long read timeout, so the SSE streams
  `/events` and `/admin/events` stay open. Rate limits: pages and API 20 r/s per client IP
  (burst 60); `/ingest/` 100 r/s (burst 300), because platform servers may send in batches.
  `/ingest/gitlab/` has its own location with `client_max_body_size 2m` (GitLab push payloads can pass nginx's 1 MB
  default; the app accepts 2 MB). The live edge on clino carries the same block in both server blocks (checked
  2026-12-04: a 1.5 MB body reaches the app, a 2.6 MB body gets `413` at the edge). Keep the two in step when either changes.
- **App host:** this repo is checked out to `~/devel/projects/brain-town`, with `.env.demo` and
  `.env.prod` (mode 600, never committed). Containers bind only to the WireGuard address.
- **Database:** a shared ArcadeDB server with one database per tenant. Brain Town has its
  own database and its own user (not root). Prod gets `ARCADEDB_URL`, `ARCADEDB_DATABASE`,
  `ARCADEDB_USER` and `ARCADEDB_PASSWORD` through `.env.prod`; the `api` service reads them.
  Demo leaves them empty and keeps events in memory only (they reset on restart).
- **Admin login and limits:** `.env.demo` and `.env.prod` also need `ADMIN_EMAIL` and
  `ADMIN_PASSWORD`. `INGEST_RATE` / `INGEST_BURST` (default 50 per second, burst 200) bound each
  integration; above that the API answers `429` with `Retry-After` and senders retry.

### Redeploy after merging to `main`

From a clean, up-to-date `main` on your own machine (needs Docker with buildx, and SSH access to the app host):

```bash
scripts/deploy.sh <ssh-host> all               # demo, then prod once demo is healthy
scripts/deploy.sh <ssh-host> demo              # one environment
scripts/deploy.sh <ssh-host> --rollback prod   # back to the last healthy version before this one
```

The images are built locally and sent over SSH while the old containers keep serving; only the swap interrupts
service. An image tag is a hash of the files in the image, so a service that did not change is not built, sent or
restarted, and demo and prod run the same image. The server keeps the tags in use in `.deploy/` (git-ignored) and the
3 newest images of each service. The API keeps its working set in memory, so two copies cannot overlap: a short gap
remains while it restarts, and senders retry.

Fallback, building on the server (rollback does not know about versions deployed this way):

```bash
cd ~/devel/projects/brain-town && git pull --ff-only
ENV_FILE=.env.demo docker compose -p brain-town-demo --env-file .env.demo up -d --build
ENV_FILE=.env.prod docker compose -p brain-town-prod --env-file .env.prod up -d --build
curl -fsS http://<bind-addr>:19202/healthz && curl -fsS http://<bind-addr>:18202/healthz
```

### Outage alert

`deploy/monitor/outage-alert.py` checks health URLs every minute and tells a chat group after three failures in a
row, every six hours after that, and on recovery. It also reports changes the database refused. Run it from cron on a
machine **outside** the network the services are in; its docstring has the setup. Unsent messages are kept, so when the
chat gateway is in the same outage the message arrives once the gateway is back.
Test: `python3 deploy/monitor/outage_alert_test.py`.

### Check

```bash
curl -sI https://town.demo.mfardiansyah.id/ | head -1             # 200
curl -sI https://town.demo.mfardiansyah.id/backoffice | grep -i ^location   # /backoffice/
curl -sI https://town.mfardiansyah.id/backoffice/ | head -1       # 200
```

## Go-live checklist for the three integrations
Tokens are created in the back-office and passed only through the operator's own secret channel. Never commit them.

1. In the back-office create three integrations (`site`, `gaos`, `qa`) and the products they will send (QA keys such as `sipreport`, `hisv3`; GAOS `p-6`). Set the site integration's feed URL to `https://mfardiansyah.id/feed.json`.
2. Copy each ingest URL and one-time token to its emitter:
   - mfardiansyah.id: `BRAIN_TOWN_ENABLED`, `BRAIN_TOWN_URL`, `BRAIN_TOWN_TOKEN` in `.env` on clinodb (mode 600), then `docker compose up -d`.
   - GAOS (rnd-v3-vpn): token into `deploy/stacks/prod.bt-token` (mode 600), plus `BRAIN_TOWN_ENABLED`, `BRAIN_TOWN_URL`, `BRAIN_TOWN_PUBLIC_PRODUCTS` on the redeploy line.
   - QA tool (rnd-v3): `BRAIN_TOWN_URL`, `BRAIN_TOWN_TOKEN`, `BRAIN_TOWN_PRODUCTS` in `~/.config/qa-automation/playwright-executor.env`, then `systemctl --user restart playwright-executor`.
3. Check each path: move a GAOS card, run one QA case, publish a throwaway note and open `/`. Each should show in the town and in the back-office events page.
4. GAOS on `vm-rnd-ardi` is not upgraded yet; it needs back-office sign-in accounts first.
