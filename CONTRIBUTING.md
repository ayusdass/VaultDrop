# Contributing to VaultDrop

- `main` is the live branch. Render deploys it after the GitHub checks pass.
- `develop` is where changes come together for testing before a release.

## Work on a change

1. In GitHub Desktop, select `develop` and pull the latest changes.
2. Choose **Branch → New Branch** and start from `develop`. Use a short name in lowercase with hyphens. Examples include `feature/upload-progress`, `fix/mobile-layout`, and `docs/local-setup`.
3. Make a focused change and [run the local checks](README.md#run-the-checks). Write a short commit message that describes the action, such as `Fix the upload layout on small screens`.
4. Push your feature branch. Open a pull request on GitHub with **base** set to `develop` and **compare** set to your feature branch. Review the diff and wait for the checks on the branch push to pass before merging.

## Release to production

1. Open a pull request with **base** set to `main` and **compare** set to `develop`.
2. Complete the checklist below. Apply any required Neon migrations and runtime grants **before merging**. If the release has no database changes, mark those two items as not applicable.
3. Choose **Create a merge commit** on the release pull request. This keeps the shared history between `develop` and `main`. Keep `develop` for the next release.
4. Check that GitHub Actions passes on the merge commit and Render finishes the deploy. Open the live app and check the release with a non-sensitive sample file.

### Pre-release checklist

- [ ] Python tests, JavaScript tests, and `pip-audit` are green on the release pull request.
- [ ] I hard-refreshed the app running locally or in staging with this release's code and tried the affected flows. On Chrome for Mac, press **Cmd+Shift+R**.
- [ ] If needed, I tested the migrations locally and applied them to production Neon with the migration owner **before merging**. The deployed version can still run while the migration is in place.
- [ ] If the release adds tables, I granted `vaultdrop_runtime` the permissions it needs on those tables **before merging**.
- [ ] I reviewed the diff for secrets, including `.env` files, database URLs with passwords, API keys, and private share links.

See the [local setup](README.md#local-setup-on-macos) and [production database setup](README.md#1-prepare-postgresql) for commands.
