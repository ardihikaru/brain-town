#!/usr/bin/env bash
# Build here, send the images over SSH, swap the containers on the server.
#
#   scripts/deploy.sh <ssh-host> demo|prod|all            deploy origin/main ("all": demo first, then prod)
#   scripts/deploy.sh <ssh-host> --rollback demo|prod     go back to the last healthy version before this one
#
# An image tag is a hash of the files that go into the image, so an unchanged service is not built, sent or restarted,
# and demo and prod run the same image. The server needs its checkout and .env.demo / .env.prod (docs/deployment.md);
# this script never prints them. BRAIN_TOWN_DIR overrides the checkout path, relative to the remote home directory.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

usage() { sed -n '2,5s/^# \{0,1\}//p' "${BASH_SOURCE[0]}" >&2; exit 2; }
die() { echo "✖ $*" >&2; exit 1; }

[[ $# -ge 2 && "$1" != -* ]] || usage
HOST="$1"
ACTION=deploy
if [[ "$2" == --rollback ]]; then ACTION=rollback; shift; fi
[[ $# -eq 2 ]] || usage
case "$2" in
  demo | prod) ENVS=("$2") ;;
  all) [[ "$ACTION" == deploy ]] || usage; ENVS=(demo prod) ;;
  *) usage ;;
esac
DIR="${BRAIN_TOWN_DIR:-devel/projects/brain-town}"
[[ "$DIR" =~ ^[A-Za-z0-9._/-]+$ ]] || die "BRAIN_TOWN_DIR has unsupported characters"

# One SSH connection for every step.
CTL="$(mktemp -d)"
SSH=(ssh -o ControlMaster=auto -o ControlPath="$CTL/s" -o ControlPersist=60 "$HOST")
trap '"${SSH[@]}" -O exit >/dev/null 2>&1 || true; rm -rf "$CTL"' EXIT

phase_start=$SECONDS
phase() { printf '✔ %-28s %3ds\n' "$1" $((SECONDS - phase_start)); phase_start=$SECONDS; }

# Runs on the server: remote <dir> <action> <env> <web tag> <api tag> <commit>
remote() {
  "${SSH[@]}" bash -s -- "$DIR" "$@" <<'REMOTE'
set -euo pipefail
main() {
  cd "$1"
  local action="$2" env="$3" web="$4" api="$5" commit="$6"
  # <env>.env = tags in use, .good = last version that became healthy, .prev = the healthy one before it.
  # An empty file means the images built on the server itself (tag = mode), as before this script existed.
  local cur=".deploy/$env.env" good=".deploy/$env.good" prev=".deploy/$env.prev"
  [[ -f ".env.$env" ]] || { echo "✖ .env.$env is missing on the server" >&2; exit 1; }
  mkdir -p .deploy
  exec 9>.deploy/lock
  flock -n 9 || { echo "✖ another deploy is running on the server" >&2; exit 1; }
  [[ -f "$good" ]] || : >"$good"

  if [[ "$action" == deploy ]]; then
    git pull -q --ff-only </dev/null
    [[ "$(git rev-parse HEAD)" == "$commit" ]] || { echo "✖ the server checkout is not at $commit" >&2; exit 1; }
    printf 'WEB_TAG=%s\nAPI_TAG=%s\n' "$web" "$api" >"$cur"
  elif [[ -f "$cur" ]] && ! cmp -s "$cur" "$good"; then
    cp "$good" "$cur" # the last deploy never became healthy
  elif [[ -f "$prev" ]]; then
    cp "$prev" "$cur"
  else
    echo "✖ no earlier version recorded for $env" >&2; exit 1
  fi

  export ENV_FILE=".env.$env"
  local dc=(docker compose -p "brain-town-$env" --env-file ".env.$env" --env-file "$cur")
  "${dc[@]}" up -d --no-build --pull never </dev/null 2>&1

  local addr deadline=$((SECONDS + 120)) path
  addr="$("${dc[@]}" port web 80 </dev/null)"
  for path in /healthz /api/healthz; do
    until curl -fs -o /dev/null --max-time 2 "http://$addr$path"; do
      if ((SECONDS > deadline)); then
        echo "✖ $env: $path is not healthy" >&2
        "${dc[@]}" ps </dev/null >&2 || true
        exit 1
      fi
      sleep 0.2
    done
  done

  if ! cmp -s "$cur" "$good"; then cp "$good" "$prev"; cp "$cur" "$good"; fi

  # Keep the 3 newest deployed images of each service, and any that a .deploy file still names.
  local repo tag
  for repo in brain-town-web brain-town-api; do
    { docker image ls "$repo" --format '{{.Tag}}' | grep -E '^[0-9a-f]{12}$' | tail -n +4 || true; } | while read -r tag; do
      grep -qs "=$tag\$" .deploy/*.env .deploy/*.good .deploy/*.prev || docker image rm "$repo:$tag" >/dev/null 2>&1 || true
    done
  done
}
main "$@"
exit
REMOTE
}

if [[ "$ACTION" == rollback ]]; then
  remote rollback "${ENVS[0]}" - - -
  phase "rollback ${ENVS[0]}"
  exit
fi

[[ -z "$(git status --porcelain)" ]] || die "the working tree is not clean"
git fetch -q origin main
COMMIT="$(git rev-parse HEAD)"
[[ "$COMMIT" == "$(git rev-parse origin/main)" ]] || die "HEAD is not origin/main"

content_tag() { git ls-tree -r HEAD -- "$@" | grep -v '_test\.go$' | sha256sum | cut -c1-12; }
WEB_TAG="$(content_tag .dockerignore deploy/Dockerfile deploy/nginx web)"
API_TAG="$(content_tag backend)"
echo "commit ${COMMIT:0:7}  web:$WEB_TAG  api:$API_TAG"

have="$("${SSH[@]}" "docker image ls --format '{{.Repository}}:{{.Tag}}'")"
missing=() pids=()
build() { # <image> <docker build args…>
  if grep -qxF "$1" <<<"$have"; then echo "· $1 is already on the server"; return; fi
  missing+=("$1")
  docker buildx build -q --load --platform linux/amd64 --provenance=false -t "$@" >/dev/null &
  pids+=($!)
}
build "brain-town-web:$WEB_TAG" -f deploy/Dockerfile .
build "brain-town-api:$API_TAG" backend
for pid in "${pids[@]}"; do wait "$pid" || die "image build failed; nothing was changed on the server"; done
phase build

if ((${#missing[@]})); then
  docker save "${missing[@]}" | gzip -1 | "${SSH[@]}" "gunzip | docker load -q" >/dev/null
fi
phase "send ${#missing[@]} image(s)"

for env in "${ENVS[@]}"; do
  remote deploy "$env" "$WEB_TAG" "$API_TAG" "$COMMIT" ||
    die "$env failed. Go back with: scripts/deploy.sh $HOST --rollback $env"
  phase "$env swapped and healthy"
done
