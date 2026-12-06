# AI Company → Brain Town

> **Platform:** the AI Company — the author's three AI services: ai-manager (chat and vision through AI providers), stt-manager (speech to text) and tts-manager (text to speech and voice cloning).
> **In the town:** every request is a person queuing at the AI Company, in the lane of its service (AI, STT or TTS): waiting, then processing, then done.
> **Status:** receiver built (`/ingest/ai/<id>`, push only, no feed). Live in production since 2026-12-06.

---

## Task: connect ai-manager, stt-manager and tts-manager to Brain Town

Repo: ai-manager, stt-manager, tts-manager · Receiver: `https://town.example` (your Brain Town host)

Brain Town shows the work of the AI services as it happens: a request joins the queue when it starts and leaves when it finishes. Each service has to tell Brain Town when that happens. Brain Town never calls the senders back.

One Brain Town integration (kind `ai`) per deployment. All three services use the **same** integration id and bearer token.

### Configuration

Names only; values live in each service's deploy secrets and are never committed. The names are identical in the three services.

| Setting | Example | Notes |
| --- | --- | --- |
| `BRAIN_TOWN_ENABLED` | `true` | `true`/`false`, default off. When off, or when the URL or token is empty, nothing is sent and no goroutine does network work. |
| `BRAIN_TOWN_URL` | `https://town.example/ingest/ai/<integration-id>` | The full ingest URL, including the id. https only, except http to loopback (`127.0.0.1`, `localhost`, `::1`) for local testing. |
| `BRAIN_TOWN_TOKEN` | `bt_live_...` | Sent as `Authorization: Bearer <token>`. |

The URL and token come from the Brain Town back-office, Integrations, AI Company.

### Request

```http
POST /ingest/ai/<integration-id>
Authorization: Bearer bt_live_...
Content-Type: application/json
Idempotency-Key: <event id>
```

`Idempotency-Key` is optional; it defaults to the body `id`. The body is at most 64 KiB; the senders keep it under 2 KiB.

```json
{ "id": "ai-tts-k3j9x2-s", "type": "ai.request.started", "at": "2026-12-01T09:14:03Z", "data": { } }
```

- `id`: at most 128 characters, stable across retries (the shapes below).
- `type`: `ai.request.started` or `ai.request.finished`.
- `at`: UTC, RFC 3339.

### When to send

One `started` and one `finished` per inbound work request. Not for health, provider lists, usage, admin, polling GETs or swagger.

| Moment | `type` | `id` | `data` (`*` = required) |
| --- | --- | --- | --- |
| A work request begins | `ai.request.started` | `ai-<service>-<request>-s` | `service`*, `request`*, `operation`, `provider`, `model` |
| It completes, fails or is rejected | `ai.request.finished` | `ai-<service>-<request>-f` | `service`*, `request`*, `status`*, `durationMs`, `operation`, `provider`, `model` |

What counts as a request, per service:

- ai-manager: `POST /v1/chat` is `chat`, `POST /v1/vision` is `vision`, and `POST /v1/questions/{id}/answer` (the resume turn after a question is answered) is `chat`. Like `/v1/chat` with `X-Request-ID`, it is async: `finished` is sent when the background run completes, not at the 202.
- stt-manager: `POST /v1/transcribe` is `transcribe`; a streaming session is `stream` (one pair per session: `started` at open, `finished` at finalize, admin abort, session expiry or service stop).
- tts-manager: `POST /v1/tts/synthesize` is `synthesize`, `GET /v1/tts/synthesize/stream` is `stream`, `POST /v1/tts/voice-clone` is `voice`.

```json
{
  "id": "ai-tts-k3j9x2-f",
  "type": "ai.request.finished",
  "at": "2026-12-01T09:14:05Z",
  "data": { "service": "tts", "request": "k3j9x2", "status": "ok", "durationMs": 1840,
            "operation": "synthesize", "provider": "minimax", "model": "speech-02" }
}
```

### Field rules

