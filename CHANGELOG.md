# Changelog

## Unreleased

- Share passwords now need at least 4 characters (was 8). Longer passwords are still safer.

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
