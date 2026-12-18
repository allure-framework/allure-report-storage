# Cloudflare

Use Allure Report Storage as a Cloudflare Worker.

[<img src="https://allurereport.org/public/img/allure-report.svg" height="85px" alt="Allure Report logo" align="right" />](https://allurereport.org "Allure Report")

- Learn more about Allure Report at https://allurereport.org
- 📚 [Documentation](https://allurereport.org/docs/) – discover official documentation for Allure Report
- ❓ [Questions and Support](https://github.com/orgs/allure-framework/discussions/categories/questions-support) – get help from the team and community
- 📢 [Official annoucements](https://github.com/orgs/allure-framework/discussions/categories/announcements) – be in touch with the latest updates
- 💬 [General Discussion](https://github.com/orgs/allure-framework/discussions/categories/general-discussion)  – engage in casual conversations, share insights and ideas with the community

## Requirements

- The Node.js version in [`.nvmrc`](../.nvmrc) and [Corepack](https://github.com/nodejs/corepack#how-to-install) for running Wrangler locally
- Cloudflare account with a D1 database and an R2 bucket
- `wrangler.toml` updated with your D1 `database_id`
- The R2 bucket name must match `bucket_name` in `wrangler.toml` (`allure-report-storage`) or be updated there
- Worker vars or secrets: `ACCESS_TOKEN` and `SECRET`

The Worker uses D1 + R2 by default. [S3-compatible storage](#s3-compatible_storage) is an alternative backend for report files/assets.

## Deploy or start

1. Create the Cloudflare resources:

   ```bash
   corepack enable
   yarn dlx wrangler d1 create allure-report-storage
   yarn dlx wrangler r2 bucket create allure-report-storage
   ```

2. Update `database_id` in `wrangler.toml`.
3. Apply the D1 migrations:

   ```bash
   corepack enable
   yarn dlx wrangler d1 migrations apply allure-report-storage --remote
   ```

4. Set `ACCESS_TOKEN` and `SECRET` as vars or Worker secrets. If the public Worker URL differs from the request origin, such as behind TLS termination, optionally add `PUBLIC_URL` under `wrangler.toml`'s `[vars]`:

   ```toml
   [vars]
   PUBLIC_URL = "https://reports.example.com"
   ```

   It overrides only the origin embedded in newly generated tokens; see [Public URL](../README.md#public-url) for validation rules and regenerating existing tokens.
5. Keep or adjust the scheduled cron in `wrangler.toml`; it runs report retention cleanup for Workers.
6. Deploy the Worker:

   ```bash
   corepack enable
   yarn dlx wrangler deploy
   ```

7. Apply migrations and start locally if needed:

   ```bash
   corepack enable
   yarn dlx wrangler d1 migrations apply allure-report-storage --local
   yarn dlx wrangler dev
   ```

## Cloudflare security rules

Do not apply browser-oriented Managed Challenge, JavaScript Challenge, Browser Integrity Check, Security Level, or bot
challenges to `/api/*`. Allure publishes reports from non-browser CI clients, which cannot solve those challenges.
Keep bearer-token authentication enabled, and use non-challenge rate limits that return `429` with `Retry-After` when
additional throttling is required.

Regular Bot Fight Mode cannot be bypassed by a WAF skip rule. If it challenges API traffic, disable it for the zone,
move the API to a separate hostname with API-appropriate security, or use a bot-management mode that supports
per-route exceptions.

## S3-Compatible Storage

Use `STORAGE_BACKEND=s3` instead of filesystem storage.

Required vars: `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`.

If `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` are not set, the AWS SDK default credential provider chain is used.

Optional vars: `S3_PREFIX`, `S3_REPORTS_PREFIX`, `S3_ASSETS_PREFIX`, `S3_SESSION_TOKEN`.

Cloudflare R2 example:

```bash
STORAGE_BACKEND=s3
S3_BUCKET=allure-report-storage
S3_REGION=auto
S3_ENDPOINT=https://<cloudflare-account-id>.r2.cloudflarestorage.com
S3_ACCESS_KEY_ID=<access-key>
S3_SECRET_ACCESS_KEY=<secret-key>
S3_FORCE_PATH_STYLE=false
```

Bucket-specific R2 endpoints are normalized internally.

## Report retention

Automated retention can delete old reports to reduce R2 storage costs. It is disabled by default and enabled only when at least one retention age or count Worker var is set:

```bash
REPORT_RETENTION_MAX_REPORTS_PER_BRANCH=20
REPORT_RETENTION_MAX_REPORT_AGE_DAYS=30
REPORT_RETENTION_STALE_BRANCH_DAYS=30
REPORT_RETENTION_PROTECTED_BRANCHES=main,master,dev
```

- `REPORT_RETENTION_MAX_REPORTS_PER_BRANCH`: keep newest completed reports per branch up to this positive integer limit, delete older ones.
- `REPORT_RETENTION_MAX_REPORT_AGE_DAYS`: delete reports older than this positive number of days. The newest completed report per branch is always preserved.
- `REPORT_RETENTION_STALE_BRANCH_DAYS`: during scheduled sweeps, delete all completed reports and stored report data for a branch when its newest completed report is older than this positive number of days.
- `REPORT_RETENTION_PROTECTED_BRANCHES`: optional comma-separated branch names that stale-branch retention must preserve, such as `main,master,dev`.

The default or project-specific main branch is always protected from stale-branch retention. All strategies can be enabled together. The Worker runs count/age retention after report completion and all retention strategies through the scheduled cron in `wrangler.toml`. Retention does not change public history download limits or manual delete behavior.

## Validate via GET /api/ping

```bash
curl https://<your-worker-domain>/api/ping
```