- `service` is `ai`, `stt` or `tts`; missing or anything else is `422` with `field` `data.service`.
- `request` is an opaque id the **sender** generates for each request (random; never the caller's own request id or `X-Request-Id`): 1 to 64 characters of `A-Z a-z 0-9 _ -`. It is the same on the `started` and the `finished` of one request. Missing or invalid is `422` `data.request`. It is checked after `service`.
- `status` (`ai.request.finished` only) is `ok` (2xx or 3xx), `error` (5xx, upstream or provider failure, panic) or `rejected` (4xx after sign-in: validation, rate limit; a 401 is refused before the tracker and sends no event). Missing or anything else is `422` `data.status`.
- `durationMs` (`ai.request.finished` only) is a number from 0 to 86400000; it is rounded to an integer. Anything else is silently dropped (never `422`).
- `operation` is one of `chat`, `vision`, `transcribe`, `stream`, `synthesize`, `voice`; anything else is silently dropped.
- `provider` is the vendor that served the request (for example `claude`, `codex`, `minimax`, `azure`), lower case, 1 to 32 characters of `a-z 0-9 . _ -`; invalid is silently dropped. Fill it when readily known at the end of the request, otherwise omit it. Never the caller's label.
- `model` is 1 to 64 characters of `A-Z a-z 0-9 . _ : / -`; invalid is silently dropped.
- Only the fields in the table are kept; every other `data` key is dropped by Brain Town. Never send a prompt, messages, text, transcript, audio, voice ids, caller or app labels, user ids, IPs, API keys or error text.
- An unknown `type` is `422` `type`.

### Responses from Brain Town

| Status | Meaning |
| --- | --- |
| `202` | Accepted. |
| `409` | This `Idempotency-Key` (else `id`) was already accepted. Treat as delivered. |
| `401` | Token missing or wrong, or unknown integration. |
| `422` | Body failed validation. The JSON body is `{"error": "...", "field": "..."}`. |
| `429` | Rate limited. Wait for `Retry-After` and retry. |

The senders treat any `2xx` and `409` as delivered.

### Delivery rules

- Fire and forget: a bounded in-memory queue (for example 512) with one background sender goroutine. Enqueueing never blocks; when the queue is full the event is dropped and counted.
- https only (see the URL note above), no redirects followed, 3 second timeout per attempt.
- Bounded retry: up to 3 attempts on a network error, `5xx` or `429` (honour `Retry-After`, capped at 5 seconds); no retry on any other `4xx`.
- The token is never logged, nor put in an error message.
- A Brain Town outage must never slow, fail or change any real request or response.

## In the town

Requests appear in the AI Company's queue lanes for AI, STT and TTS. A request waits, is processed, and is done: `ai.request.started` puts it in the queue and `ai.request.finished` completes it (a non-`ok` status is shown as a neutral failure, with no error text). A request that was started and never finished is dropped 30 minutes after its own `at` (2 hours for `operation: "stream"`); it never counts in the last-hour totals, which count `ai.request.finished` only. After a reload the replay ignores such starts, so an unfinished request never shows as in progress past its window. After a page load the town rebuilds the recent state from `/events?replay=…&kind=ai`.

The AI Company stands in the centre of town, on the block between LinkedIn Street and the south road (tiles x 31 to 36, y 19 to 24): the tower on the west strip (a stepped aqua tower with a gold-collared spire, 9.2 tiles to the beacon, the tallest building in town) with its glass portal facing east, and the three lanes (AI, STT, TTS) running east from the portal toward the road at x 36. It replaced the decorative Merchant House. Each lane has two desks, a line of up to six people and a `+n` badge past eight; people arrive at the east end of the lane, and requests that did not finish walk back out the same way. The old site in the north (x 30 to 33, y 1.6 to 7.4) is now the Castle Garden.

## Privacy and masking

- Brain Town stores a rebuilt event, never the raw body: `{"id","type","at","product":"@ai-company","org":<the integration's org, if set>,"data":<allowlisted data>}`.
- Accepted events register the product `@ai-company` (name "AI Company", public, Sources label "AI", default hall "AI Company tower").
- On `/events` the frame is `{"seq","id","type","source":"ai","at","payload":{...}}`.
- If the product `@ai-company` or its org is set to hidden in the back-office, the product and org are replaced by their aliases and `provider` and `model` (and `caller`, `prompt`, `text` if they ever appear) are removed from `data`. `service`, `request`, `operation`, `status` and `durationMs` stay.

## Done when

- [ ] With `BRAIN_TOWN_ENABLED` off (or the URL or token empty), no request leaves any of the three services.
- [ ] One chat request to ai-manager produces exactly one `ai.request.started` and one `ai.request.finished`, with the same `request` and `service` `ai`.
- [ ] An async request finishes when its background run completes, not at the 202.
- [ ] A streaming STT session and a streaming TTS call each produce one started and one finished.
- [ ] A 4xx answer after sign-in gives `status` `rejected`; a 5xx or provider failure gives `error`; an unauthenticated (401) request sends no event.
- [ ] A `409` from Brain Town is treated as delivered; a retried event carries the same `id`.
- [ ] With Brain Town unreachable or slow, no request is slowed, failed or changed.
- [ ] No body contains a prompt, text, transcript, caller label, key or error text; the token never appears in logs.
- [ ] A graceful restart of a service loses no finished event: open requests are finished (or handed over to the restarted process) before it stops.

## Try it by hand

```bash
curl -X POST "https://town.example/ingest/ai/<integration-id>" \
  -H "Authorization: Bearer bt_live_..." -H "Content-Type: application/json" \
  -d '{"id":"ai-tts-test1-s","type":"ai.request.started","at":"2026-12-01T09:00:00Z","data":{"service":"tts","request":"test1","operation":"synthesize"}}'
```

`202` the first time, `409` when sent again. A person should join the TTS lane at the AI Company, and the delivery shows in the back-office event log.

## Automated check

The both-sides behaviour (both types for every service, field validation, dedupe, masking) is covered by the E2E suite against the local stack: `e2e/tests/api/stream/integrations/ai-company/` (`cd e2e && npm run test:local -- tests/api/stream/integrations`).

## As built

- Production integration id `ai-69c96b` (kind `ai`). One integration is shared by all three services; the receiver is the production Brain Town.
- Hosts: ai-manager and tts-manager run on `rnd-v2-vpn`, stt-manager runs on `clinodb` (systemd user units). The Brain Town demo and production run on `rnd-v2-vpn`.
- Env: `BRAIN_TOWN_ENABLED`, `BRAIN_TOWN_URL` and `BRAIN_TOWN_TOKEN` live in each service's `.env` (mode 600) in the sender repo checkout on its host: `apps/ai-manager/.env` and `apps/tts-manager/.env` on `rnd-v2-vpn`, `apps/stt-manager/.env` on `clinodb`. They are never committed. The token is shown once in the back-office; rotate it there, update all three files, then restart the three services.
- Sender: the shared Go module `apps/brain-town-emitter` in the `ardi-personal-workspace-ai` repo (first shipped in its PR #371; question answers and shutdown handling added in PR #373).
- Shutdown handling (sender PR #373): on a graceful stop ai-manager first waits, within its existing 10 second grace, for async runs to end. The sender then waits up to 5 seconds for requests still open (streaming STT sessions are not waited for, since they cannot be finalized after the stop) and finishes any that cannot complete as `error`. An async ai-manager run whose worker job is journaled is handed over instead: the restarted process re-attaches to the job and sends its `finished` with the same `request` id and the real status. Finally the queue is drained for at most 2 seconds.
- First live events, 2026-12-06: seen live for `ai`/`chat` (provider `claude`), `stt`/`transcribe` (provider `azure`) and `tts`/`synthesize` (provider `azure`), all with status `ok`.
- Town layout (as built): everything AI is positioned from one origin `AIO` in `web/town/index.html` (the portal face `x 32.6`, the middle lane `y 21.05`; the lanes are at `y` 20.35, 21.05 and 21.75). The Posting Stalls 5 to 7 moved out of the block to the north and south-west sides of LinkedIn Street (still eight stalls). On phones the default camera is framed by `aiFrame()`, computed from the real geometry and the measured title and feed panels so the AI label and the whole queue fit between them, and the "AI Company" jump uses `aiJump()` at zoom 1.05 so the `+n` badges show (it falls back to the `aiFrame()` view when the label would not fit under the title panel on a short phone). On every other viewport the jump uses `aiJumpFit()`: it frames the label top down to the lowest TTS badge in the biggest free rectangle between the panels (zoom at most 1.25). The AI label is placed first, never fades for walkers or queue traffic, and is pinned under the panels or the top edge (sticky) while the crown is still in view; it hides only past the crown top, the bottom of the screen or when it is wider than the screen. Test hook: `window.brainTown.labels()` also returns `viewport`, `occluders` and per label `nudge`, `pinned`, `reason`, `visible` (the AI label adds `chips`).
- Decisions: a 401 (missing or wrong credentials at the service) is refused before the tracker and sends no event. No caller label is ever sent (no `caller` field); the town shows the kind of request and its duration only.
