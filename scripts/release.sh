#!/usr/bin/env bash
# Cuts a Tablas release in three steps, each of which stops if anything is off. See PUBLISHING.md.
#
#   bash scripts/release.sh prepare <X.Y.Z> [--bump-duckdb | --keep-duckdb]
#       On a clean main that matches origin/main: checks the DuckDB engine pin against npm's
#       `latest` (a newer engine must be decided: --bump-duckdb installs it and adds a CHANGELOG
#       line, --keep-duckdb keeps the pin), sets the version in package.json/package-lock.json,
#       turns [Unreleased] into a dated "## [X.Y.Z] - <today>" section and runs check-release.sh.
#       Leaves the changes uncommitted for review; lists doc lines that still name an old pin.
#
#   bash scripts/release.sh commit <X.Y.Z>
#       Runs check-release.sh and the full `npm test` (from a clean out/), commits exactly the
#       release files as "Release X.Y.Z" and pushes main (the pre-push hook tests again).
#
#   bash scripts/release.sh tag <X.Y.Z> [--yes]
#       Requires HEAD to be the pushed release commit and its Package workflow run to be green
#       (waits for it if it is still running), runs check-release.sh --on-main HEAD, asks you to
#       type the version (skipped with --yes), then pushes the annotated tag vX.Y.Z. THE TAG PUSH
#       PUBLISHES TO THE MARKETPLACE and a published version cannot be replaced. Prints the
#       Publish run to follow.
#
# Needs git, node, npm and an authenticated gh. macOS bash 3.2 compatible.

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

fail() { echo "release: $*" >&2; exit 1; }
say() { echo "release: $*"; }

usage() {
  sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 2
}

