# VaultDrop

VaultDrop is a zero-knowledge file-sharing app. The sender's browser checks files for metadata and encrypts each share. Recipients decrypt the files they choose on their own device. FastAPI manages access, PostgreSQL stores link and access records, and object storage holds ciphertext.

## Demo

**Version 4.0** has a new ribbed glass design on every page, a layout made for phones, a light and dark switch, and downloads that survive a dropped connection. See the [changelog](CHANGELOG.md) for details.

[Watch the version 4 walkthrough](docs/vaultdrop-v4-demo.mp4). It moves the clear lens over the glass, switches to dark mode, uploads a file, opens it as the recipient, gives the link more time and downloads, and shares a secret note on a phone.

![Moving the clear lens over the ribbed glass, then switching to dark mode](docs/images/vaultdrop-v4-design.gif)

<p>
  <img src="docs/images/vaultdrop-v4-link.png" alt="Finished share link with the decryption key highlighted in yellow" width="72%">
  <img src="docs/images/vaultdrop-v4-phone.png" alt="Upload form on a phone" width="21%">
</p>

<p>
  <img src="docs/images/vaultdrop-v4-dark.png" alt="Home page in dark mode" width="48%">
  <img src="docs/images/vaultdrop-v4-manage.png" alt="Manage page with new expiry and download limit" width="48%">
</p>

Version 3.0: [watch the walkthrough](docs/vaultdrop-v3-demo.mp4), or see [sharing a secret note](docs/images/vaultdrop-v3-notes.gif). Version 2.0: [watch the walkthrough](docs/vaultdrop-v2-demo.mp4), see the [scroll animations](docs/images/vaultdrop-v2-scroll.gif) or the [landing page](docs/images/vaultdrop-v2-preview.png). Version 1.0: [watch the 54-second walkthrough](docs/vaultdrop-demo.mp4).

## Features

