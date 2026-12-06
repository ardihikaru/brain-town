#!/usr/bin/env bash
# Local Brain Town stack for E2E and perf runs: compose project brain-town-e2e, 127.0.0.1 only.
#
#   scripts/stack.sh up       build + start web, api, ArcadeDB (--profile db) and the feed fixture; wait for health.
#                             Then, when the mfardiansyah.id repo is found (SITE_REPO_DIR, SITE_REF), the site services
#                             (--profile site: real site web + api x3, https front, throwaway databases) and wait for them.
#                             Then, when the Animora repo is found (ANIMORA_REPO_DIR, ANIMORA_REF) and has the Brain Town
#                             emitter, the Animora pieces (--profile animora: the real Go server on a throwaway database,
#                             https front) and one run of the real naskah-to-video sender against Brain Town.
#                             Without ANIMORA_REPO_DIR it looks for a directory "animora" next to the main checkout and
#                             next to its ancestors (3 levels up). REQUIRE_ANIMORA=1 makes `up` fail instead of skipping.
#   scripts/stack.sh down     docker compose down -v --remove-orphans (site profile included), then prove nothing is left
#   scripts/stack.sh status   list the project's containers and volumes
#
# Rule (.claude/rules/e2e-automation.md): after ANY local E2E or perf run, the stack is shut down with `down`.
# `npm run test:local` / `perf:local` / `check:all` do that for you, also on failure or Ctrl-C.
set -euo pipefail

E2E_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd "$E2E_DIR/.." && pwd)"
PROJECT=brain-town-e2e
ENV_FILE_PATH="$E2E_DIR/env/.env.local"
STACK_DIR="$E2E_DIR/.stack"
SITE_DIR="$STACK_DIR/site"
SITE_ENV_FILE="$SITE_DIR/site.env"
ANIMORA_DIR="$STACK_DIR/animora"
# Compose profiles: the Brain Town stack always; "site" / "animora" only after enable_site / enable_animora (the later
# phases of `up`, and `down`). "animora-run" holds the one-shot sender, started explicitly with `compose run`.
PROFILE_ARGS=(--profile db)
enable_site() { PROFILE_ARGS+=(--profile site); }
enable_animora() { PROFILE_ARGS+=(--profile animora); }

compose() {
  local args=(-p "$PROJECT" --project-directory "$REPO_DIR" -f "$REPO_DIR/compose.yml" -f "$E2E_DIR/compose.e2e.yml" "${PROFILE_ARGS[@]}")
  if [[ -f "$ENV_FILE_PATH" ]]; then args+=(--env-file "$ENV_FILE_PATH"); fi
  if [[ -f "$SITE_ENV_FILE" ]]; then args+=(--env-file "$SITE_ENV_FILE"); fi
  docker compose "${args[@]}" "$@"
}

# Reads one KEY=value from the env file without sourcing it (values are never printed).
env_value() {
  local key="$1" def="$2" v
  v="${!key:-}"
  if [[ -z "$v" && -f "$ENV_FILE_PATH" ]]; then v="$(grep -E "^${key}=" "$ENV_FILE_PATH" | tail -n1 | cut -d= -f2- || true)"; fi
  printf '%s' "${v:-$def}"
}

make_tls() {
  local tls="$STACK_DIR/tls"
  rm -rf "$tls" && mkdir -p "$tls"
  # Throwaway CA + server certificate for the feed fixture (hostname feed-fixture). Regenerated on every `up`.
  openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=Brain Town E2E throwaway CA" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout "$tls/ca.key" -out "$tls/ca.crt" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=feed-fixture" -keyout "$tls/server.key" -out "$tls/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:feed-fixture\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' >"$tls/ext.cnf"
  openssl x509 -req -in "$tls/server.csr" -CA "$tls/ca.crt" -CAkey "$tls/ca.key" -CAcreateserial -days 7 \
    -extfile "$tls/ext.cnf" -out "$tls/server.crt" 2>/dev/null
  # Second certificate for the mfardiansyah.id https front: the site only sends to https, Brain Town only pulls https.
  openssl req -newkey rsa:2048 -nodes -subj "/CN=brain-town-tls" -keyout "$tls/front.key" -out "$tls/front.csr" 2>/dev/null
  printf 'subjectAltName=DNS:brain-town-tls,DNS:site-pull-tls,DNS:animora-brain-town-tls,DNS:animora-pull-tls\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' >"$tls/front.cnf"
  openssl x509 -req -in "$tls/front.csr" -CA "$tls/ca.crt" -CAkey "$tls/ca.key" -CAcreateserial -days 7 \
    -extfile "$tls/front.cnf" -out "$tls/front.crt" 2>/dev/null
  rm -f "$tls/ca.key" "$tls/server.csr" "$tls/ext.cnf" "$tls/front.csr" "$tls/front.cnf" "$tls/ca.srl"
  chmod 644 "$tls/ca.crt" "$tls/server.crt" "$tls/server.key" "$tls/front.crt" "$tls/front.key"
}

