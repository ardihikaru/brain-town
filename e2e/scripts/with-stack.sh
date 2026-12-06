#!/usr/bin/env bash
# Runs a command against a fresh local stack and ALWAYS shuts the stack down afterwards
# (normal exit, failure, Ctrl-C or kill): stack up → command → stack down.
#
#   scripts/with-stack.sh npx playwright test [args]     (npm run test:local -- [args])
#   scripts/with-stack.sh --perf bash perf/run.sh        (npm run perf:local)
#
# --perf raises INGEST_RATE / INGEST_BURST for this stack only, so k6 measures the API, not the limiter.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE/.."

if [[ "${1:-}" == "--perf" ]]; then
  shift
  export INGEST_RATE=100000 INGEST_BURST=100000
fi
if [[ $# -eq 0 ]]; then
  echo "usage: $0 [--perf] <command...>" >&2
  exit 2
fi

teardown() {
  echo "── shutting down the local stack (brain-town-e2e) ──"
  bash "$HERE/stack.sh" down
}
trap teardown EXIT
trap 'exit 130' INT TERM

bash "$HERE/stack.sh" up || exit 1
"$@"
rc=$?

# Run summary: say loudly when the Animora both-sides specs could not run (status written by stack.sh, removed by `down`).
node -e '
  const f = ".stack/animora-status.json";
  const fs = require("node:fs");
  if (!fs.existsSync(f)) process.exit(0);
  const s = JSON.parse(fs.readFileSync(f, "utf8"));
  if (s.available) process.exit(0);
  console.log("");
  console.log("⚠ The 8 Animora both-sides specs (TC-INTG-130..136, TC-TOWN-063) were SKIPPED, not run: " + s.reason);
  console.log("⚠ Set ANIMORA_REPO_DIR=/path/to/animora (shell or env/.env.local) and ANIMORA_REF=" + s.ref + " (or the branch with the emitter); REQUIRE_ANIMORA=1 makes the run fail instead.");
  console.log("");
' 2>/dev/null || true
exit $rc
