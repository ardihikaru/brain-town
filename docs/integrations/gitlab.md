# GitLab → Brain Town

> **Platform:** self-hosted GitLab CE/EE project webhooks.
> **In the town:** same Valley as GitHub. Each GitLab group (or user) is a gate in GitHub Valley and each project is a hall behind it.
> Issues are people, merge requests are scrolls, pipelines are carts. A small GitLab badge marks the gate.
> **Status:** integration contract (v1). Receiver: `backend/internal/gitlab`.

Like GitHub, GitLab needs **no code in another repo** and no access token. GitLab sends its own webhook payloads to
Brain Town; Brain Town checks the Secret token, keeps only what the town needs, and turns them into the same town events
GitHub produces (`issue.opened`, `pr.merged`, `ci.run`, ...), so the town has no new renderers.

## Prepare

What you need:

- **No GitLab access token.** Brain Town only receives webhooks. GitLab sends a Secret token that Brain Town generates.
- **Maintainer (or Owner) role** on each GitLab project to connect. GitLab Free/CE has project webhooks only, so each
  project needs its own webhook. All of them use the same URL and secret.
- The GitLab server must **reach the Brain Town host over HTTPS** (outbound port 443). Ask the GitLab admin about a
  firewall or an egress proxy.
- A Brain Town admin login.
- The list of projects. Private and internal projects show under an alias automatically.

## Setup

Self-hosted GitLab CE, per project:

1. In Brain Town, Integrations, Code hosting, **Add GitLab**. Enter the group (or username) the projects live in.
2. Copy the **Payload URL** and the **Secret token** from the GitLab card.
3. In GitLab, open the project, Settings, Webhooks, **Add new webhook**.
4. **URL:** paste the Payload URL (`https://<brain-town>/ingest/gitlab/<integration-id>`). **Secret token:** paste the secret.
5. **Trigger:** tick Push events (all branches), Tag push events, Comments, Issues events, Merge request events and
   Pipeline events.
6. Keep **Enable SSL verification** on. Select **Add webhook**.
7. Next to the new webhook, select **Test**, then **Push events**. GitLab should show
   "Hook executed successfully: HTTP 202".
8. Back in Brain Town the project appears on the GitLab card. Repeat steps 3 to 7 for every project.

GitLab has no `ping`. The Test dropdown sends a sample event (for example Push events), and that counts as the first
delivery: the project shows up and the event is ticked on the setup page. A delivery whose project belongs to another
group than the integration's is rejected (`422`).

Owner type (`organization` for a GitLab group, `user` for a personal namespace) is whatever the admin sets on the
integration; GitLab payloads do not say it reliably, so it is never adopted from a delivery.

### Owners and repos in the town

`GET /api/town` lists the group as an owner and each project as a repo, with the same fields as for GitHub plus
`kind`: `"gitlab"` for an owner whose webhook integration is a GitLab one (`"github"` for GitHub; omitted for an owner
with no webhook integration). If one public owner name is backed by both a GitHub and a GitLab integration, `kind` is
`"github"` (deterministic; the town also learns the host from events). A hidden owner still shows only its alias and
`type` `""`; `kind` carries no name and stays.

In the admin list (`GET /api/admin/integrations`) a GitLab integration has `events` (the `X-Gitlab-Event` values seen)
and `repos[].hookEvents` per project, sorted, like GitHub. GitLab has no ping, so every authenticated delivery
(accepted, ignored or skipped) adds its event name to the project's `hookEvents` and to `events`.

### Subscribed events

| Tier | GitLab trigger | Why |
| --- | --- | --- |
| **Mandatory** | Issues events, Merge request events | Without them the group gate stays empty. |
| **Recommended** | Pipeline events | CI carts on the halls. |
| **Optional** | Comments, Push events, Tag push events | Extra life in the valley. Grouped (see Rollups). |

Any other event (including `Confidential Issue Hook`, `Confidential Note Hook` and `System Hook`) is answered
`202 {"status":"ignored"}` and not stored. The `X-Gitlab-Event` value of every authenticated delivery is recorded on the
integration, so the setup page can tick it.

## Request headers

```http
POST /ingest/gitlab/<integration-id>
Content-Type: application/json
X-Gitlab-Event: Merge Request Hook
X-Gitlab-Token: <the whsec_ secret, plain text>
Idempotency-Key: <uuid, stable across retries and Resend (GitLab 17.4 and later)>
X-Gitlab-Event-UUID: <uuid per event>
X-Gitlab-Webhook-UUID: <uuid per webhook>
X-Gitlab-Instance: https://gitlab.example.com
```

- The **delivery id** is `Idempotency-Key`, else `X-Gitlab-Event-UUID`. `X-Gitlab-Webhook-UUID` is never used: it
  identifies the hook, is the same for every delivery of that hook, and would turn every later delivery into a `409`.
- `X-Gitlab-Token` is compared with the secret in constant time. GitLab sends it as plain text, so keep the Payload URL
  on HTTPS with SSL verification on.
