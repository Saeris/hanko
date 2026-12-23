---
"@saeris/hanko": minor
---

**Breaking:** the device client now stops on errors that polling cannot fix, instead of retrying until the code expires. `pollUntilAuthorized` and `DeviceAuthClient.run` can resolve to a new outcome, `{ status: "failed", error: { code, description } }`, so code that switches over every outcome or `PollState` needs a `failed` case. `eventForTokenError` returns a `FAILED` event for any code outside RFC 8628, where it used to return `AUTHORIZATION_PENDING`.

**Breaking:** `requestDeviceAuthorization` throws when the response lacks `verification_uri` or a positive, finite `expires_in`, as it already did for the two codes. It also throws when `interval` is present but not a positive, finite number.

Fix error responses being read as a successful sign-in. A non-2xx response never authorizes: 429 and 5xx back off and keep polling, reported through `onNetworkError`, and any other status without an RFC 8628 error fails. An empty 2xx body no longer authorizes either.

Fix the client polling with no delay when the server omits the optional `interval`. `requestDeviceAuthorization` now fills in the 5 seconds RFC 8628 requires, and `interval` is optional on `DeviceAuthClient` and `pollUntilAuthorized` with the same default.

Export the `PollFailure` type, the `error` of a `failed` outcome.

Fix the default `fetch` being called in a way browsers reject, which kept the client from ever signing in there.
