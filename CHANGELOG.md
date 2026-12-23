# Changelog

## v4.0.0 (2026-12-23)

VaultDrop 4.0 has a new design on every page, a layout made for phones, a light and dark switch, and downloads that survive a dropped connection. Encryption works the same way as in 3.0: the server still never sees your files, notes or keys.

[Watch the version 4 walkthrough](docs/vaultdrop-v4-demo.mp4)

![VaultDrop 4.0 home page with ribbed glass over cobalt blue](docs/images/vaultdrop-v4-home.png)

### Sharing
- A dropped connection no longer ends a download. The recipient's browser reconnects and carries on, so a one-time link isn't lost to a short Wi-Fi drop.
- Files over 32 MiB can now be downloaded on iPhone, Safari and Firefox. These browsers hold the file in memory, so the page says so before the download is used.
- Recipients see download progress, and are asked before closing a tab that holds an unsaved file.
- **Create link** starts the upload check by itself and finishes the link once it passes.
- Paste files or screenshots, or drop files anywhere on the page.
- **Suggest a strong one** fills in a random password. You can copy the password again next to the finished link.
- The manage page can give a link more time (up to 30 days after it was created) or change how many downloads it allows. Revoking now asks for a second click.
- Secret notes can now be read more than once. In **Note** mode, set **Reads allowed** (1 to 100, default 1). Every opening uses one read, whoever opens the link; when the reads run out the link stops working and the note is deleted. The recipient page says how many reads are left after theirs.
- My shares shows the limit you chose for each new share (for example "2 reads allowed").
- Download alerts are now sent by email only. The webhook option is gone. Links that already have a webhook keep using it until they expire.

### Site
- New design on every page: ribbed glass over cobalt blue, light glass panels, and a new typeface (Rethink Sans). On the home page, a clear lens follows the pointer and shows the documents behind the glass.
- A layout made for phones: the whole upload form fits on the first screen, extra options fold away, **Create link** stays in reach, and the page is about half as long.
- A light and dark switch at the top of every page, remembered in your browser. Until you use it, the site follows the device setting.
- Expiry is now one tap with a sliding pill, on the home page and the manage page, and the download limit has minus and plus buttons.
- The decryption key is highlighted in the finished link.
- The upload check tab matches the rest of the site, with a short animation on the way there and back.
- New icon colours and link preview image.
- The download limit can be changed again after an upload. It used to stay locked until the page was reloaded.
- **Create link** fills up as the upload runs, showing the percentage and speed, then draws a tick when the server confirms the upload.
- After an upload, the page moves to the finished link if it would be off screen.
- A check mark draws itself above the finished link. With reduced motion, it appears already drawn.
- Repeat visits load only the page itself. Scripts, styles and fonts are kept by the browser under a URL that changes with their content.
- Static files and `/health` no longer write to the database.

## v3.0.0 (2026-12-13)

VaultDrop 3.0 adds secret notes, a private list of your shares, download alerts and public policy pages. Encryption works the same way as in 2.0: the server still never sees your files, notes or keys.

[Watch the version 3 walkthrough](docs/vaultdrop-v3-demo.mp4)

![Writing a secret note in VaultDrop 3.0](docs/images/vaultdrop-v3-note-form.png)

### Sharing
- Secret notes. Switch the upload card from **File** to **Note** to share a message of up to 10,000 characters. The note is encrypted in your browser, can be read once, and is deleted after it is opened.
- My shares. Tick **Remember in My shares on this device** to keep a list of your shares with a **Manage** button for each. The list stays in this browser, encrypted with a key that can't leave it, and nothing extra is sent to VaultDrop. **Clear all and turn off** removes it.
- Download alerts. Tick **Notify me when it's opened** to get an email or a webhook call each time a share is downloaded or opened. An alert carries the time, the use count and, when known, the country. It never includes the file, its name or its key.
- Share passwords now need at least 4 characters (was 8). Longer passwords are still safer.

### Site
- New Privacy, Terms and Abuse pages, linked from the footer, with the contact address vaultdrop2026@gmail.com.
- Shared links show a VaultDrop preview card in chat apps and social sites.

### Running VaultDrop
- An `/admin` view lists abuse reports and lets the operator revoke a reported share. It stays off until `ADMIN_TOKEN_SHA256` is set.
- Expired and used-up files are also cleaned up by a GitHub Actions schedule every 30 minutes, so cleanup runs even while the free Render service sleeps.
- Country lookup uses MaxMind GeoLite2 and only trusts forwarding headers from configured proxies (`TRUSTED_PROXY_CIDRS`).
- CI runs a browser end-to-end test that shares a file through a one-time link and checks that the link is refused on second use.

## v2.0.0 (2026-12-13)

VaultDrop 2.0 gives the site a new look and motion. Sharing, encryption, and the server work the same way as in 1.0.

[Watch the version 2 walkthrough](docs/vaultdrop-v2-demo.mp4)

![VaultDrop 2.0 landing page with liquid glass panels](docs/images/vaultdrop-v2-preview.png)

### Design
- Liquid glass surfaces. The header, upload card, step cards, privacy card, and recipient and manage panels are frosted, translucent glass over a soft colour field that drifts slowly.
- The header stays at the top while you scroll.
- Browsers without `backdrop-filter`, and people who turn on reduced transparency, see solid panels.

### Motion
- On load, the headline, upload card, and file illustration rise in. The illustration floats, and its cards spread apart as you scroll.
- The How it works cards, icons, and privacy card animate in as you scroll to them. This uses CSS scroll-driven animations, with no extra scripts. Browsers without scroll timelines show the content without animation.
- Buttons press in slightly when clicked, and step cards lift on hover.
- People who turn on reduced motion see no animation.

### Sharing (from the 1.x updates)
- Recipients see the file size, expiry, and remaining downloads before they decrypt.
- After an upload, you can start a new share with **Share another file**.
- Share passwords need at least 8 characters. The manage page names the shared file.

## v1.0.0 (2026-12-10)

The first public release: encryption in the browser, metadata removal, one-time links, view-only watermarks, password links, multi-file sharing, and a manage link with an access log.

[Watch the version 1 walkthrough](docs/vaultdrop-demo.mp4)

![VaultDrop 1.0 landing page and upload form](docs/images/vaultdrop-preview.png)