- Only `Content-Type: application/json` is accepted.

## Responses

| Status | When |
| --- | --- |
| `202` | `{"status":"accepted"}` stored (or queued in a rollup), `{"status":"ignored"}` for an event, action or confidential item the town does not use, `{"status":"skipped"}` for a bot actor. GitLab always gets its answer at once; nothing waits for the rollup. |
| `401` | Unknown integration or not a GitLab integration (answered before the body is read), missing or wrong `X-Gitlab-Token` (`token missing or wrong`). Logged as rejected for a known integration. |
| `409` | The delivery id (`Idempotency-Key`, else `X-Gitlab-Event-UUID`) was already accepted for this integration. Grouped deliveries are claimed too. |
| `413` | Body over 2 MB. |
| `415` | Content type is not `application/json`. |
| `422` | Missing `X-Gitlab-Event` (`field: X-Gitlab-Event`), no delivery id or one over 128 characters (`field: Idempotency-Key`), body not a JSON object (`field: body`), no `project.path_with_namespace` (`field: project`), or group mismatch (`field: organization`). |
| `429` | Over the per-integration rate (`INGEST_RATE`/`INGEST_BURST`, same bucket logic as the other sources). `Retry-After: 1`. |
| `503` | Busy: more than 4 bodies are already being read and no slot freed within about 2 s (`Retry-After: 1`; the body was not read, GitLab retries). Also: `BRAIN_TOWN_SECRET_KEY` is not configured, so the secret cannot be decrypted. |

**Org check.** The delivery's org is the first segment of `project.path_with_namespace` (case kept; a subgroup project
uses its top group, so `satumedis/team/sub/satu-pharma` is org `satumedis`). If the integration has an org set, they must be equal (case-insensitive), otherwise
`422 {"field":"organization"}`. If the integration has no org yet, the first accepted delivery sets it. The repo (town
product) is the last segment of `project.path_with_namespace` (`satu-pharma` in the example). Real GitLab payloads
have no `project.path`; it is used only when a sender includes it, and then it wins. With neither, the delivery is
`422 {"field":"project"}`.

## Storage and privacy

