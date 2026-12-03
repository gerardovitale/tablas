#!/usr/bin/env bash
# install-local.sh — build, package, and install Tablas into VS Code
# Usage: bash scripts/install-local.sh [--skip-tests] [--keep-vsix] [--publish-help]

set -euo pipefail

# ── Flags ────────────────────────────────────────────────────────────────────
SKIP_TESTS=false
KEEP_VSIX=false
PUBLISH_HELP=false

for arg in "$@"; do
  case "$arg" in
    --skip-tests)   SKIP_TESTS=true ;;
    --keep-vsix)    KEEP_VSIX=true ;;
    --publish-help) PUBLISH_HELP=true ;;
    *) echo "Unknown flag: $arg" >&2; exit 1 ;;
  esac
done

# ── Publishing guide ─────────────────────────────────────────────────────────
if $PUBLISH_HELP; then
  cat <<'EOF'

╔══════════════════════════════════════════════════════════════════╗
║           Tablas — VS Code Marketplace Publishing Guide          ║
╚══════════════════════════════════════════════════════════════════╝

Publishing is done by GitHub Actions, not from this machine (see PUBLISHING.md):

  - Publisher account: https://marketplace.visualstudio.com/manage, publisher id
    must match package.json -> "publisher": "gerardovitale".
  - Trusted Publishing policy on that publisher (Trusted Publishing tab): GitHub
    Actions, repository gerardovitale/tablas, workflow publish.yml. No Personal
    Access Token is needed (global Azure DevOps PATs are retired on 2026-12-01).

To publish a new version (scripts/release.sh does a-e with checks: prepare, commit, tag):
  a. Bump version in package.json (e.g. 0.1.0 -> 0.2.0) and package-lock.json
  b. Move [Unreleased] in CHANGELOG.md into a dated "## [0.2.0] - YYYY-MM-DD"
  c. Push main and wait for the "Package" workflow to be green
  d. bash scripts/check-release.sh 0.2.0 --on-main HEAD
  e. git tag -a v0.2.0 -m "Tablas 0.2.0" && git push origin v0.2.0
     The tag starts the "Publish" workflow: it builds all 8 targets, publishes
     them and creates the GitHub Release. (Actions -> "Publish" -> Run workflow
     with "publish" unticked is still there to rehearse.)

Marketplace assets to prepare before first publish:
  - README.md        (shown on the extension's Marketplace page)
  - CHANGELOG.md     (required by vsce)
  - icon.png         (128×128 PNG recommended)
  These should live at the project root.

EOF
  exit 0
fi

# ── Helpers ──────────────────────────────────────────────────────────────────
log()  { echo "▶ $*"; }
ok()   { echo "✓ $*"; }
fail() { echo "✗ $*" >&2; exit 1; }

# ── Prerequisites ─────────────────────────────────────────────────────────────
log "Checking prerequisites..."

for cmd in node npm code; do
  command -v "$cmd" &>/dev/null || fail "'$cmd' not found on PATH"
done

if ! command -v vsce &>/dev/null; then
  log "vsce not found — installing globally..."
  npm install -g @vscode/vsce || fail "Failed to install vsce"
fi

ok "Prerequisites satisfied"

# ── Resolve project root (script may be called from anywhere) ─────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

# ── Tests ─────────────────────────────────────────────────────────────────────
if $SKIP_TESTS; then
  log "Skipping tests (--skip-tests)"
else
  log "Running tests..."
  npm test || fail "Tests failed — fix errors before installing"
  ok "Tests passed"
fi

# ── Production build ──────────────────────────────────────────────────────────
log "Building production bundle..."
npm run compile:production || fail "Production build failed"
ok "Build complete"

# ── Package ───────────────────────────────────────────────────────────────────
log "Packaging extension..."
vsce package || fail "vsce package failed"

# Locate the generated .vsix (newest match in project root)
VSIX="$(ls -t tablas-*.vsix 2>/dev/null | head -1)"
[[ -n "$VSIX" ]] || fail "No .vsix file found after packaging"
ok "Packaged → $VSIX"

# ── Install ───────────────────────────────────────────────────────────────────
log "Installing $VSIX into VS Code..."
code --install-extension "$VSIX" || fail "code --install-extension failed"
ok "Extension installed"

# ── Cleanup ───────────────────────────────────────────────────────────────────
if $KEEP_VSIX; then
  ok "Keeping $VSIX (--keep-vsix)"
else
  rm -f "$VSIX"
  ok "Cleaned up $VSIX"
fi

# ── Done ──────────────────────────────────────────────────────────────────────
echo ""
echo "Done! Reload VS Code (Developer: Reload Window) and open a .csv file to verify."
