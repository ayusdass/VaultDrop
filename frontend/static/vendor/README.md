# pdf-lib

VaultDrop ships the browser bundle from [pdf-lib 1.17.1 on npm](https://www.npmjs.com/package/pdf-lib/v/1.17.1) under the adjacent MIT license. The package archive was verified against its published npm integrity value. The vendored bundle differs only in the removal of the source-map directive.

SHA-256 of `pdf-lib-1.17.1.min.js` is `278627f3a5e3efa95e77ab565f10831d3cdb9cbb617ef8388d6ff4bf962d4887`.

# PDF.js

The viewer uses [Mozilla PDF.js 6.5.438](https://github.com/mozilla/pdf.js/releases/tag/v6.5.438), the npm registry's latest stable `pdfjs-dist` release when pinned. The archive was verified against npm integrity `sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==`.

The versioned directory contains the display library, parser worker, CMaps, standard fonts, ICC resources, and decoder JavaScript fallbacks. Each component's supplied license is included. The two JavaScript modules omit the upstream source-map comments. Check the local assets with `shasum -a 256 -c SHA256SUMS` from the versioned directory. VaultDrop does not ship the upstream generic viewer or JavaScript sandbox.

# QR Code Generator

The upload page draws share-link QR codes with [qrcode-generator 2.0.4 on npm](https://www.npmjs.com/package/qrcode-generator/v/2.0.4) by Kazuhiko Arase, MIT licensed (the license notice is in the file header). The package archive was verified against npm integrity `sha512-mZSiP6RnbHl4xL2Ap5HfkjLnmxfKcPWpWe/c+5XxCuetEenqmNFf1FH/ftXPCtFG5/TDobjsjz6sSNL0Sr8Z9g==`. `qrcode-generator-2.0.4.mjs` is the package's unmodified `dist/qrcode.mjs`. SHA-256: `ea91d7118a5395289170da848b7c6758b996163bfbccf312591ab65a4911b7c0`.