- **Encrypted sharing.** Each share gets a random 256-bit AES-GCM key. The browser encrypts the contents, filename, MIME type, and any watermark label. Optional password protection wraps the file key with a key derived using PBKDF2-SHA256, a random salt, and 600,000 iterations.
- **Several files, one link.** Choose or drop up to 20 files. Review each metadata report, remove files, and track individual progress. Recipients see a thumbnail grid, download files separately, or use **Save all**. Images keep their cleaned file formats. No archive or extraction step is needed.
- **Metadata review.** Before upload, VaultDrop reports what it removed from JPEG, PNG, WebP, and PDF files. Other formats display a warning. Image data is preserved where possible. Images that need orientation or color conversion can become lossless PNGs.
- **Resumable transfers.** Uploads use 5 MB chunks and resume after a dropped connection while the sender keeps the tab open. The default total size limit is 500 MB. Recipients decrypt one chunk at a time. A production download also retries through a dropped connection for up to 100 seconds without spending another use. Compatible browsers save directly to disk. Other browsers hold the file in memory, and warn first above 32 MiB.
- **Sharing controls.** Links expire after one hour, one day, or seven days. A limit of 1–100 controls downloads, views, or multi-file sessions. The default is 1. A private manage link lets the sender revoke the share and view a country-level access log.
- **View-only sharing.** A single compatible image or PDF displays on a canvas with the recipient label and UTC date. The viewer caps source files at 32 MiB and shows a still frame for animated images.
- **Secret notes.** Switch to **Note** to share an encrypted message. Choose how many times it can be read (once by default). When the reads run out, the link stops working and the note is deleted.
- **My shares.** Optionally keep a list of your shares and their manage links in this browser, encrypted with a non-extractable key. Nothing extra is sent to the server.
- **Download alerts.** Optionally get an email (Brevo) when a share is downloaded or opened. See [Optional download notifications](#optional-download-notifications).
- **Policy pages.** `/privacy`, `/terms` and `/abuse` explain what the server keeps and how to report a share.
- **Abuse controls.** Production uploads require Turnstile. VaultDrop also applies IP-based request limits, daily upload quotas, and a storage cap. Recipients can report abuse.

## Architecture

```mermaid
flowchart LR
    S["Sender browser"] -->|"Check each file, encrypt metadata and upload encrypted parts"| A["FastAPI on Render"]
    S -.->|"Share URL with key after #"| R["Recipient browser"]
    S -->|"Solve CAPTCHA in a separate tab"| T["Cloudflare Turnstile"]
    A -->|"Validate the CAPTCHA token"| T
    A <-->|"Link metadata, quotas and audit records over TLS"| P[("PostgreSQL")]
    A -->|"Write and delete encrypted parts"| O[("Private Cloudflare R2")]
    R <-->|"Claim a download, view or session and get signed URLs"| A
    O -->|"Send ciphertext using short-lived URLs"| R
    R -->|"Decrypt locally"| V["Choose files, save to disk or show a watermarked canvas"]
```

Development defaults to a local object store. Production uses private R2 and PostgreSQL with certificate-verified TLS. The frontend uses plain HTML, CSS, and JavaScript, with self-hosted pdf-lib and PDF.js. The Turnstile script is the third-party exception and loads only in the separate verification tab.

## How zero-knowledge sharing works

1. The sender reviews the metadata report for each selected file. The browser generates a new key and encrypts each reviewed copy separately. Each chunk has a unique IV, and its index, total count, and final-chunk flag are authenticated.
2. The browser puts the key after `#` in the share URL. For password-protected shares, this fragment carries the wrapped key. The browser keeps the fragment out of HTTP requests, and the sender shares the password separately. [MDN on URI fragments](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Fragment)
3. The recipient's browser reads the fragment, unlocks the key if needed, fetches ciphertext, and authenticates and decrypts it locally. A failed verification aborts a streamed save before it commits.
4. The manage link carries a separate secret. PostgreSQL stores its hash. The manage link grants access to the audit log, expiry and limit changes, and revocation. A link can be extended up to 30 days after it was created.

### Sharing several files

1. Choose or drop files into the picker. Add more or use **Remove**. Both the original total and the cleaned total must fit `MAX_FILE_BYTES` (500 MB by default). A failed cleanup blocks sharing until the affected file is removed or fixed. View-only is available for one eligible image or PDF.
2. Set one expiry, session limit, and optional password. **Create link** uploads each file in separately authenticated chunks. The progress bars share one resumable upload session. Keep the tab open during interruptions.
3. The recipient opens the full link and selects **Open files**. The browser unlocks a password-protected link before asking for the manifest. A successful manifest request uses one session, even if the recipient never saves a file. Merely loading the page does not consume a use.
4. The encrypted manifest contains the file count and each file’s random ID, name, size, type and optional small JPEG thumbnail. The browser displays previews using temporary blob URLs. Originals are fetched only when requested. **Download** saves an individual file. **Save all** requests one file at a time. Allow multiple downloads if prompted.
5. For eligible images on devices that support file sharing, tap **Save to gallery**, then **Open share sheet** and choose **Save Image** if offered. The extra tap lets the browser open the [system share sheet](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/share) after decryption. Websites cannot write directly into Photos. A normal download goes to the browser’s configured destination and may not appear in the gallery.

A bundle session lasts **up to 15 minutes**, bounded by the link expiry. Keep the tab open. Reloading or closing it loses the claim. Repeated saves and retries in that session use no additional slots. A limit of one admits only the first session. An exhausted link can still be revoked from its manage page while that session is active. The access log records one **viewed** event per admission, with no per-file history.

Files over 32 MiB save straight to disk in browsers that support it, such as desktop Chrome, and **Save all** uses a folder picker there. Other browsers authenticate each file in memory, one at a time, before saving it. Direct writes commit only after all chunks of that file verify. A failed file leaves previously saved files intact.

### Access and cleanup

A single conditional PostgreSQL update claims each download, view or bundle session. For a single file, a limit of one burns the link on the first admitted transfer. Opening the share page, checking the key, and canceling the direct save picker leave that slot available. A transfer that fails after admission still uses its slot.

Expired, revoked, used-up, and unknown public links show the same unavailable page. Revocation blocks new access immediately and stops issuing new production transfer URLs. R2 URLs already issued remain usable until they expire, normally up to 60 seconds. Cleanup removes retired ciphertext and file records after active leases release or expire. The owner log remains available for seven days after cleanup.

## Local setup on macOS

Use your local PostgreSQL database for development. **Never use the production Neon database for experiments, local app runs, or automated tests.** Work on a branch from `develop` and release to `main` through a pull request. [Contributing guide](CONTRIBUTING.md)

Install Python, PostgreSQL, and Node.js with Homebrew. Python 3.11 or newer works. Node.js is for the JavaScript tests.

```sh
brew install python@3.14 postgresql@18 node@24
brew services start postgresql@18
export PATH="$(brew --prefix postgresql@18)/bin:$PATH"

createuser --pwprompt vaultdrop
createdb --owner=vaultdrop vaultdrop
createdb --owner=vaultdrop vaultdrop_test
```

From the VaultDrop directory, install dependencies and copy the example environment file. Edit the local PostgreSQL password in `.env`. Percent-encode special characters in connection URL usernames and passwords.

```sh
python3.14 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements-dev.txt
cp .env.example .env
# Edit .env before continuing.
python -m alembic upgrade head
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --no-access-log --no-proxy-headers
```

Open VaultDrop on loopback. The local setup stores ciphertext under `var/objects`. With the Turnstile settings blank, development runs without CAPTCHA. Web Crypto works on loopback and HTTPS. [Open local VaultDrop](http://127.0.0.1:8000)

## Cloudflare setup

### Turnstile keys

In the Cloudflare dashboard, open **Turnstile → Add widget**. Give the widget a name, add the exact hostname from `APP_ORIGIN` without the scheme or path, and choose **Managed** mode. Leave pre-clearance off. Save the site key as `TURNSTILE_SITE_KEY` and the secret key as `TURNSTILE_SECRET_KEY`. Use real keys in production. For local checks, Cloudflare publishes test keys that work with loopback. [Create a Turnstile widget](https://developers.cloudflare.com/turnstile/get-started/widget-management/dashboard/) · [Turnstile test keys](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)

### Private R2 bucket

1. Open **R2 Object Storage → Create bucket**. Use a dedicated bucket on the default S3 endpoint. Keep the public development URL disabled and leave public custom domains unset. [Create an R2 bucket](https://developers.cloudflare.com/r2/buckets/create-buckets/) · [R2 public access settings](https://developers.cloudflare.com/r2/buckets/public-buckets/)
2. In the R2 overview, open **API Tokens → Manage**. Create an account API token with **Object Read & Write**, scoped to the VaultDrop bucket. Save the account ID, bucket name, access key ID, and secret access key as `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`. [R2 credentials and permissions](https://developers.cloudflare.com/r2/api/tokens/)
3. Once you have the Render app URL, [add the bucket's browser download policy](#3-allow-browser-downloads-from-r2).

## Optional country lookup with GeoLite2

1. Create a free GeoLite2 account with MaxMind, then sign in. In **Download Files**, download the **GeoLite2 Country** binary database, extract its `.mmdb`, and set `GEOIP_COUNTRY_DB` to the local path. Keep the file outside the frontend and out of Git. [GeoLite2 account and downloads](https://dev.maxmind.com/geoip/geolite2-free-geolocation-data/)
2. For Render, create a license key under **Manage License Keys**. Add your account ID and key to the service's environment as `MAXMIND_ACCOUNT_ID` and `MAXMIND_LICENSE_KEY`, and set `GEOIP_COUNTRY_DB=var/geoip/GeoLite2-Country.mmdb`. Redeploy. The build downloads the current Country database and installs it locally. Rebuild periodically to refresh the database under MaxMind's terms. [MaxMind database downloads and updates](https://dev.maxmind.com/geoip/updating-databases/)
3. The access log displays **Unknown** for unconfigured lookups, private addresses, and addresses with no country match. Access records contain the country code, time, coarse browser and device type, and whether a view or download was recorded. VaultDrop discards the full IP after processing the request and uses a keyed identifier for quotas.

## Optional download notifications

Senders can opt in at upload time to hear when a share is downloaded or opened. A notification carries only the action, the time, the country if GeoLite2 is configured, the use count, and the first 8 characters of the share ID. It never carries the file, its name, the full share ID, or the key. Each email address gets at most 20 notifications an hour.

Email uses the Brevo HTTPS API, since Render's free tier blocks SMTP ports. Create a free Brevo account, verify a sender address under **Senders, Domains & Dedicated IPs → Senders**, then create a key under **SMTP & API → API Keys**. Set `BREVO_API_KEY` to the key and `NOTIFY_EMAIL_FROM` to the verified sender. Without both, the notification option stays hidden. [Brevo API keys](https://help.brevo.com/hc/en-us/articles/209467485)

## Deploy to Render

The Blueprint configures a free web service that auto-deploys from GitHub after its checks pass. Create the PostgreSQL database separately so the app can use a restricted runtime role and the operator can keep the migration credentials off the web service. [Render Blueprint reference](https://render.com/docs/blueprint-spec)

### 1. Prepare PostgreSQL

Create a dedicated Render Postgres database named `vaultdrop`. Copy its **External Database URL** and keep the full hostname. Use `sslmode=verify-full&sslrootcert=system` in both the migration URL and runtime URL. Render's internal endpoint uses self-signed certificates and does not support the verification mode VaultDrop requires. Limit the database's external allowlist to the Render service's outbound CIDRs and the operator IPs needed for migrations. Use Render's published outbound ranges for this database allowlist. [Render Postgres connection options](https://render.com/docs/postgresql-creating-connecting) · [Render certificate verification](https://render.com/tutorials/postgres-on-render/connection-strings) · [Render outbound IPs](https://render.com/docs/outbound-ip-addresses)

Open a `psql` session to the dedicated database using the owner connection. The examples below assume the `public` schema and database name `vaultdrop`. Create a restricted login and set its password at the prompt.

```sql
CREATE ROLE vaultdrop_runtime LOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
\password vaultdrop_runtime

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE vaultdrop FROM PUBLIC;
GRANT CONNECT ON DATABASE vaultdrop TO vaultdrop_runtime;
GRANT USAGE ON SCHEMA public TO vaultdrop_runtime;
```

On your Mac, from the activated virtual environment, run Alembic with the owner URL in `DATABASE_MIGRATION_URL`. Set it privately in the shell or in your ignored local configuration file. Keep the verification parameters on the URL.

```sh
APP_ENV=production python -m alembic upgrade head
```

Back in the owner `psql` session, grant the web role access to the application tables.

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.shared_files, public.upload_sessions, public.share_management,
  public.download_leases, public.rate_windows, public.upload_quotas
TO vaultdrop_runtime;

GRANT SELECT, INSERT ON TABLE public.access_events TO vaultdrop_runtime;
GRANT SELECT, INSERT, DELETE ON TABLE public.abuse_reports, public.bundle_claims TO vaultdrop_runtime;
```

Build the web service's `DATABASE_URL` using the same external hostname, the runtime role, and the TLS verification parameters. Enter the URL in Render's environment settings.

```text
postgresql+psycopg://vaultdrop_runtime:ENCODED_PASSWORD@EXTERNAL_HOST:5432/vaultdrop?sslmode=verify-full&sslrootcert=system
```

For production database URLs, VaultDrop resolves `sslrootcert=system` to the public CA bundle installed with `certifi`. This gives both the app and Alembic a trusted CA file even when psycopg cannot find the host's certificate store. Keep `sslmode=verify-full` so both the certificate and hostname are checked. For Neon, use the full hostname from the **Connect** dialog and keep `channel_binding=require`. If you use a private CA, set `sslrootcert` to the path of its CA file on the machine running VaultDrop or Alembic. [certifi CA bundle](https://pypi.org/project/certifi/) · [Neon TLS guide](https://neon.com/docs/connect/connect-securely)

VaultDrop rejects an administrative runtime role at startup. On free Render, apply any required production migrations with the owner connection and grant `vaultdrop_runtime` the needed permissions on new tables before merging the release pull request into `main`. Free web services skip pre-deploy commands. [Render deploy steps](https://render.com/docs/deploys)

#### Neon migration example · multi-file sharing

Migration `20261211_07` adds the nullable `upload_sessions.bundle` layout and the `bundle_claims` table. Existing single-file links need no conversion. The previous release can keep serving them while you migrate.

1. In [Neon Connect](https://neon.com/docs/get-started/connect-neon), choose the production branch and database used by Render. Select the migration owner, turn off connection pooling and copy the direct **PostgreSQL URL**. The hostname must match your production endpoint without `-pooler`. Keep this URL secret. Do not paste it into chat, Git, or Render.
2. In macOS Terminal, open the project root. Use the existing virtual environment. Paste the owner URL only at the hidden prompt. The commands below use zsh, replace the query parameters with certificate-verified TLS, and keep the owner URL in a subshell. The app resolves the CA bundle with certifi.

```zsh
(
  read -rs 'owner?Paste direct Neon owner URL, then press Return: '
  echo
  [[ -n "$owner" && "$owner" == postgresql*://* && "$owner" != *-pooler.* ]] || exit 1
  export DATABASE_MIGRATION_URL="${owner%%\?*}?sslmode=verify-full&sslrootcert=system&channel_binding=require"
  export APP_ENV=production
  .venv/bin/python -m alembic current &&
  .venv/bin/python -m alembic upgrade 20261211_07 &&
  .venv/bin/python -m alembic current
)
```

3. Confirm the final line shows `20261211_07 (head)`. In the Neon SQL Editor, use the same branch, database and owner. Run the grant below, replacing `vaultdrop_runtime` if your Render login has another name. Existing table-level permissions on `upload_sessions` cover the new column.

```sql
GRANT SELECT, INSERT, DELETE ON TABLE public.bundle_claims TO vaultdrop_runtime;
```

4. Leave Render’s restricted `DATABASE_URL` unchanged. Finish the migration and grant before merging the release pull request into `main`. Wait for checks and the Render deploy. Test with two non-sensitive images on a phone. If the migration or grant fails, fix it before merging. Never downgrade while bundles exist.

### 2. Connect the GitHub repository

1. Put the contents of this project directory at the root of your GitHub repository, then push the code. Check that GitHub Actions finishes successfully.
2. In Render, choose **New → Blueprint** and connect that repository. Use `main` as the live service’s linked branch. Enter the real service origin, runtime `DATABASE_URL`, R2 credentials, and Turnstile keys when prompted. Generate `SECURITY_HMAC_KEY` with `openssl rand -hex 32`. Keep the scope of the R2 keys to the dedicated bucket.
3. Copy the public HTTPS URL from your Render service. In **Render → VaultDrop → Environment**, set `APP_ORIGIN` to that exact URL with no trailing slash, for example `https://vaultdrop-example.onrender.com`. In **Cloudflare → Turnstile → your widget's settings**, add the hostname from that same URL under **Hostname Management**, for example `vaultdrop-example.onrender.com`. Enter just the hostname in Turnstile, without `https://` or a path. If the URL changes, update both settings and the R2 allowed origin. [Deploy a Render Blueprint](https://render.com/docs/infrastructure-as-code) · [Turnstile hostname management](https://developers.cloudflare.com/turnstile/additional-configuration/hostname-management/)
4. Set the optional GeoLite2 environment variables if you want country lookup.
5. Schedule cleanup while the free service sleeps. In **GitHub → Settings → Environments**, create an environment named `production` and add the secrets `DATABASE_URL` (the same runtime URL Render uses), `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`. The **VaultDrop cleanup** workflow then runs every 30 minutes from `main`. Run it once from the **Actions** tab to check it. GitHub disables scheduled workflows in a public repository after 60 days without activity, and may start a run late.

### 3. Allow browser downloads from R2

1. In the Cloudflare dashboard, open **R2 Object Storage** and select the bucket named in `R2_BUCKET`.
2. Go to **Settings → CORS Policy**. Click **Add CORS policy**, or edit the existing policy, and open the **JSON** tab.
3. Paste the rule below. Replace the example with your real Render app URL, including `https://` and leaving off the trailing slash. This value must match `APP_ORIGIN`. Click **Save**. Your bucket stays private, and VaultDrop issues short-lived presigned URLs for browser downloads. [Cloudflare R2 CORS guide](https://developers.cloudflare.com/r2/buckets/cors/)

```json
[
  {
    "AllowedOrigins": ["https://vaultdrop-example.onrender.com"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["Range"],
    "ExposeHeaders": ["Content-Length", "Content-Range", "ETag"]
  }
]
```

### 4. Verify the deployment

Open `/health` on the Render app and check for `{"status":"ok"}`. Upload and save a test file, revoke another test link, and check the manage log. In your browser's Network tab, the recipient should fetch ciphertext from the R2 S3 API endpoint. The request to VaultDrop should contain only the URL path before `#`.

### Upload and storage limits

To change a limit, open **Render → VaultDrop → Environment**, add or edit the named variable, and choose **Save and deploy**. Enter plain positive integers. Sizes use decimal bytes. [Render environment settings](https://render.com/docs/configure-environment-variables)

| Limit | Default | Environment variable |
| --- | --- | --- |
| Total storage across VaultDrop | 8 GB (`8000000000` bytes) | `STORAGE_CAP_BYTES` |
| New upload sessions per IP per day | `12` | `DAILY_UPLOAD_COUNT` |
| Total upload size per IP per day | 1 GB (`1000000000` bytes) | `DAILY_UPLOAD_BYTES` |
| Maximum combined size per share | 500 MB (`500000000` bytes) | `MAX_FILE_BYTES` |

A multi-file share counts as one upload. Quotas include its padded 512 KiB manifest and authentication tags. Bundle manifest requests use the delivery rate limit (90 per minute). Member requests and manifest retries use the transfer limit (420 per minute). The storage cap counts stored ciphertext plus space reserved for uploads in progress. The per-IP quotas reset at midnight UTC. Either daily limit can stop a new upload, and the byte quota includes encryption overhead. Upload requests also have fixed per-minute limits of 16 session starts and 360 requests to upload-session routes.

Render forwards visitor addresses in `X-Forwarded-For`. For per-visitor quotas and country lookup, set `TRUSTED_PROXY_CIDRS` to verified ingress proxy ranges for your deployment, including the trusted hops closest to the app. VaultDrop processes the forwarded chain only when the immediate peer is trusted. With no trusted proxy configured, the app uses the socket peer, so visitors behind the same proxy can share limits and country can be **Unknown**. In that case the app logs a startup warning in production. To check a deployment, open a test share from a phone on mobile data and look at its manage page: with GeoLite2 configured, a country of **Unknown** means the forwarded address is not being used. [How Render forwards visitor IPs](https://render.com/articles/how-render-handles-ddos-attacks)

## Troubleshooting

- **Download blocked with “No Access-Control-Allow-Origin header.”** Check [the R2 CORS policy](#3-allow-browser-downloads-from-r2) on the bucket in `R2_BUCKET`. The allowed origin must be the exact HTTPS URL you opened, with no trailing slash. Save the policy, then retry from the share page while the link is still available. R2 can also omit CORS headers when a presigned URL has expired. [Cloudflare R2 CORS guide](https://developers.cloudflare.com/r2/buckets/cors/)
- **Slow first load on Render Free.** After 15 minutes without incoming traffic, Render spins the web service down. The next request wakes it up, which can take about a minute. If the app still fails to load, check the service logs in Render. [Render free-tier behavior](https://render.com/docs/free#spinning-down-on-idle)
- **Neon startup fails with “certificate verify failed.”** In Render, check that `DATABASE_URL` uses the full hostname from Neon's **Connect** dialog and includes `sslmode=verify-full&sslrootcert=system&channel_binding=require`. Check that the latest build installs `requirements.txt`. VaultDrop uses the bundled `certifi` CA file to verify Neon's certificate and hostname. [Neon TLS guide](https://neon.com/docs/connect/connect-securely)

## Run the checks

The local app uses the `vaultdrop` database on your Mac. Use the separate local `vaultdrop_test` database for automated checks. The Python tests create and remove temporary schemas there, use local storage, and simulate R2. Keep the test URL on `127.0.0.1`. Use only synthetic files for experiments.

Activate your virtual environment and replace `replace_me` with your percent-encoded local database password. This block uses the local test database for both the Python tests and the migration check. Its environment settings expire when the block ends.

```sh
(
  unset DATABASE_MIGRATION_URL
  export APP_ENV=development PYTHON_DOTENV_DISABLED=1
  export DATABASE_URL='postgresql+psycopg://vaultdrop:replace_me@127.0.0.1:5432/vaultdrop_test'
  export VAULTDROP_TEST_DATABASE_URL="$DATABASE_URL"
  python -m pytest -q &&
  python -m alembic upgrade head &&
  python -m alembic check &&
  node --test tests/*.test.mjs
)
```

GitHub Actions runs the Python tests and migrations on disposable PostgreSQL 18, the JavaScript tests, and `pip-audit` on every branch push and pull request targeting `main`. The checks use their own test database.

The Playwright end-to-end test uploads a synthetic file through the home page, decrypts it from a one-time link, and checks that the link is refused on second use. Run it with the same environment as above after `python -m alembic upgrade head`. It starts the app on `127.0.0.1:8000`, or reuses one that is already running there.

```sh
npm ci
npx playwright install chromium
npx playwright test
```

For the browser test page, serve the fixtures and frontend assets on loopback from the project root.

```sh
vaultdrop_check_dir="$(mktemp -d)"
mkdir "$vaultdrop_check_dir/tests"
cp tests/browser.html tests/browser-checks.mjs "$vaultdrop_check_dir/tests/"
ln -s "$PWD/frontend" "$vaultdrop_check_dir/frontend"
python -m http.server --bind 127.0.0.1 --directory "$vaultdrop_check_dir" 8765
```

Open the browser checks page. It verifies multi-file hashes and a thumbnail, a two-chunk round trip, JPEG comment removal, and removal of the PDF Info dictionary and XMP. [Open the local browser checks](http://127.0.0.1:8765/tests/browser.html)

Test a one-session bundle with two photos and a PDF. Confirm the network panel shows no original downloads before selection, download one photo, then save all. Verify that another tab cannot claim the link and revoking it stops new requests from the first tab.

Check a file with known metadata, interrupt a chunked upload and reconnect, then try a password-protected link and a watermarked multipage PDF. Compare the saved file with the expected cleaned copy. VaultDrop retains abuse reports for 30 days.

### Review abuse reports

Open `/admin` to list reported shares and revoke one. The view stays off until you set `ADMIN_TOKEN_SHA256`. Generate a token and its hash locally, keep the token in your password manager, and put only the hash in Render's environment.

```sh
python -c "import hashlib, secrets; t = secrets.token_urlsafe(32); print('token:', t); print('ADMIN_TOKEN_SHA256:', hashlib.sha256(t.encode()).hexdigest())"
```

Revoking from `/admin` works like the owner's manage link: the share link stops working at once and cleanup deletes the ciphertext. The view only sees opaque share IDs, never file contents or keys.

If you deliberately change shipped frontend scripts or styles, run `python tools/generate_integrity.py` and commit the updated manifest with the assets. Startup verifies that the shipped files match it.

## Known limitations

- **Server-delivered JavaScript.** Encryption protects against a party that obtains the database or ciphertext alone. A compromised server or build that changes the JavaScript can capture the file, password, or key in the browser. Integrity hashes help detect asset changes against the expected release. A server that controls both the page and its expected hashes can still deliver modified JavaScript.
- **View-only and screenshots.** The repeated watermark can help trace a leaked copy to its assigned label, which the sender enters. A recipient can take screenshots, record the screen, or extract the decrypted file using a modified browser.
- **Forwarding and passwords.** Anyone with the full link can access an unprotected share while it remains available. A password-protected link also requires the password. A stolen password-protected link allows offline password guessing, so use a strong, unique passphrase.
- **Metadata scope.** Cleanup does not redact visible text, annotations, or identifiers embedded in the actual content. Protected PDFs need an unlocked copy, and rewriting a PDF can invalidate its digital signatures. Unsupported formats may still contain metadata.
- **Session limits.** A lost claim response or a wrong but correctly formatted key can consume a use. Anyone with the claim can request ciphertext until it expires. Decryption still requires the share key. A session is a bearer capability, so it cannot guarantee the identity of one person.
- **Browser resources.** Very large PDFs may exceed the browser's memory during metadata cleanup. So may a large download in a browser without direct disk saving. View-only mode uses a 32 MiB cap. Closing or refreshing the upload tab ends that browser session's resume.
- **Free hosting.** Render's free web service can sleep. The scheduled GitHub Actions cleanup still runs, but GitHub may delay it. Its local filesystem is temporary, so production user uploads go to R2. Free Render Postgres expires after 30 days. Use a durable plan or service for long-lived data. [Render free-tier limits](https://render.com/docs/free)

See [THREAT_MODEL.md](THREAT_MODEL.md) for the trust boundaries, attacker assumptions, and retained data.