[ $# -ge 2 ] || usage
step="$1"
version="$2"
shift 2
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || fail "version '$version' is not X.Y.Z (no leading v)"
tag="v$version"

# Files a release commit may touch: the version, the changelog, and (with an engine bump) the
# docs that name the pin.
release_files=(package.json package-lock.json CHANGELOG.md CLAUDE.md PUBLISHING.md)

require_main_synced() {
  [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || fail "not on main"
  git fetch --quiet origin main --tags
  [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] \
    || fail "HEAD is not origin/main (pull or push first)"
}

require_new_version() {
  local current
  current="$(node -p "require('./package.json').version")"
  node -e '
    const [a, b] = process.argv.slice(1).map((v) => v.split(".").map(Number));
    const newer = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    process.exit(newer > 0 ? 0 : 1);
  ' -- "$version" "$current" || fail "$version is not newer than package.json's $current"
  ! git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null || fail "tag $tag already exists"
}

# Prints the [Unreleased] section's body (nothing if it is empty).
unreleased_body() {
  node -e '
    const text = require("fs").readFileSync("CHANGELOG.md", "utf8");
    const m = text.match(/^## \[Unreleased\][^\n]*\n([\s\S]*?)(?=^## \[)/m);
    if (!m) { console.error("CHANGELOG.md has no [Unreleased] section followed by a release"); process.exit(1); }
    process.stdout.write(m[1].trim());
  '
}

duckdb_pin() { node -p "require('./package.json').dependencies['@duckdb/node-api']"; }

prepare() {
  local duckdb_choice=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --bump-duckdb) duckdb_choice=bump ;;
      --keep-duckdb) duckdb_choice=keep ;;
      *) fail "prepare: unknown option '$1'" ;;
    esac
    shift
  done

  require_main_synced
  [ -z "$(git status --porcelain --untracked-files=no)" ] || fail "working tree is not clean"
  require_new_version
  [ -n "$(unreleased_body)" ] || fail "[Unreleased] in CHANGELOG.md is empty: nothing to release"

  # The engine decides which DuckDB files Tablas opens, so a newer one is a decision, not a default.
  local pin latest
  pin="$(duckdb_pin)"
  latest="$(npm view @duckdb/node-api dist-tags.latest)"
  if [ "$pin" != "$latest" ]; then
    case "$duckdb_choice" in
      bump)
        say "bumping @duckdb/node-api $pin -> $latest"
        npm install --save-exact --no-audit --no-fund "@duckdb/node-api@$latest" >/dev/null
        local engine_old engine_new
        engine_old="${pin%%-r.*}"
        engine_new="${latest%%-r.*}"
        node -e '
          const fs = require("fs");
          const [line] = process.argv.slice(1);
          let text = fs.readFileSync("CHANGELOG.md", "utf8");
          const head = text.match(/^## \[Unreleased\][^\n]*\n/m);
          const rest = text.slice(head.index + head[0].length);
          // Last bullet of the first "### Changed" block in [Unreleased], or a new block.
          const end = rest.search(/^## \[/m);
          let body = rest.slice(0, end);
          const changed = body.match(/^### Changed\n((?:- [^\n]*\n)*)/m);
          if (changed) {
            const at = changed.index + changed[0].length;
            body = body.slice(0, at) + line + "\n" + body.slice(at);
          } else {
            body = "\n### Changed\n" + line + "\n" + body;
          }
          text = text.slice(0, head.index + head[0].length) + body + rest.slice(end);
          fs.writeFileSync("CHANGELOG.md", text);
        ' -- "- The bundled DuckDB engine is now $engine_new (was $engine_old)."
        ;;
      keep) say "keeping @duckdb/node-api $pin (npm latest is $latest)" ;;
      *) fail "npm's @duckdb/node-api latest is $latest, the pin is $pin: rerun with --bump-duckdb or --keep-duckdb" ;;
    esac
  else
    say "@duckdb/node-api $pin is npm's latest"
  fi

  npm version "$version" --no-git-tag-version >/dev/null
  node -e '
    const fs = require("fs");
    const [version, date] = process.argv.slice(1);
    const text = fs.readFileSync("CHANGELOG.md", "utf8");
    const out = text.replace(/^(## \[Unreleased\][^\n]*\n)\n*/m, `$1\n## [${version}] - ${date}\n\n`);
    if (out === text) { console.error("could not date the [Unreleased] section"); process.exit(1); }
    fs.writeFileSync("CHANGELOG.md", out);
  ' -- "$version" "$(date +%F)"

  bash scripts/check-release.sh "$version"

  local stale_pin
  stale_pin="$(duckdb_pin)"
  if [ "$stale_pin" != "$pin" ]; then
    echo
    say "docs that still name the old engine ($pin, DuckDB v${pin%%-r.*}); update the ones about the current pin:"
    git grep -nF -e "$pin" -e "DuckDB v${pin%%-r.*}" -- '*.md' ':!CHANGELOG.md' || true
  fi
  echo
  git status --short
  echo
  say "prepared $version. Review 'git diff', then: bash scripts/release.sh commit $version"
}

commit_release() {
  [ $# -eq 0 ] || fail "commit: unexpected argument '$1'"
  [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || fail "not on main"
  [ "$(node -p "require('./package.json').version")" = "$version" ] \
    || fail "package.json is not at $version (run prepare first)"
  bash scripts/check-release.sh "$version"

  # Only the release files may be in this commit.
  local other
  other="$(git status --porcelain --untracked-files=no | awk '{print $2}' | grep -vxF -f <(printf '%s\n' "${release_files[@]}") || true)"
  [ -z "$other" ] || fail "changes outside the release files: $other"

  say "running npm test (unit + integration) from a clean out/"
  rm -rf out
  npm test

  git add -- "${release_files[@]}"
  git diff --cached --quiet && fail "nothing staged"
  local message="Release $version"
  if [ "$(git diff --cached -- package.json | grep -c '@duckdb/node-api' || true)" -gt 0 ]; then
    message="$message

Bundles DuckDB $(duckdb_pin) (@duckdb/node-api), npm's latest."
  fi
  git commit --quiet -m "$message"
  git push origin main
  say "pushed $(git rev-parse --short HEAD). When its Package run is green: bash scripts/release.sh tag $version"
}

tag_release() {
  local yes=false
  while [ $# -gt 0 ]; do
    case "$1" in
      --yes) yes=true ;;
      *) fail "tag: unknown option '$1'" ;;
    esac
    shift
  done

  require_main_synced
  [ -z "$(git status --porcelain --untracked-files=no)" ] || fail "working tree is not clean"
  ! git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null || fail "tag $tag already exists"
  bash scripts/check-release.sh "$version" --on-main HEAD

  local sha run status conclusion
  sha="$(git rev-parse HEAD)"
  run="$(gh run list --workflow package.yml --commit "$sha" --event push --json databaseId --jq '.[0].databaseId // empty')"
  [ -n "$run" ] || fail "no Package run for $sha yet (pushed a moment ago? retry shortly)"
  status="$(gh run view "$run" --json status --jq .status)"
  if [ "$status" != "completed" ]; then
    say "waiting for Package run $run"
    gh run watch "$run" --interval 30 >/dev/null || true
  fi
  conclusion="$(gh run view "$run" --json conclusion --jq .conclusion)"
  [ "$conclusion" = "success" ] || fail "Package run $run is '$conclusion', not success: $(gh run view "$run" --json url --jq .url)"
  say "Package run $run is green on all targets"

  if ! $yes; then
    echo
    echo "Pushing $tag publishes Tablas $version to the VS Code Marketplace for all 8 targets."
    echo "A published version cannot be replaced."
    printf 'Type %s to continue: ' "$version"
    local answer
    read -r answer
    [ "$answer" = "$version" ] || fail "not confirmed, nothing tagged"
  fi

  git tag -a "$tag" -m "Tablas $version"
  if ! git push origin "$tag"; then
    git tag -d "$tag" >/dev/null
    fail "pushing $tag failed; the local tag was removed, nothing was published"
  fi

  local publish=""
  for _ in 1 2 3 4 5 6; do
    publish="$(gh run list --workflow publish.yml --event push --json databaseId,headBranch \
      --jq ".[] | select(.headBranch == \"$tag\") | .databaseId" | head -n 1)"
    [ -n "$publish" ] && break
    sleep 10
  done
  if [ -n "$publish" ]; then
    say "Publish run: $(gh run view "$publish" --json url --jq .url)"
    say "follow it with: gh run watch $publish"
  else
    say "tag pushed; the Publish run has not shown up yet: gh run list --workflow publish.yml"
  fi
}

case "$step" in
  prepare) prepare "$@" ;;
  commit) commit_release "$@" ;;
  tag) tag_release "$@" ;;
  *) usage ;;
esac
