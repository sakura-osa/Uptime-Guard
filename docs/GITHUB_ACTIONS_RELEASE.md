# GitHub Actions: Release & GHCR publish

This adds `.github/workflows/release.yml` so a version tag (or a manual run) builds both Docker images, pushes them to **GHCR**, and creates a **GitHub Release**.

## What it produces

| Artifact | Reference |
|----------|-----------|
| Backend image (also runs `dm-worker`) | `ghcr.io/<owner>/uptime-guard-app:<version>` |
| Web image | `ghcr.io/<owner>/uptime-guard-web:<version>` |
| Optional `:latest` tags | same names, tag `latest` |
| GitHub Release | tag `v<version>`, notes + `uptime-guard-bundle.zip` when `bundle/` exists |

`<owner>` is the repository owner, lowercased (e.g. `sakura-osa`).

## One-time setup

1. Merge the workflow file into the default branch.
2. **Actions permissions:** Repo → Settings → Actions → General → Workflow permissions → **Read and write permissions** (or rely on the workflow’s `packages: write` / `contents: write` with the default `GITHUB_TOKEN`).
3. After the **first** successful publish, if images are private:
   - github.com → your profile or org → **Packages**
   - Open `uptime-guard-app` and `uptime-guard-web`
   - Package settings → **Change visibility** → Public (for a public product)

No `REGISTRY_TOKEN` secret is required for GHCR when using `GITHUB_TOKEN` from Actions.

## How to cut a release

### A. Automated tag-push flow (alternative)

This CI-driven path is separate from the local Make release flow. Do not combine it with `make publish-all` or manual registry publishing for the same version; a tag push triggers the workflow to publish GHCR images.

```bash
# 1) Update version metadata and commit it
echo 0.0.2 > VERSION
make sync-version   # optional but recommended: align deploy/build-vars.json
make release-prep   # refresh bundle/.env.example as well

git add VERSION deploy/build-vars.json bundle/.env.example  # if sync changed them
git commit -m "chore: release 0.0.2"
git push origin HEAD

# 2) Tag and push (with or without leading v — both work; triggers CI publishing)
git tag v0.0.2
git push origin v0.0.2
```

The workflow runs on the tag, builds, pushes, and creates the GitHub Release.

### B. Manual run

GitHub → **Actions** → **Release** → **Run workflow**

| Input | Meaning |
|-------|---------|
| `version` | e.g. `0.1.0` (empty = use `VERSION` file on that ref) |
| `push_images` | push to GHCR |
| `publish_latest` | also tag `:latest` |
| `create_github_release` | create/update the GitHub Release |
| `prerelease` | mark the release as pre-release |

## Relationship to local commands

| Goal | CI | Local |
|------|----|-------|
| Publish to GHCR | tag / workflow_dispatch | `make publish-all` (both registries) or `make release-ghcr-full` + `make release-tag` |
| Version source | tag / input / `VERSION` | root `VERSION` + `scripts/sync-version.sh` |
| Image verification | `docker run` import + `pg_dump` | same checks inside `scripts/release-images.sh` |

CI uses `docker/build-push-action` (Buildx + GHA cache) instead of invoking `make release-ghcr` so the job stays hermetic and cacheable. Stamped build-args match the Dockerfiles (`APP_VERSION`, `BUILD_*`).

## CI workflow (existing)

`.github/workflows/ci.yml` still runs on push/PR to `main`/`master` (web lint/tests, backend tests, config/deploy script checks). It does **not** publish images. Keep it as the merge gate; use **Release** only for publishable versions.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `denied` pushing to `ghcr.io` | Enable workflow write permissions; ensure `packages: write` on the job |
| Package not visible anonymously | Set package visibility to Public |
| Wrong namespace | Images always use `github.repository_owner` (not `deploy/build-vars.json`) in CI |
| Tag `v0.1.0` but want image tag `0.1.0` | Workflow strips a leading `v` for image tags and `APP_VERSION` |
| Release already exists | Re-running may update assets via `softprops/action-gh-release`; avoid reusing tags for different commits |

## Files in this patch

```text
.github/workflows/release.yml
docs/GITHUB_ACTIONS_RELEASE.md
README-APPLY.txt
```