The GitLab payload is **never stored**. Brain Town stores the same small envelope as for GitHub (see
[github.md](github.md#stored-and-public-envelope)), so comment bodies, commit messages, user names, emails and avatars
never reach the database or any stream. Event ids are `gl-<delivery id>` for single events and
`gl-roll-<first delivery id>` for rollups.

- **Visibility.** A project is public only when `project.visibility_level` is `20`. Private (`0`), internal (`10`) and a
  missing level are all reported as `hidden`, so a new product is created hidden and its name is replaced by an alias on
  `/events`. After that, the back-office visibility wins. Hidden events lose `task.title` and the `data` fields `title`,
  `url`, `ref`, `label`, `branch`, `workflow`, `check`; colours and counts stay (same masking as GitHub).
- **Confidential items.** A confidential issue (`object_attributes.confidential`, or a top-level `event_type` of
  `confidential_issue`), a note whose top-level `event_type` is `confidential_note` (the header is still `Note Hook`),
  an internal note (`object_attributes.internal`) and a note on a confidential issue are answered `202 ignored` and
  never stored.
- **Bots.** Note Hook and merge request `approval` deliveries from a user named `project_<n>_bot...` or `group_<n>_bot...`
  (read from `user.username`, else `user_username`; GitLab sends no bot flag), are skipped (`202 skipped`). Bot issues and merge requests are kept.

## Event mapping

`G` = grouped into a rollup (see Rollups). `task` is `{id: iid as a string, title, kind}` for issue, merge request and
note events; it is absent for repo-level events.

| GitLab event (action) | Town `type` | `data` | `G` |
| --- | --- | --- | --- |
| Push Hook, `before` all zeros (new branch) | `ref.created` | `refType` `branch`, `count`, `ref` (branch name) | G per repo + refType |
| Push Hook, `after` all zeros (branch deleted) | `ref.deleted` | `refType` `branch`, `count`, `ref` | G per repo + refType |
| Push Hook, `total_commits_count` above 0 | `repo.pushed` | `commits`, `branch` | G per repo + branch |
| Push Hook, nothing else | ignored | | |
| Tag Push Hook, `before` / `after` all zeros | `ref.created` / `ref.deleted` | `refType` `tag`, `count`, `ref` (without `refs/tags/`) | G per repo + refType |
| Merge Request Hook `open`, `reopen` | `pr.opened` | `pr` (iid), `draft` (`draft`, else `work_in_progress`), `issue` (first `Closes/Fixes/Resolves #n` in the description, else omitted) | |
| Merge Request Hook `merge` | `pr.merged` | `pr`, `issue` | |
| Merge Request Hook `close` | `pr.closed` | `pr`, `issue` | |
| Merge Request Hook `approval` (one user approves) | `pr.reviewed` | `pr`, `approved` (count) | G per MR |
| Merge Request Hook `update` that turns a draft into a ready MR (`changes.draft` true to false, legacy `changes.work_in_progress`, or a title losing its `Draft:`/`WIP:` prefix) | `pr.opened` | `pr`, `draft` `false`, `issue`, `gitlab` | |
| Merge Request Hook `approved`, `unapproval`, `unapproved`, any other `update` | ignored | | |
| Issue Hook `open`, `reopen` | `issue.opened` | `labels` (colours only) | |
| Issue Hook `close` | `issue.closed` | `reason` `completed` | |
| Issue Hook `update` with a non-empty new assignee list | `issue.assigned` | | |
| Issue Hook other updates, or a confidential issue | ignored | | |
| Note Hook on an Issue or a MergeRequest | `issue.commented` | `count`; `task.kind` is `issue` or `pr` | G per task |
| Note Hook on a Commit or Snippet, a confidential or internal note, an edited note | ignored | | |
| Pipeline Hook `success`, `failed`, `canceled` | `ci.run` | `run` (pipeline id), `status` (`passed`, `failed`; canceled counts as failed), `jobs` `{total, done, failed}` from `builds[]`, `pr` (merge request iid, when present), `workflow` (`object_attributes.name`, else `pipeline`) | G per run |
| Pipeline Hook other statuses | ignored | | |

### The `gitlab` data object and host pinning

Every merge request event (`pr.opened`, `pr.merged`, `pr.closed`, `pr.reviewed`) also carries
`data.gitlab = {"host", "pathWithNamespace", "projectId"}`: `host` is the hostname (no scheme, no port) of
`project.web_url`, `pathWithNamespace` is `project.path_with_namespace` and `projectId` is `project.id` as a number.
It is for the GAOS consumer, which routes a merge request back to its GitLab project. If any of the three is missing
the object is left out. It is **never** in the public stream (`GET /events`, the admin views of it and the town API),
for public and hidden products alike; only `GET /consumer/events` carries it.

The integration is bound to one GitLab instance: the host of the first accepted delivery is stored as the
integration's `instance` (read-only in the admin list) and a later delivery whose `project.web_url` host differs is
`422` `delivery is for another GitLab instance` and recorded as rejected. A delivery for another group is still
rejected as before.

`approved` is GitLab's "fully approved" and is not mapped: counting it as well as `approval` would count one approval twice.
A push that creates a branch and carries commits yields both `ref.created` and `repo.pushed`; each is its own rollup.

## Rollups

Same engine as GitHub (see [github.md](github.md#rollups)): key integration + repo + subject + town type, 15 s window
from the first delivery, `gl-roll-` ids, at most 1,000 open rollups, CI job state kept per pipeline, every delivery id
claimed on arrival (`409` on a repeat), open rollups flushed on shutdown. Issue and merge request numbers overlap in
GitLab, so a note's rollup subject includes its kind.

## Secret

- Format `whsec_` + 32 random bytes, base64url, generated on create and on rotate, same as GitHub. It is the Secret token
  in the GitLab webhook form.
- Stored as AES-256-GCM ciphertext with `BRAIN_TOWN_SECRET_KEY`; the plaintext is never persisted or logged.
- `GET /api/admin/integrations/{id}/secret` (admin session, `Cache-Control: no-store`) returns `{"secret":"whsec_…"}` for
  a GitHub or GitLab integration, `404` for any other kind. Rotating makes the old secret stop working at once: update
  every project hook afterwards.
- A `bt_c_` consumer token scoped `kinds: ["gitlab"]` reads GitLab events from `/consumer/events`; see
  [gaos-consumer.md](gaos-consumer.md).

## Troubleshooting

- **401 in GitLab's Recent events.** The Secret token is missing or wrong. Paste it again from the GitLab card, or rotate
  it in Brain Town and update the token on every project hook.
- **413.** The payload is over the limit. The app accepts 2 MB; check the proxy in front of it (`client_max_body_size`
  for `/ingest/gitlab/`). See [deployment.md](../deployment.md).
- **"Hook execution failed: connection refused", "timed out" or "execution expired".** The GitLab server cannot reach
  Brain Town: check egress, the firewall and any proxy on the GitLab host (outbound 443).
- **SSL error.** Keep SSL verification on and ask the GitLab admin to trust the public CA chain of the Brain Town host.
  Do not turn verification off.
- **422 `organization`.** The project is in another group than the integration's. Create another GitLab integration for
  that group.

## Done checklist

- [ ] The Test, Push events button in GitLab shows `HTTP 202` and the project appears on the GitLab card.
- [ ] A wrong Secret token is refused with `401` and logged as rejected.
- [ ] Opening, assigning and closing an issue walks a person through GitHub Valley.
- [ ] Ten comments in a few seconds become one `issue.commented` with `count: 10`.
- [ ] A private or internal project appears under an alias with no titles.
