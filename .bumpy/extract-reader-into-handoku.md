---
"@saeris/hanko": minor
---

**Breaking:** the QR and barcode reader has moved to its own package, [`@saeris/handoku`](https://github.com/Saeris/handoku), and hanko is now only the device grant. The exported API is the same, so update your imports: `@saeris/hanko/scan` is now `@saeris/handoku`, `@saeris/hanko/scan/linear` is now `@saeris/handoku/linear`, and `@saeris/hanko/scan/worker` is now `@saeris/handoku/worker`. There is no deprecation re-export. `@saeris/hanko/approve` still takes any scanner through `QrScanner`.
