# hanko Astro demo

The whole flow across three devices: a screen that cannot be typed into, a
phone that approves it, and an API in between.

## Just on this machine

```sh
yarn demo
```

Open <http://localhost:4321>. Two browser windows are enough to walk the flow —
one on `/tv`, one on `/link` — and the typed-code path works fully.

That builds the library first. The example imports `@saeris/hanko` by package name. `yarn demo` serves it from the library's source, through the `@saeris/hanko-source` export condition that `astro.config.mjs` turns on for the dev server, so an edit to the library shows up without a rebuild. `astro build` leaves the condition off and uses the built package, the way your app will.

## With a real phone

The phone needs **HTTPS**, not just network access. Two hard reasons:

- `getUserMedia` — the camera, for scanning — requires a secure context.
  `localhost` is exempt; `http://192.168.x.x` is **not**, so the camera never
  opens and the failure is silent.
- Universal links and PWA install both require HTTPS.

### Option A — ngrok (recommended on Windows)

A publicly-trusted certificate, so **nothing needs installing on the phone**.

[Portless][portless] is a dev dependency of this example, so `yarn install`
covers it — no global install. You do need the ngrok binary and a free account:

```sh
# once, if you do not already have it
choco install ngrok        # or: brew install ngrok
ngrok config add-authtoken <token>
```

Then one command:

```sh
yarn demo:share
```

It prints a QR of the tunnel URL, the way `expo start` does — scan it and the
phone opens the demo. The URL is discovered from ngrok's local API, so nothing
has to be copied or configured. Free ngrok assigns a new URL on every restart;
that no longer matters either.

**Open `/tv` on the same tunnel URL, not on `localhost`.** Both devices have to
come through the same origin: a grant created on `localhost` produces a QR the
phone cannot reach, and a code the phone's requests will never find. Opening
`/tv` on a local URL now says so instead of rendering a code that cannot
work.

Two things worth knowing: the tunnel is public while it runs, and free ngrok
interstitials a browser warning page on first visit. Tap through it once on the
phone.

**If it says authentication is not configured**, check for orphaned agents
before touching your token. Free ngrok allows three simultaneous sessions, and
a Ctrl+C that does not fully clean up leaves one holding a slot. The fourth
attempt fails with `ERR_NGROK_108`, which Portless surfaces as an
authentication error rather than a session-limit one:

```sh
# Windows
powershell -Command "Get-Process ngrok | Stop-Process -Force"

# macOS / Linux
pkill ngrok
```

### Option B — Portless LAN mode (macOS and Linux only)

Run from `examples/astro`, so the local `portless` binary is on the path:

```sh
yarn portless proxy start --lan
yarn portless run --name hanko astro dev
```

Serves at `https://hanko.local`, reachable from any device on the WiFi. The QR
picks that host up on its own — no environment variable.

**This does not work on Windows.** LAN mode publishes over mDNS, and Portless
implements publishing only via `dns-sd` (macOS) and `avahi-publish-address`
(Linux). Having Bonjour installed does not help — the Windows build has no
publisher and refuses to start:

```
Error: LAN mode requires mDNS publishing, which is not supported on this platform.
```

#### Trusting the certificate on the phone

LAN mode uses Portless's own CA, which other devices do not know about. An
untrusted certificate blocks the camera, so the phone needs the CA installed
once.

The CA lives in Portless's state directory — `portless doctor` prints the path,
typically:

| Platform      | Path                              |
| ------------- | --------------------------------- |
| macOS / Linux | `~/.portless/ca.pem`              |
| Windows       | `C:\Users\<you>\.portless\ca.pem` |

Copy `ca.pem` (**not** `ca-key.pem` — that is the private key and must never
leave the machine) to the phone by AirDrop, email, or a download link.

**iOS** takes two separate steps, and skipping the second is the usual reason
this appears not to work:

1. Open the file — iOS offers to install a profile.
2. Settings → General → VPN & Device Management → install it.
3. Settings → General → About → **Certificate Trust Settings** → enable full
   trust for `portless Local CA`.

Step 3 is a different screen from step 2. Without it the certificate is
installed but not trusted, and the camera still refuses.

**Android:** Settings → Security → Encryption & credentials → Install a
certificate → CA certificate. Android warns loudly about user-installed CAs;
that warning is accurate and worth removing the certificate afterwards.

#### Reaching it by name, not by IP

The certificate covers `localhost`, `*.localhost`, and `*.local` — so
`hanko.local` validates and `192.168.x.x` does **not**. The phone has to
resolve the hostname. iOS resolves `.local` natively; Android is less reliable
and may need the URL opened from a QR rather than typed.

## Walking the flow

1. **Phone:** open `/signin` and find your ATProto handle. It resolves against
   the public API and carries the DID — not the handle — as the identity the
   other device inherits. The handle is kept only to show who is signed in.
2. **Second screen:** open `/tv` — a browser tab, a Pi, a Fire Stick. **Use the
   same tunnel URL**, not `localhost`. It shows a code and a QR and polls.
3. **Phone:** the approval screen opens a camera first. Point it at the QR, or
   tap "enter the code instead".
4. **Phone:** check that the device named is the one you are signing in, and that the code matches the one on its screen, then approve or deny.
5. **Second screen:** its next poll picks up the decision and the whole panel
   becomes an outcome — the code and QR are stale by then.
6. **Phone:** you land on `/account`, where the new device appears as a row
   alongside the phone itself. Revoke either and its next request stops
   resolving.

Reloading `/tv` keeps the same code — the grant is bound to that browser, so a
refresh does not invalidate a code someone is halfway through typing. The cookie behind that holds the device code and nothing else. The page asks the server about it with `peek`, which does not collect the approval. A page that looked up a user code from the cookie instead would tell anyone who can write a cookie which codes are live.