# Exports a clean copy of the site repo (read-only use: `git archive`, independent of its working tree) into
# .stack/site/src. SITE_REPO_DIR defaults to the sibling "mfardiansyah.id" of the MAIN checkout (worktrees live under
# .claude/worktrees, so the main checkout is found through the common git dir). Returns 1 (with a warning) when the
# repo or ref is missing: the stack then starts without the site pieces and the site specs skip.
export_site_source() {
  local repo ref common main
  repo="$(env_value SITE_REPO_DIR "")"
  ref="$(env_value SITE_REF main)"
  if [[ -z "$repo" ]]; then
    common="$(git -C "$REPO_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
    if [[ -n "$common" ]]; then main="$(dirname "$common")"; else main="$REPO_DIR"; fi
    repo="$(dirname "$main")/mfardiansyah.id"
  fi
  if [[ ! -d "$repo" ]] || ! git -C "$repo" rev-parse --verify -q "$ref^{commit}" >/dev/null 2>&1; then
    echo "⚠ site repo or ref not found (SITE_REPO_DIR=$repo, SITE_REF=$ref): starting WITHOUT the mfardiansyah.id services; the site specs will skip" >&2
    return 1
  fi
  rm -rf "$SITE_DIR/src" && mkdir -p "$SITE_DIR/src"
  chmod 700 "$SITE_DIR"
  git -C "$repo" archive "$ref" | tar -x -C "$SITE_DIR/src"
  echo "✔ site source  $repo @ $ref ($(git -C "$repo" rev-parse --short "$ref^{commit}"))"
}

# Random site admin password for this stack only; never printed, removed with .stack on `down`.
write_site_env() {
  (
    umask 077
    printf 'SITE_ADMIN_USER=e2e-admin\nSITE_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 12)" >"$SITE_ENV_FILE"
  )
}

wait_site_healthy() {
  local port deadline
  deadline=$((SECONDS + 240))
  for port in 18281 18282 18283 18284; do
    until curl -fs -o /dev/null --max-time 3 "http://127.0.0.1:$port/healthz"; do
      if ((SECONDS > deadline)); then
        echo "✖ site service on :$port did not become healthy in time" >&2
        compose ps >&2 || true
        compose logs --tail=40 site-init site-api tls-front >&2 || true
        return 1
      fi
      sleep 1
    done
    echo "✔ healthy  http://127.0.0.1:$port/healthz"
  done
}

start_site() {
  local base
  base="$(env_value BRAIN_TOWN_URL http://127.0.0.1:18280)"
  write_site_env
  ADMIN_EMAIL="$(env_value ADMIN_EMAIL "")" ADMIN_PASSWORD="$(env_value ADMIN_PASSWORD "")" BRAIN_TOWN_URL="$base" SITE_DIR="$SITE_DIR" \
    node "$E2E_DIR/site-fixture/provision.mjs"
  enable_site
  # --no-recreate: the Brain Town services already run (and hold the integrations just created); only the site starts.
  compose up -d --build --no-recreate
  wait_site_healthy
}

# Writes e2e/.stack/animora-status.json (read by animora.setup.ts for the skip reason and by with-stack.sh for the end
# banner): available, the ref, the repo used, every path tried (with the rule) and the reason when unavailable.
write_animora_status() {
  local available="$1" ref="$2" repo="$3" reason="$4"
  shift 4
  mkdir -p "$STACK_DIR"
  STATUS_FILE="$STACK_DIR/animora-status.json" node -e '
    const [available, ref, repo, reason, ...tried] = process.argv.slice(1);
    const out = { available: available === "true", ref, repo: repo || null, tried, reason: reason || null };
    require("node:fs").writeFileSync(process.env.STATUS_FILE, JSON.stringify(out, null, 2) + "\n");
  ' "$available" "$ref" "$repo" "$reason" "$@"
}

