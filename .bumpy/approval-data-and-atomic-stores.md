---
"@saeris/hanko": minor
---

**Breaking:** an approval now carries typed data as well as a subject, and everything that delivers one delivers the same object.

- `approve(code, subject)` is now `approve(code, { subject, data })`. `subject` still says who approved. The new optional `data` says what they approved, such as the configuration a device should take on. If you packed JSON into `subject`, move it to `data`.
- A new server option, `parseApproval: (value: unknown) => T`, validates `data` and gives it its type. A schema library's `parse` fits. It runs when approving, where a refusal throws the new `InvalidApprovalError` and leaves the code usable, and again when the device polls, where a refusal ends the grant and reports `expired_token` instead of handing over bad data. Without it, `data` is `unknown`.
- An approved `poll` resolves to `{ status, subject, data, clientId, scope }`, and `createSession` in the handlers receives `{ subject, data, clientId, scope }` in place of a bare subject: `createSession: (subject) => …` becomes `createSession: ({ subject }) => …`.
- The approval handler takes `approvalData({ request, subject, params })` to supply `data` from the submitted form. Data that `parseApproval` refuses answers 400 `invalid_request`.

**Breaking:** `lookupByUserCode` is now `lookup`, and returns only what an approval page may show: `{ userCode, clientId, scope, expiresInSeconds }`, for a pending grant, and `null` for anything else. `userCode` is the code exactly as the device shows it, dash included. Replace `grant?.status === "pending"` with a null check. `ApproveResult` no longer has a `grant`, which carried the device code. The approval `GET` returns the displayed form of the code too, and adds `expires_in`.

**Breaking:** the store interface is conditional, so that a phone and a device writing at the same moment cannot undo each other. If you wrote your own store:

- `create` returns `false`, and changes nothing, when either code is in use. The server then draws another code.
- `update(grant, expected)` writes only if the stored status is still `expected`, and returns whether it did. The check and the write must be one atomic operation, such as `UPDATE … WHERE status = $2`.
- Grants have two new fields to persist: `display_code`, and the optional `data`.
- `prune` is called before each new grant instead of after, so you do not need to call it yourself.

**Breaking:** `KvDeviceGrantStore` needs an adapter with `get` and `compareAndSet(key, expected, value, ttlSeconds)`. `set` and `delete` are gone from the interface. Workers KV has no compare-and-set, so it can no longer back a grant: use a Durable Object, Redis, or a database. `kvFromOptionsApi` existed for services without one and is removed. Grants written by an earlier version are read as unknown, so codes on screen during the upgrade have to be requested again.

**Breaking:** a grant belongs to the client that asked for it. When a device sent `client_id` to the authorization endpoint, it has to send the same one to the token endpoint: a different one is `invalid_grant` and a missing one `invalid_request`, and neither spends the grant. `DeviceAuthClient` sends it when given `clientId`. In the core this is `poll(deviceCode, { clientId })`, which can answer the new `{ status: "invalid" }`; leave `clientId` out to skip the check.

A device that is its own server can follow a grant with `poll(deviceCode)` instead of reading the store. It delivers the approval once, with its data validated, and reports denial and expiry. The README has the whole recipe.

**Breaking:** codes last 10 minutes by default instead of 15. Pass `expiresInSeconds: 900` to keep the old lifetime.

**Breaking:** `Grant` no longer takes or fires hooks. Hooks belong to the server, which fires them after the store has accepted the change. A hook that throws, or an async one that rejects, no longer fails the request: it is passed to the new `onHookError`, or logged. A second new hook, `onInvalid`, reports data that `parseApproval` refused at the poll. `onRejected` now reports refused decisions only, not reads of a grant that had already ended.

`verificationUri` is optional on the server when every `requestAuthorization` call passes its own, so a device that learns its address at runtime needs no placeholder.

Fix one approval being redeemed twice by two polls arriving together, an approval being erased when it landed during a poll, and a repeated user code taking over another device's grant.

Fix a parameter sent without a value being read as an empty string instead of as omitted.
