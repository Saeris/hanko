---
"@saeris/hanko": minor
---

Fix the device client giving up when the wall clock jumps, as it does on a Raspberry Pi when NTP first syncs. `DeviceAuthClient` now times its deadline with a monotonic clock. `context.deadline` is still close to epoch milliseconds, but compare it with `performance.timeOrigin + performance.now()` rather than `Date.now()`. For the same protection in a server that is a single process, pass `now: () => performance.timeOrigin + performance.now()` to it.

**Breaking:** `DeviceAuthClient` and `pollUntilAuthorized` throw a `RangeError` for an `interval` or `expiresIn` that is zero, negative or not finite. Such an interval polled without any delay, and such a lifetime either ended at once or never did. Any other interval is accepted, and the wait it causes is bounded: at least one second, and never past the moment the code expires. So a very long interval now ends in `expired` on time.

Fix a request that never settles keeping the flow open for good. Each poll is given up after 30 seconds, or when the code expires if that is sooner, and counts as a network error.

Fix `requestDeviceAuthorization` hanging for good when the server never answers, which left the device with nothing on its screen. It now gives up after 30 seconds, or the `timeoutSeconds` you pass, and takes a `signal` to stop it sooner. A timeout rejects with the new `RequestTimeoutError`, so you can retry that and not a refusal. A poll that times out hands the same error to `onNetworkError`.

Fix the backoff after a network error shortening an interval of more than 60 seconds, and staying in force after the server was reachable again. `PollContext` has a new field, `serverIntervalSeconds`, which code that builds one for `pollContextTransition` has to supply.

Fix a hook that throws or rejects ending the flow, which could lose the tokens of a sign-in that had just worked. `PollHooks` and `ApprovalHooks` have a new `onHookError`, and log to the console without one.

Fix `ApprovalClient` accepting a slow challenge for one code as the answer for another, when the user went back and entered a second code in between. The choices of `tripletChallenge` are now written like the code on the screen, dash included.

**Breaking:** `LinkSource` no longer includes `app-link`. `parseApprovalLink` never returned it, because a universal link cannot be told from any other `https:` link. Delete the branch if you wrote one.
