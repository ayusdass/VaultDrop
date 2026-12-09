# VaultDrop threat model

## Scope

VaultDrop protects the uploaded file and its private metadata from a party who obtains database records and stored ciphertext without also obtaining the share secret. The sender and recipient browsers are the decryption endpoints. The model assumes they run the intended VaultDrop code and have a working Web Crypto implementation.

## Assets and trust boundaries

| Asset | Where it goes | Protection |
| --- | --- | --- |
| File contents, original filename, MIME type, and recipient label | The sender and recipient browsers see the plaintext. R2 or local development storage receive encrypted records. | A fresh 256-bit AES-GCM key per file, unique 96-bit IVs, authenticated chunk index, count, and final flag. Metadata uses a separate authenticated record. |
| File key and optional password | The key or password-wrapped key is in the URL fragment. A password is entered locally. | The fragment is omitted from normal HTTP requests. Password wrapping uses AES-GCM with a PBKDF2-SHA256 key derived with a random 128-bit salt and 600,000 iterations. |
| Share and manage capabilities | The public share ID is visible to VaultDrop. The manage token travels in an authorization header when the owner uses the manage page. | Random identifiers, hashed manage credentials, constant-time token comparison, scoped sessions, expiry, revocation, and no-referrer responses. |
| Link metadata and access records | PostgreSQL tracks sizes, times, status, counters, limits, and delivery mode. Audit events contain time, country when known, coarse browser and device, and the action. | Certificate-verified database TLS in production, a restricted database role, token-gated audit access, and retention limits. Full IP addresses and raw user agents are excluded from the app's stored logs. |
| Upload controls and abuse reports | The app processes the connection IP transiently and uses keyed hashes for limits and report deduplication. Cloudflare handles the browser's CAPTCHA interaction. | Server-side CAPTCHA validation, rate limits, transactional quotas and storage reservation, and reason-only reports. |

## Attackers and controls

| Attacker or failure | Protection |
| --- | --- |
| A storage reader, database reader, or passive network observer | File data and private metadata are encrypted before upload. HTTPS protects browser requests. Production database TLS verifies the hostname and certificate. R2 is private and production object reads use per-object, short-lived signed URLs. |
| A party that modifies or reorders stored data | The recipient authenticates every record, including its position and end-of-file information. A failed record stops the transfer. Direct saving uses a staged write and commits only after full verification. |
| A party guessing a link or manage token | Share IDs are random. Owner credentials have high entropy and only their hashes are stored. Rate limits and generic unavailable responses reduce abuse and enumeration. |
| A spammer, storage abuser, or concurrent downloader | Server-validated Turnstile, per-IP quota checks, and a global storage reservation limit constrain uploads. The database claims a download or view atomically. Cleanup retries retired and abandoned uploads. |
| A malicious uploaded file | Supported formats are processed locally for metadata removal. The view-only renderer draws to a canvas and uses a self-hosted PDF parser. File delivery uses binary content types. CSP restricts script execution, and executable application assets are hash-pinned. |
| A recipient who forwards a link or captures a view | Expiry, limits, revocation, and watermarks can reduce access or aid attribution. A watermark identifies the label the sender assigned. A viewer's identity remains unverified. |

## Limits and residual risks

- **Server and build trust.** A server, deploy, or dependency that changes the delivered JavaScript can capture a password, key, or plaintext. SRI and the verified asset manifest help detect unintended changes to the expected release. An attacker who controls both the release and the page can supply new hashes. Cloudflare serves its changing Turnstile script in a separate tab with no opener. That tab receives the CAPTCHA state while the sharing tab handles files and passwords.
- **Browser and endpoint trust.** A compromised browser, extension, device, or recipient can read decrypted data. A forwarded link grants the same access to its holder. Password wrapping adds an offline guessing target, so a short or reused password lowers protection.
- **View-only is a deterrent.** The browser receives and decrypts the file to draw it. Screenshots, recordings, memory inspection, and modified clients can bypass the viewer's controls. Disabling save controls and drawing the watermark into the canvas help with casual redistribution.
- **Observable information.** The service can see the share ID, exact byte count, transfer sizes and timing, and delivery mode. Country lookup is approximate, and a VPN can change the country. A compromised rate-limit secret exposes stored keyed identifiers to matching against candidate IPs. Clipboard history and messaging services may retain full share URLs.
- **Revocation and availability.** Revocation blocks new app access and new production URLs. A previously signed URL can be reused until it expires, and an already-received copy stays with the recipient. Host sleep, provider failure, volumetric traffic, and distributed clients can still delay transfers or cleanup. Abuse reports are stored for operator review.
- **Metadata and content.** File sanitization targets supported metadata blocks. Visible text, annotations, embedded identifiers in the actual content, and unsupported metadata can still be present. Rewriting a PDF can invalidate its signatures.

## Data retention

| Record | Retention |
| --- | --- |
| Ciphertext and file row | Cleanup removes expired, revoked, or exhausted shares after active transfer leases release or expire. Abandoned uploads are eligible after one day without activity. |
| Manage-token hash and access log | Seven days after the file is purged. |
| Abuse reports | Thirty days, with a reason category and keyed reporter identifier. |
| Rate and quota data | Short-lived minute and UTC-day counters, cleaned as their windows age out. |
| Active transfer lease | Up to two minutes without renewal. Production R2 URLs are issued for 60 seconds. |

These periods describe the app's cleanup policy. Hosting and storage providers can retain their own infrastructure logs or backups under their policies.
