---
name: release
description: Cut a release of 3d-earth-sunflight — commit pending work, bump an annotated signed v* tag, push, publish a GitHub release with the single-file build attached, and watch the Pages deploy.
argument-hint: "[patch|minor|major|vX.Y.Z] [short title]"
disable-model-invocation: true
---

# Release 3d-earth-sunflight

Typing `/release` is the user's go-ahead to commit, tag, push and publish. Do the
whole flow without asking again, unless a check below says to stop.

Arguments (both optional): a bump level (`patch` / `minor` / `major`) or an exact
`vX.Y.Z`, then a short release title. With no level, pick it yourself: `patch` for
fixes only, `minor` if anything user-visible was added. Say which you picked.

## Sandbox

These need to run **outside the sandbox** (`dangerouslyDisableSandbox: true`). The
sandbox blocks them, so don't try them inside it first:

- `git commit` / `git tag -a`: SSH signing through the 1Password agent socket
  ("1Password: Could not connect to socket").
- `git push`, and every `gh` command (TLS "x509: OSStatus -26276" in the sandbox).

If signing fails outside the sandbox too (1Password locked), **stop and tell the
user**. Never use `--no-gpg-sign`, `-c commit.gpgsign=false`, or change the
signing config.

## Steps

1. **Preflight** (stop and report if any of these fail)
   - `git config user.email` is `bruyeron@gmail.com` → GitHub account `brew-your-own`.
   - `git remote get-url origin` is `github.com:brew-your-own/3d-earth-sunflight`.
   - The current branch is `master`.
   - `git fetch origin && git status -sb`: not behind `origin/master`.
   - Read `git tag --sort=-v:refname | head -3` and `git log --oneline <last tag>..HEAD`
     plus any uncommitted diff. That's what the release contains. If there's
     nothing since the last tag, stop.

2. **Check**: `npm test` (it also gates the Pages deploy) and `npm run typecheck`.
   Stop on failure.

3. **Commit** any uncommitted changes, if there are any. Write a normal descriptive
   message (subject line in the repo's lowercase `area: what changed` style, then a
   body that explains why). End it with the attribution line from the session's
   system reminder, if there is one. Run outside the sandbox. Then
   `git log -1 --show-signature` must show `Good "git" signature`. Don't stage stray
   files: review `git status --short` and add paths explicitly.

4. **Tag**: `git tag -a vX.Y.Z -m "vX.Y.Z: <one-line summary>"` (outside the
   sandbox), then `git tag -v vX.Y.Z` must show a good signature. Earlier messages
   for reference: `git tag -n1 | tail -3`.

5. **Build the release asset** *after* tagging, so `__GIT_DESCRIBE__` bakes in the
   clean tag:
   ```bash
   npm run package
   grep -q 'vX.Y.Z' dist/index.html || echo "version missing from build"   # must be present, not -dirty
   cp dist/index.html "$TMPDIR/3d-earth-sunflight-vX.Y.Z.html"
   ```

6. **Push** (outside the sandbox): `git push origin master vX.Y.Z`. The `v*` tag
   push starts the GitHub Pages deploy (`.github/workflows/deploy.yml`).

7. **Publish the release** (outside the sandbox):
   ```bash
   GH_TOKEN=$(gh auth token --user brew-your-own) gh release create vX.Y.Z \
     "$TMPDIR/3d-earth-sunflight-vX.Y.Z.html" --verify-tag \
     --title "vX.Y.Z — <Short title>" --notes-file - <<'EOF'
   ...notes...
   EOF
   ```
   Release notes style (see `gh release view <previous tag>`): one opening sentence,
   then `## Added` / `## Fixed` / `## Other` sections as needed. Each bullet starts
   with a **bold user-facing summary**, then explains what the user saw and what
   changed, in plain words for someone using the app, not code internals. Always
   end with:
   ```
   ## Download

   `3d-earth-sunflight-vX.Y.Z.html` is the whole app in one file (~5 MB). Double-click it to run, no server needed.
   ```

8. **Watch the deploy** (outside the sandbox):
   `GH_TOKEN=$(gh auth token --user brew-your-own) gh run list --limit 1` to get the
   run id for the tag, then `gh run watch <id> --exit-status` with the same
   `GH_TOKEN` (timeout ~5 min). If it fails, show the failing step's log
   (`gh run view <id> --log-failed`).

9. **Report**: the commit (short sha, signature verified), the tag, the release
   URL, the attached asset, and the deploy result. Mention any step that ran
   outside the sandbox.

Never run `gh auth switch/login/logout` or edit global git config.