# Why a candidate directory cannot be used, or nothing (and return 0) when it can: a git repo whose $ref has the Brain
# Town emitter. Read-only git only (rev-parse, cat-file).
animora_candidate_problem() {
  local repo="$1" ref="$2"
  if [[ ! -d "$repo" ]]; then echo "not a directory"; return 1; fi
  if ! git -C "$repo" rev-parse --git-dir >/dev/null 2>&1; then echo "not a git repository"; return 1; fi
  if ! git -C "$repo" rev-parse --verify -q "$ref^{commit}" >/dev/null 2>&1; then echo "ref $ref not found"; return 1; fi
  if ! git -C "$repo" cat-file -e "$ref:server/internal/httpapi/feed_routes.go" 2>/dev/null ||
    ! git -C "$repo" cat-file -e "$ref:naskah-to-video/app/braintown.py" 2>/dev/null; then
    echo "ref $ref has no Brain Town emitter (server/internal/httpapi/feed_routes.go, naskah-to-video/app/braintown.py)"
    return 1
  fi
  return 0
}

# Exports the parts of the Animora repo the e2e needs (the Go server, its Dockerfile, the naskah-to-video app) with
# `git archive` into .stack/animora/src, read-only use like the site export (rev-parse, cat-file, archive only).
# Which repo: ANIMORA_REPO_DIR when set; else a directory named "animora" next to the MAIN checkout and next to each of
# its ancestors, at most 3 levels up (first valid one wins: a git repo whose ANIMORA_REF carries the emitter).
# Returns 1 (with a warning and animora-status.json) when none is usable: the stack then starts without the Animora
# pieces and the animora both-sides specs skip, unless REQUIRE_ANIMORA=1 (checked by `up`).
export_animora_source() {
  local repo ref common main dir i rule problem found="" tried=() tried_desc=()
  repo="$(env_value ANIMORA_REPO_DIR "")"
  ref="$(env_value ANIMORA_REF main)"
  if [[ -n "$repo" ]]; then
    tried+=("$repo")
    if problem="$(animora_candidate_problem "$repo" "$ref")"; then
      found="$repo"
      rule="ANIMORA_REPO_DIR"
    else
      tried_desc+=("$repo ($problem)")
    fi
  else
    common="$(git -C "$REPO_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
    if [[ -n "$common" ]]; then main="$(dirname "$common")"; else main="$REPO_DIR"; fi
    dir="$(dirname "$main")"
    for i in 0 1 2 3; do
      if [[ "$dir" == "/" ]]; then break; fi
      tried+=("$dir/animora")
      if problem="$(animora_candidate_problem "$dir/animora" "$ref")"; then
        found="$dir/animora"
        if ((i == 0)); then rule="sibling of the main checkout"; else rule="next to an ancestor of the main checkout ($i level(s) up)"; fi
        break
      fi
      tried_desc+=("$dir/animora ($problem)")
      dir="$(dirname "$dir")"
    done
  fi
  if [[ -z "$found" ]]; then
    local reason="no usable Animora repo for ref $ref; tried: $(printf '%s; ' "${tried_desc[@]}")"
    reason="${reason%; }"
    write_animora_status false "$ref" "" "$reason" "${tried[@]}"
    echo "⚠ $reason" >&2
    echo "⚠ starting WITHOUT the Animora services; the animora both-sides specs will skip. Set ANIMORA_REPO_DIR=/path/to/animora (shell or env/.env.local) and ANIMORA_REF=<branch with the emitter>" >&2
    return 1
  fi
  rm -rf "$ANIMORA_DIR" && mkdir -p "$ANIMORA_DIR/src" "$ANIMORA_DIR/events"
  chmod 700 "$ANIMORA_DIR"
  git -C "$found" archive "$ref" server deploy/Dockerfile.server naskah-to-video/app | tar -x -C "$ANIMORA_DIR/src"
  write_animora_status true "$ref" "$found" "" "${tried[@]}"
  echo "✔ animora source  $found @ $ref ($(git -C "$found" rev-parse --short "$ref^{commit}")), found by: $rule"
}

