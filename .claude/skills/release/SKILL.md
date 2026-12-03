---
name: release
description: Cut and publish a new Tablas version to the VS Code Marketplace (version bump, dated CHANGELOG, DuckDB engine check, full tests, green CI, vX.Y.Z tag that starts the Publish workflow). Use when the user asks to release, publish, ship or tag a new version.
disable-model-invocation: true
argument-hint: "[X.Y.Z]"
---

# Release Tablas

`scripts/release.sh` does the mechanical work in three steps; this skill adds the judgment around
them. `PUBLISHING.md` is the reference for the workflows and Trusted Publishing; read its
"Publish" section if anything below fails in a way not covered here.

A published version can never be replaced. **Pushing the `vX.Y.Z` tag publishes.** Everything
before that step can be undone; that step cannot.

## 1. Decide what is being released

1. `git fetch origin main --tags`, then check `git status` is clean and on `main` == `origin/main`.
2. Read `## [Unreleased]` in `CHANGELOG.md` and compare it with
   `git log --oneline $(git describe --tags --abbrev=0)..HEAD`. Every user-visible change in the
   log should have a line; nothing that never shipped should be described as a fix of a released
   bug (check with `git cat-file -e vPREV:<path>` when unsure). If the section needs edits, make
   them as a normal commit first (no Co-Authored-By line) and push it.
3. Pick the version (`$ARGUMENTS` if given). Semver from the section: anything under `Added` or a
   visible behaviour change under `Changed` -> minor; only `Fixed`/`Security` -> patch. Say which
   and why in one line; ask only if the user gave a version that contradicts this.
4. Check CI on `HEAD` is green: `gh run list --commit $(git rev-parse HEAD) --workflow package.yml`.
   Fix a red `main` before releasing it.

## 2. Prepare

```bash
bash scripts/release.sh prepare X.Y.Z
```

If it stops on the DuckDB engine (npm's `latest` moved past the exact pin):
- A patch/revision of the same major (`2.0.0` -> `2.0.1`): rerun with `--bump-duckdb`; this is
  what the release checklist asks for, and `npm test` in the next step is what catches an engine
  change. It adds the CHANGELOG line itself.
- A new major (`2.x` -> `3.x`): do not bump inside a release. Rerun with `--keep-duckdb` and tell
  the user the upgrade deserves its own change (fixtures, storage versions; see "Engine version"
  in `CLAUDE.md`).

After a bump the script lists doc lines naming the old pin. Update the ones that describe the
*current* pin (in `CLAUDE.md` "Engine version" and `PUBLISHING.md`'s checklist); leave historical
examples alone. Then read `git diff` once: version in both `package.json` and
`package-lock.json`, a `## [X.Y.Z] - <today>` heading under an empty `## [Unreleased]`.

## 3. Commit and push

```bash
bash scripts/release.sh commit X.Y.Z
```

Runs the full `npm test` (unit + integration in VS Code) from a clean `out/`, commits only the
release files as `Release X.Y.Z` and pushes `main` (the hooks test again). Several minutes; run it
in the background. On a test failure: stop, report, do not work around it.

## 4. Wait for CI, then ask

The push starts the Package workflow (8 targets, about 10 minutes). Wait for it in the background:
`gh run watch <id> --exit-status`. If a target fails, stop and investigate; never tag a red commit.

When it is green, **ask the user before tagging**, even if they asked for the release at the
start: name the version, the commit, and that the tag publishes to the Marketplace for all 8
targets and cannot be undone. Only on a clear yes:

```bash
bash scripts/release.sh tag X.Y.Z --yes
```

(`--yes` skips the script's own type-the-version prompt, which cannot be answered from a
non-interactive shell; the user's yes above replaces it. The user can also run it themselves
without `--yes` via `! bash scripts/release.sh tag X.Y.Z`.)

## 5. Follow the Publish run

The script prints the Publish run. Watch it (`gh run watch <id> --exit-status`, background). Then:
- `gh release view vX.Y.Z` shows the Release with 8 `.vsix` files.
- Report the run and the Release URL. The Marketplace validates each target and emails the
  publisher; the listing can lag by some minutes.

If it fails:
- **`verify` job** (version/changelog/branch mismatch): nothing was published. Fix the commit,
  delete the tag (`git push origin :refs/tags/vX.Y.Z && git tag -d vX.Y.Z`), and tag the fixed commit.
- **Publish step rejected by Trusted Publishing** for the tag ref: nothing was published. Use the
  manual fallback in PUBLISHING.md (Publish workflow on `main`, `publish` ticked,
  `confirm_version` = X.Y.Z), create the Release by hand, and record the finding in PUBLISHING.md.
- **Part way through publishing**: re-run the failed jobs (`gh run rerun <id> --failed`);
  `--skip-duplicate` skips targets already published. Never move a tag once anything is published.

## Rules

- Never `--no-verify`, never force-push, never move or delete a tag that published something.
- Commits made during a release carry no Co-Authored-By or other Claude attribution.
- Do not edit `.github/workflows/publish.yml` as part of a release: the Marketplace policy names it.
