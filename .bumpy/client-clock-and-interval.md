---
"@saeris/hanko": minor
---

Fix the device client giving up when the wall clock jumps, as it does on a Raspberry Pi when NTP first syncs. `DeviceAuthClient` now times its deadline with a monotonic clock. `context.deadline` is still close to epoch milliseconds, but compare it with `performance.timeOrigin + performance.now()` rather than `Date.now()`. For the same protection in a server that is a single process, pass `now: () => performance.timeOrigin + performance.now()` to it.

**Breaking:** `DeviceAuthClient` and `pollUntilAuthorized` throw a `RangeError` for an `interval` that is zero, negative or not finite, which used to poll without any delay.

**Breaking:** `LinkSource` no longer includes `app-link`. `parseApprovalLink` never returned it, because a universal link cannot be told from any other `https:` link. Delete the branch if you wrote one.
