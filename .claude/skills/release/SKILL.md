---
name: release
description: Cut and publish a new Tablas version to the VS Code Marketplace (version bump, dated CHANGELOG, DuckDB engine check, one confirmation, then one action that tests, commits, tags and pushes, which starts the Publish workflow). Use when the user asks to release, publish, ship or tag a new version.
disable-model-invocation: true
argument-hint: "[X.Y.Z]"
---

# Release Tablas

`scripts/release.sh all X.Y.Z` does the whole release in one action; this skill adds the judgment
around it and asks for the one confirmation. `PUBLISHING.md` is the reference for the workflows and
Trusted Publishing; read its "Publish" section if anything below fails in a way not covered here.

A published version can never be replaced. **Pushing the `vX.Y.Z` tag publishes**, and `all` pushes
it together with the release commit, so the only point to stop is *before* running it.

## 1. Decide what is being released

1. `git fetch origin main --tags`, then check `git status` is clean and on `main` == `origin/main`.
2. Read `## [Unreleased]` in `CHANGELOG.md` and compare it with
   `git log --oneline $(git describe --tags --abbrev=0)..HEAD`. Every user-visible change in the
   log should have a line; nothing that never shipped should be described as a fix of a released
   bug (check with `git cat-file -e vPREV:<path>` when unsure). If the section needs edits, make
   them as a normal commit first (no Co-Authored-By line) and push it.
3. Pick the version (the argument if given). Semver from the section: anything under `Added` or a
   visible behaviour change under `Changed` -> minor; only `Fixed`/`Security` -> patch. Say which
   and why in one line; ask only if the user gave a version that contradicts this.
4. Check CI on `HEAD` is green: `gh run list --commit $(git rev-parse HEAD) --workflow package.yml`.
   Fix a red `main` before releasing it. (The release itself does not wait for CI: Publish runs
   its own checks and builds before it publishes anything.)
5. `npm view @duckdb/node-api dist-tags.latest` against the pin in `package.json`. Same version:
   nothing to decide. Newer, same major (`2.0.0` -> `2.0.1`): use `--bump-duckdb` (see below). A new
   major (`2.x` -> `3.x`): do not bump inside a release; use `--keep-duckdb` and tell the user the
   upgrade deserves its own change (fixtures, storage versions; see "Engine version" in `CLAUDE.md`).

## 2. Ask once

Unless the user's message already is the explicit go-ahead for this version, ask now, in a
paragraph of its own: the version, why that bump, the commit that will be released, the DuckDB
engine choice (name the old and new pin when it is a bump), and that it **publishes to the
Marketplace for all 8 targets immediately and cannot be undone**. Only on a clear yes continue.
This is the only confirmation; everything after it runs without stopping unless something fails.

## 3. Run it

```bash
bash scripts/release.sh all X.Y.Z --yes --keep-duckdb   # or no duckdb flag when the pin is current
```

(`--yes` replaces the script's type-the-version prompt, which cannot be answered from a
non-interactive shell; the user's yes above is the confirmation. The user can run it themselves
without `--yes`: `! bash scripts/release.sh all X.Y.Z`.) It runs the full `npm test` and pushes
the release commit and tag together, so it takes several minutes: run it in the background. On a
test failure nothing was committed, tagged or pushed; stop, report, do not work around it.

With `--bump-duckdb` the script stops after preparing. Update the docs lines it lists that describe
the *current* pin (`CLAUDE.md` "Engine version", `PUBLISHING.md`'s checklist; leave historical
examples alone), read `git diff` once, then `bash scripts/release.sh ship X.Y.Z --yes`.

## 4. Follow the Publish run

The script prints the Publish run. Watch it (`gh run watch <id> --exit-status`, background). Then:
- `gh release view vX.Y.Z` shows the Release with 8 `.vsix` files.
- Report the run and the Release URL. The Marketplace validates each target and emails the
  publisher; the listing can lag by some minutes.

If it fails:
- **`verify` job or a build** (version/changelog/branch mismatch, a red target): nothing was
  published. Fix the commit, delete the tag (`git push origin :refs/tags/vX.Y.Z && git tag -d vX.Y.Z`),
  and tag the fixed commit.
- **Publish step rejected by Trusted Publishing** for the tag ref: nothing was published. Use the
  manual fallback in PUBLISHING.md (Publish workflow on `main`, `publish` ticked,
  `confirm_version` = X.Y.Z), create the Release by hand, and record the finding in PUBLISHING.md.
- **Part way through publishing**: re-run the failed jobs (`gh run rerun <id> --failed`);
  `--skip-duplicate` skips targets already published. Never move a tag once anything is published.

## Rules

- Never `--no-verify`, never force-push, never move or delete a tag that published something.
- Commits made during a release carry no Co-Authored-By or other Claude attribution.
- Do not edit `.github/workflows/publish.yml` as part of a release: the Marketplace policy names it.