## Why there is no "type the code again" step

RFC 8628 §3.3.1 says what the approval screen is for:

> The server SHOULD display the `user_code` to the user and ask them to verify
> that it matches the `user_code` being displayed on the device to confirm they
> are authorizing the correct device.

The mitigation is a **visual comparison between two physically separate
screens**, followed by approve or deny. It is not a memory test. An earlier
version of this demo made you re-type the code you had just typed, which proved
nothing and is friction Plex, Steam and Discord all avoid.

So the approval screen shows which client is asking and the code to check against that device, warns you to approve only a sign-in you started yourself, and offers two buttons of the same size. The name comes from `describeClient` on the server, not from the device, because a device can call itself anything.

The comparison only helps someone who has the real device in front of them. It does not stop an attacker who sends their own code and talks a user through approving it; the [security section][security] of the main README covers what does.

`hanko` still ships `codeEntryChallenge` and `tripletChallenge` for hosts that want to slow the user down before a riskier action. They run entirely in the browser and the server never hears the result, so they are a prompt to look, not proof that anyone did. The demo does not use them, because the RFC does not ask for them here.

## The device list

`/account` is a protected route showing every device signed in to the account —
the half a device-flow demo usually leaves out. Approving a device is only half
a trust decision; the other half is seeing what you approved and taking it back.
Steam and Discord both ship this screen.

Revocation is real rather than cosmetic: the session store is the authority, so
a revoked device's next request simply stops resolving. The list updates in
place over Server-Sent Events, so approving on a phone visibly adds a row.

SSE rather than a WebSocket because the channel only ever flows server →
browser, it reconnects on its own, and it rides plain HTTP — so it works
through a tunnel with no upgrade negotiation.

Every transition is logged in the terminal running the dev server, so the flow
can be followed across three devices without attaching a debugger to any.

## The surfaces

| Route      | Device                | What it does                                  |
| ---------- | --------------------- | --------------------------------------------- |
| `/`        | either                | the map, and whether this URL reaches a phone |
| `/tv`      | the screen signing in | shows the code and QR, polls for approval     |
| `/link`    | your phone            | scans or accepts a code, confirms, approves   |
| `/signin`  | your phone            | resolves an ATProto handle to a DID           |
| `/account` | your phone            | signed-in devices, revoke, sign out           |

`/tv` polls with `DeviceAuthClient` from `@saeris/hanko/client`, so the pacing, the backing off and the decision about when to give up are the library's, and the page only says what each outcome looks like.

The phone surfaces carry a bottom nav bar; `/tv` does not, since it has no
pointer or keyboard to operate one. Signing in there stays on that screen and says who signed in, standing in for the content a real one would show.

## What this demo takes shortcuts on

- **`MemoryDeviceGrantStore`** dies with the process and is not shared between instances. That is right for one Node process and wrong for several: there, use your database or a `KvDeviceGrantStore` over something with an atomic compare-and-set, such as Redis or a Durable Object. Cloudflare Workers KV has no such operation and will not work.
- **In-memory rate limiting.** Ten requests per minute per signed-in approver, and approving a device takes two. Counts are per instance, so a real deployment with several needs a shared limiter. `/api/device/authorize` has no limit here at all, and yours should: it takes no sign-in, and every call stores a grant.
- **`checkOrigin: false`.** Astro rejects form-encoded POSTs whose `Origin`
  does not match, which is right for browser forms and wrong for the device
  endpoints — a Fire Stick sends no `Origin`, and the RFC requires form
  encoding. Every route that acts for whoever is signed in checks `Origin` itself instead, through `sameOrigin`: `/api/link`, `/api/sessions`, `/signin` and `/signout`. A production app is safer keeping the check on and exempting only the two device routes, since a new route is then covered without anyone remembering to.
- **The public address is worked out per request.** `Origin` is compared with `PUBLIC_ORIGIN` when that is set, and otherwise with the address Astro reports. Astro believes a proxy's headers only for the hosts in `security.allowedDomains`, which lists the ones Portless and ngrok use. Behind any other proxy or tunnel, set `PUBLIC_ORIGIN`, or approving answers `invalid_origin`. The link in the QR still follows the forwarded headers, so that one server works on a tunnel and a LAN at once.
- **Placeholder app IDs** in the association files. Replace them with a real
  `<TEAM_ID>.<BUNDLE_ID>` and Play-signed fingerprint and the same QR opens a
  native app instead of this page — no change to the payload.
- **Sign-in resolves a real handle but fakes the session.** `/signin` calls the
  public ATProto API for typeahead and handle resolution, so the DID it carries
  is genuinely yours — but it never proves you own it. A real app runs the
  ATProto OAuth flow against your PDS; this one just sets a cookie, which is
  enough to exercise the hand-off honestly without making the demo about OAuth.
- **The grant is bound to a cookie**, so reloading `/tv` keeps the same code.
  A real deployment would key it to whatever identifies the screen — a device
  registration, a kiosk id — rather than a browser cookie.
- **Sessions live in memory**, so they die with the process and are not shared
  between instances. Revocation is genuinely enforced, but only within one
  server; put them in the same store as the grants for anything real.
- **The QR scanner is [`@saeris/handoku`][handoku]**, not the native `BarcodeDetector` — that API is a WICG incubation Safari has never shipped, so on an iPhone it decodes nothing. handoku decodes in a worker and is imported dynamically, so only a page that opens a camera pays for it.

[portless]: https://github.com/vercel-labs/portless
[handoku]: https://github.com/Saeris/handoku
[security]: ../../README.md#-what-it-protects-and-what-it-does-not
