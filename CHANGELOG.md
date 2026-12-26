# Changelog





## 0.4.0
<sub>2026-12-26</sub>

- [#7](https://github.com/Saeris/hanko/pull/7) Thanks [@Saeris](https://github.com/Saeris)! - **Breaking:** the QR and barcode reader has moved to its own package, [`@saeris/handoku`](https://github.com/Saeris/handoku), and hanko is now only the device grant. The exported API is the same, so update your imports: `@saeris/hanko/scan` is now `@saeris/handoku`, `@saeris/hanko/scan/linear` is now `@saeris/handoku/linear`, and `@saeris/hanko/scan/worker` is now `@saeris/handoku/worker`. There is no deprecation re-export. `@saeris/hanko/approve` still takes any scanner through `QrScanner`.
- [#7](https://github.com/Saeris/hanko/pull/7) Thanks [@Saeris](https://github.com/Saeris)! - **Breaking:** the device client now stops on errors that polling cannot fix, instead of retrying until the code expires. `pollUntilAuthorized` and `DeviceAuthClient.run` can resolve to a new outcome, `{ status: "failed", error: { code, description } }`, so code that switches over every outcome or `PollState` needs a `failed` case. `eventForTokenError` returns a `FAILED` event for any code outside RFC 8628, where it used to return `AUTHORIZATION_PENDING`.
  **Breaking:** `requestDeviceAuthorization` throws when the response lacks `verification_uri` or a positive, finite `expires_in`, as it already did for the two codes. It also throws when `interval` is present but not a positive, finite number.
  Fix error responses being read as a successful sign-in. A non-2xx response never authorizes: 429 and 5xx back off and keep polling, reported through `onNetworkError`, and any other status without an RFC 8628 error fails. An empty 2xx body no longer authorizes either.
  Fix the client polling with no delay when the server omits the optional `interval`. `requestDeviceAuthorization` now fills in the 5 seconds RFC 8628 requires, and `interval` is optional on `DeviceAuthClient` and `pollUntilAuthorized` with the same default.
  Export the `PollFailure` type, the `error` of a `failed` outcome.
  Fix the default `fetch` being called in a way browsers reject, which kept the client from ever signing in there.
- [#7](https://github.com/Saeris/hanko/pull/7) Thanks [@Saeris](https://github.com/Saeris)! - **Breaking:** the request handlers are stricter. The token endpoint now requires `grant_type=urn:ietf:params:oauth:grant-type:device_code`, answering `invalid_request` when it is missing and `unsupported_grant_type` when it differs, and an empty `device_code` is `invalid_request` instead of `expired_token`. A refused approval `POST` now answers 404 `{"error":"invalid_code"}` for unknown, expired and already-decided codes alike, matching `GET`, instead of 400 with `not_found`, `expired` or `already_resolved`. Malformed bodies answer 400 `invalid_request` instead of throwing: invalid JSON, JSON that is not an object or holds arrays or objects, and non-empty bodies that are neither `application/json` nor `application/x-www-form-urlencoded`. A `null` JSON member now counts as omitted.
  These also answer 400 `invalid_request` now: a parameter given more than once, in a form, a JSON object or the approval `GET`'s query, where the last one used to win; a `client_id` over 2048 characters or a `scope` over 4096; and a body over 64 KiB, which is not read to its end. If your approval form has a field that repeats, such as a group of checkboxes, send it as one value.
  The approval endpoint answers 401 unless `authenticate` returns a non-empty string. `undefined` and `""` used to count as signed in.
- [#7](https://github.com/Saeris/hanko/pull/7) Thanks [@Saeris](https://github.com/Saeris)! - **Breaking:** an approval now carries typed data as well as a subject, and everything that delivers one delivers the same object.
  - `approve(code, subject)` is now `approve(code, { subject, data })`. `subject` still says who approved. The new optional `data` says what they approved, such as the configuration a device should take on. If you packed JSON into `subject`, move it to `data`. `approve` throws a `TypeError` unless `subject` is a non-empty string, and that is also what the old call shape gets, so JavaScript callers find out at the first approval instead of approving for nobody.
  - A new server option, `parseApproval: (value: unknown) => T`, validates `data` and gives it its type. A schema library's `parse` fits. It runs when approving, where a refusal throws the new `InvalidApprovalError` and leaves the code usable, and again when the device polls, where a refusal ends the grant and reports `expired_token` instead of handing over bad data. It may be async. Without it, `data` is `unknown`, and naming a type for it, as in `createHankoServer<Venue>({ store })`, does not compile.
  - `data` has to be JSON-serializable. It is reduced to its JSON form before it is parsed or stored, so the parser sees a `Date` as a string and `null` as `undefined`. Data with no JSON form, such as a `BigInt`, is an `InvalidApprovalError`.
  - An approved `poll` resolves to `{ status, subject, data, clientId, scope }`, and `createSession` in the handlers receives `{ subject, data, clientId, scope }` in place of a bare subject: `createSession: (subject) => …` becomes `createSession: ({ subject }) => …`.
  - The approval handler takes `approvalData({ request, subject, params })` to supply `data` from the submitted form. Data that `parseApproval` refuses answers 400 `invalid_request`.
  **Breaking:** `lookupByUserCode` is now `lookup`, and returns only what an approval page may show: `{ userCode, clientId, scope, expiresInSeconds }`, for a pending grant, and `null` for anything else. `userCode` is the code exactly as the device shows it, dash included. Replace `grant?.status === "pending"` with a null check. `ApproveResult` no longer has a `grant`, which carried the device code. The approval `GET` returns the displayed form of the code too, and adds `expires_in`.
  **Breaking:** the store interface is conditional, so that a phone and a device writing at the same moment cannot undo each other. If you wrote your own store:
  - `create` returns `false`, and changes nothing, when either code is in use. The server then draws another code.
  - `update(grant, expected)` writes only if the stored status is still `expected`, and returns whether it did. The check and the write must be one atomic operation, such as `UPDATE … WHERE status = $2`.
  - `update` should keep the higher `interval` and the later `lastPolledAt`, so that overlapping polls cannot undo a `slow_down`. In SQL, `interval = GREATEST(interval, $3)`.
  - An unset field may read back as `null`.
  - Grants have two new fields to persist: `display_code`, and the optional `data`.
  - `prune` is called before each new grant instead of after, so you do not need to call it yourself.
  **Breaking:** `KvDeviceGrantStore` needs an adapter with `get` and `compareAndSet(key, expected, value, ttlSeconds)`. `set` and `delete` are gone from the interface. `get` must see every confirmed write, and automatic retries must be off for `compareAndSet`; the adapter's docs say why. On a service that never expires keys, a user code is given out again once its grant is over. Workers KV has no compare-and-set, so it can no longer back a grant: use a Durable Object, Redis, or a database. `kvFromOptionsApi` existed for services without one and is removed. Grants written by an earlier version are read as unknown, so codes on screen during the upgrade have to be requested again.
  **Breaking:** a grant belongs to the client that asked for it. When a device sent `client_id` to the authorization endpoint, it has to send the same one to the token endpoint: a different one is `invalid_grant` and a missing one `invalid_request`, and neither spends the grant. `DeviceAuthClient` sends it when given `clientId`. In the core this is `poll(deviceCode, { clientId })`, which can answer the new `{ status: "invalid" }`; leave `clientId` out to skip the check.
  A new method, `peek(deviceCode)`, returns `{ status, userCode, clientId, scope, expiresInSeconds, interval }` without collecting the approval or counting as a poll, and `null` for an unknown code. Use it when a device's page reloads and has to know whether its code is still good. Keep it on the device's side.
  **Breaking:** the server refuses a `userCode.alphabet` with anything but A-Z and 0-9 in it, or with a character twice, and a `userCode.length` that is not a whole number. Codes from other alphabets could be matched by typing nothing.
  A device that is its own server can follow a grant with `poll(deviceCode)` instead of reading the store. It delivers the approval once, with its data validated, and reports denial and expiry. The README has the whole recipe.
  **Breaking:** codes last 10 minutes by default instead of 15. Pass `expiresInSeconds: 900` to keep the old lifetime.
  **Breaking:** `Grant` no longer takes or fires hooks. Hooks belong to the server, which fires them after the store has accepted the change. A hook that throws, or an async one that rejects, no longer fails the request: it is passed to the new `onHookError`, or logged. An `onHookError` that fails is ignored. `Grant.subject` throws for a stored approval with no subject instead of returning an empty string. A second new hook, `onInvalid`, reports data that `parseApproval` refused at the poll. `onRejected` now reports refused decisions only, not reads of a grant that had already ended.
  `verificationUri` is optional on the server when every `requestAuthorization` call passes its own, so a device that learns its address at runtime needs no placeholder.
  Fix one approval being redeemed twice by two polls arriving together, an approval being erased when it landed during a poll, and a repeated user code taking over another device's grant.
  Fix a parameter sent without a value being read as an empty string instead of as omitted.
- [#7](https://github.com/Saeris/hanko/pull/7) Thanks [@Saeris](https://github.com/Saeris)! - **Breaking:** `rateLimit` is required by `createApprovalHandler` and `createHandlers`, and is called as `rateLimit({ request, subject })` instead of `rateLimit(request, userCode)`. Count per `subject`, the signed-in approver. Counting per code, as the old arguments invited, never limits anyone who is guessing, because each guess is a different code. Pass `rateLimit: false` if something in front of the endpoint already limits it. If you call the core directly, limiting `lookup`, `approve` and `deny` is still yours to do.
  **Breaking:** a request can no longer change the verification link. `createAuthorizationHandler` used to build it from `X-Forwarded-Host`, which any caller can send; it now uses the server's `verificationUri`. `trustForwardedHost` and `verificationPath` are removed. If your public address is only known per request, behind a proxy or tunnel that overwrites the forwarded headers, opt in with the new `forwardedOrigin` helper: ``verificationUri: (request) => `${forwardedOrigin(request)}/link` ``. It keeps the request's own scheme when the proxy sends no `X-Forwarded-Proto`. `createAuthorizationHandler` and `createHandlers` throw when neither they nor the server have a `verificationUri`, instead of failing every request.
  A new handler option, `describeClient(clientId)`, returns `{ name, uri, logoUri }` for the approval page to show who is asking. The approval `GET` sends them as `client_name`, `client_uri` and `logo_uri`, and `ResolvedGrant` in `@saeris/hanko/approve` has `client` and `expiresInSeconds` for them.
- [#7](https://github.com/Saeris/hanko/pull/7) Thanks [@Saeris](https://github.com/Saeris)! - Fix the package failing to resolve in a consumer's dev server. The exports map had a `development` condition pointing at source files that are not published, and Vite and webpack turn that condition on by themselves. It is now named `@saeris/hanko-source`, which nothing turns on unless you do. Remove any alias or `resolve.conditions` override you added to work around this.
- [#7](https://github.com/Saeris/hanko/pull/7) Thanks [@Saeris](https://github.com/Saeris)! - Fix the device client giving up when the wall clock jumps, as it does on a Raspberry Pi when NTP first syncs. `DeviceAuthClient` now times its deadline with a monotonic clock. `context.deadline` is still close to epoch milliseconds, but compare it with `performance.timeOrigin + performance.now()` rather than `Date.now()`. For the same protection in a server that is a single process, pass `now: () => performance.timeOrigin + performance.now()` to it.
  **Breaking:** `DeviceAuthClient` and `pollUntilAuthorized` throw a `RangeError` for an `interval` or `expiresIn` that is zero, negative or not finite. Such an interval polled without any delay, and such a lifetime either ended at once or never did. Any other interval is accepted, and the wait it causes is bounded: at least one second, and never past the moment the code expires. So a very long interval now ends in `expired` on time.
  Fix a request that never settles keeping the flow open for good. Each poll is given up after 30 seconds, or when the code expires if that is sooner, and counts as a network error.
  Fix `requestDeviceAuthorization` hanging for good when the server never answers, which left the device with nothing on its screen. It now gives up after 30 seconds, or the `timeoutSeconds` you pass, and takes a `signal` to stop it sooner. A timeout rejects with the new `RequestTimeoutError`, so you can retry that and not a refusal. A poll that times out hands the same error to `onNetworkError`.
  Fix the backoff after a network error shortening an interval of more than 60 seconds, and staying in force after the server was reachable again. `PollContext` has a new field, `serverIntervalSeconds`, which code that builds one for `pollContextTransition` has to supply.
  Fix a hook that throws or rejects ending the flow, which could lose the tokens of a sign-in that had just worked. `PollHooks` and `ApprovalHooks` have a new `onHookError`, and log to the console without one.
  Fix `ApprovalClient` accepting a slow challenge for one code as the answer for another, when the user went back and entered a second code in between. The choices of `tripletChallenge` are now written like the code on the screen, dash included.
  **Breaking:** `LinkSource` no longer includes `app-link`. `parseApprovalLink` never returned it, because a universal link cannot be told from any other `https:` link. Delete the branch if you wrote one.

## 0.3.1
<sub>2026-11-30</sub>

- [#4](https://github.com/Saeris/hanko/pull/4) Thanks [@Saeris](https://github.com/Saeris)! - Upgrade the toolchain to `@saeris/configs` 1.7, Vite+ 1.8 and Yarn 4.19, and apply the new lint rules. No behaviour change.

## 0.3.0
<sub>2026-09-15</sub>

- Read UPC and EAN barcodes.
- Read UPC-E, the compressed six-digit form found on bottle necks and small
  cans. Opt in via `formats` — see the README for why it is not on by default.
-  *(patch)* - Name what a GTIN prefix is allocated for.
-  *(patch)* - Benchmark the linear decoder, and sample more rows.
-  *(patch)* - Tune the linear decoder against the corpus.

## 0.2.1
<sub>2026-09-02</sub>

- Refresh the README, and give the example real navigation.

## 0.2.0
<sub>2026-09-02</sub>

- Add a zero-dependency QR decoder, and scan with it.
  The library previously delegated scanning to a third-party dependency. It now
  ships its own decoder: pixels in, string out, no camera and no DOM, so the same
  code runs in a browser, on a worker, on a server, or in a test.
  Recognition is measured against the 718-image BoofCV benchmark, where it reads
  **74.4%**. Published results on the same corpus are BoofCV 60.69%, ZBar 38.95%,
  ZXing 31.87% and jsQR 24.8%.
  - `@saeris/hanko/scan` — `createQrDecoder` for a synchronous decode, and
    `createProgressiveScanner` for a camera, which spreads the retry ladder
    across frames rather than cramming it into one.
  - `@saeris/hanko/scan/worker` — `serveDecoder`, to run a decode off the main
    thread. A viewfinder needs this: the ladder deliberately outruns its own time
    budget, so a synchronous decode stalls the preview on exactly the frames
    someone is lining up.
  Reed-Solomon correction also accepts erasures — damage whose position is known
  but whose value is not — which is worth double the capacity when the imaging
  layer can say where the damage is.