wait_animora_healthy() {
  local deadline url
  deadline=$((SECONDS + 300))
  url="http://127.0.0.1:18285/readyz"
  until curl -fs -o /dev/null --max-time 3 "$url"; do
    if ((SECONDS > deadline)); then
      echo "✖ animora server did not become ready in time" >&2
      compose ps >&2 || true
      compose logs --tail=40 animora-init animora-server >&2 || true
      return 1
    fi
    sleep 1
  done
  echo "✔ ready    $url"
}

# The Animora pieces: stack-owned Brain Town "animora" integration (ids and env files under .stack/animora, mode 600),
# the real server on a throwaway database seeded with a public, a private and a nonaktif published video, then ONE run of
# the real naskah-to-video sender (python -m app.braintown send) for the public video. A failed sender is a warning here
# and a red spec there, so the failure is visible where it is checked.
start_animora() {
  local base env_common
  base="$(env_value BRAIN_TOWN_URL http://127.0.0.1:18280)"
  env_common=(ADMIN_EMAIL="$(env_value ADMIN_EMAIL "")" ADMIN_PASSWORD="$(env_value ADMIN_PASSWORD "")" BRAIN_TOWN_URL="$base" ANIMORA_DIR="$ANIMORA_DIR")
  env "${env_common[@]}" node "$E2E_DIR/animora-fixture/provision.mjs" pre
  enable_animora
  compose up -d --build --no-recreate
  wait_animora_healthy
  env "${env_common[@]}" node "$E2E_DIR/animora-fixture/provision.mjs" seed
  if ! compose run --rm animora-sender >"$ANIMORA_DIR/sender.log" 2>&1; then
    echo "⚠ the animora sender reported a failure (see .stack/animora/sender.log); the animora both-sides specs will fail" >&2
  fi
  echo "✔ animora sender  $(grep -c '^delivered' "$ANIMORA_DIR/sender.log" || true) delivered, $(grep -c '^failed' "$ANIMORA_DIR/sender.log" || true) failed"
}

wait_healthy() {
  local base url deadline
  base="$(env_value BRAIN_TOWN_URL http://127.0.0.1:18280)"
  deadline=$((SECONDS + 180))
  for url in "$base/healthz" "$base/api/healthz"; do
    until curl -fs -o /dev/null --max-time 3 "$url"; do
      if ((SECONDS > deadline)); then
        echo "✖ $url did not become healthy in time" >&2
        compose ps >&2 || true
        compose logs --tail=40 api >&2 || true
        return 1
      fi
      sleep 1
    done
    echo "✔ healthy  $url"
  done
}

verify_down() {
  local left
  left="$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}}')"
  left+="$(docker volume ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Name}}')"
  left+="$(docker network ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Name}}')"
  if [[ -n "$left" ]]; then
    echo "✖ $PROJECT still has resources:" >&2
    echo "$left" >&2
    return 1
  fi
  echo "✔ $PROJECT is fully down (no containers, volumes or networks left)"
}

cmd="${1:-}"
case "$cmd" in
  up)
    if [[ ! -f "$ENV_FILE_PATH" ]]; then node "$E2E_DIR/scripts/init-env.mjs"; fi
    mkdir -p "$STACK_DIR/feed"
    chmod 755 "$STACK_DIR" "$STACK_DIR/feed"
    : >"$STACK_DIR/web.env"
    make_tls
    # Animora discovery first, so REQUIRE_ANIMORA=1 can fail before anything is started (nothing to tear down).
    animora_found=0
    if export_animora_source; then animora_found=1; fi
    if [[ "$animora_found" == 0 && "$(env_value REQUIRE_ANIMORA "")" == "1" ]]; then
      echo "✖ REQUIRE_ANIMORA=1 and the Animora repo was not found: not starting the stack (see the paths above)" >&2
      rm -rf "$STACK_DIR"
      exit 1
    fi
    compose up -d --build --remove-orphans
    wait_healthy
    if export_site_source; then start_site; fi
    if [[ "$animora_found" == 1 ]]; then start_animora; fi
    ;;
  down)
    enable_site
    enable_animora
    PROFILE_ARGS+=(--profile animora-run)
    compose down -v --remove-orphans --timeout 10
    rm -rf "$STACK_DIR"
    verify_down
    ;;
  status)
    docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format 'table {{.Names}}\t{{.Status}}'
    docker volume ls --filter "label=com.docker.compose.project=$PROJECT"
    ;;
  *)
    echo "usage: $0 up|down|status" >&2
    exit 2
    ;;
esac
