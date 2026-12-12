## What changed

<!-- Describe the change and why it is needed. -->

## How I tested it

<!-- List the checks you ran and anything the reviewer should try. -->

## Checklist

- [ ] Python tests, JavaScript tests, and `pip-audit` are green. For a feature PR into `develop`, check the run from the branch push.
- [ ] I hard-refreshed the app running locally or in staging with this change and tried the affected flows. On Chrome for Mac, press **Cmd+Shift+R**.
- [ ] I reviewed the diff for secrets, including `.env` files, database URLs with passwords, API keys, and private share links.

### Before merging a release into `main`

<!-- Complete these items on the release PR only. Mark each as N/A if it does not apply. -->

- [ ] If needed, I tested the migrations locally and applied them to production Neon with the migration owner **before merging**. The deployed version can still run while the migration is in place.
- [ ] If the release adds tables, I granted `vaultdrop_runtime` the permissions it needs on those tables **before merging**.
