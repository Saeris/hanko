<div align="center">

# 💮 hanko「判子」

[![CI status][ci_badge]][ci] [![npm][npm_badge]][npm] [![License][license_badge]][license]

QR-assisted device sign-in for screens without a keyboard.

</div>

---

**判子** (_hanko_) is the personal seal used in Japan in place of a signature —
pressed once to authorize something on your behalf. Which is the whole flow: a
TV asks, you approve it from your phone, the TV is signed in.

## 🎯 What it does

An implementation of [RFC 8628][rfc], the OAuth 2.0 Device Authorization Grant
— the flow behind Plex and Steam's TV sign-in, and Discord's device
authorization. A device that is awkward to type on shows a short code and a QR;
the user authorizes on a phone they are already signed in on; the device polls
until it hears back.

```mermaid
sequenceDiagram
    participant TV as 📺 Device
    participant API as ⚙️ Your API
    participant Phone as 📱 Phone

    TV->>API: POST /device/authorize
    API-->>TV: user_code, device_code, verification_uri
    Note over TV: shows WDJB-MJHT<br/>and a QR of the link

    loop until approved or expired
        TV->>API: POST /device/token
        API-->>TV: authorization_pending
    end

    Phone->>Phone: scans the QR
    Phone->>API: POST /link (approve)
    API-->>Phone: approved

    TV->>API: POST /device/token
    API-->>TV: access_token
```

Three entry points, one per device in the flow, and one for drawing the QR. No UI components for any of
them — state and lifecycle hooks instead, so React, Vue, Svelte, Solid, Angular
and React Native each bind it with their own conventions.

| Entry                         | Runs on                | Gives you                                  |
| ----------------------------- | ---------------------- | ------------------------------------------ |
| `@saeris/hanko` + `/handlers` | your API               | grant lifecycle, `Request`→`Response` glue |
| `@saeris/hanko/client`        | the device signing in  | poll loop                                  |
| `@saeris/hanko/qr`            | whatever draws the QR  | the link as an SVG                         |
| `@saeris/hanko/approve`       | the device granting it | approval state, link parsing, challenges   |

## 📷 Reading codes

`@saeris/hanko/approve` does not read QR codes itself. Its `ApprovalClient` takes any scanner matching `QrScanner`, a single `detect` method that turns a camera frame into an array of `{ rawValue }`. The recommended one is [`@saeris/handoku`][handoku] (判読, "to decipher"), a dependency-free QR reader that runs in a worker.

Give handoku a worker to decode in:

```ts
// decoder.worker.ts
import { serveDecoder } from "@saeris/handoku/worker";

// A worker has no preview to block, so give it far more than the 120ms default.
serveDecoder(self, { timeBudgetMs: 1000 });
```

Then adapt it to `QrScanner`. handoku resolves a single symbol or `null`, and takes a greyscale `{ data, width, height }` image:

```ts
import { createWorkerScanner, type GrayImage } from "@saeris/handoku";
import { ApprovalClient, type QrScanner } from "@saeris/hanko/approve";

const worker = createWorkerScanner(
  new Worker(new URL("./decoder.worker.ts", import.meta.url), {
    type: "module"
  })
);

const scanner: QrScanner = {
  detect: async (frame) => {
    // hanko passes the frame through untouched, so this is whatever you give `client.scan`.
    const symbol = await worker.scan(frame as GrayImage);
    return symbol ? [{ rawValue: symbol.value }] : [];
  }
};

const client = new ApprovalClient({ scanner, resolve, submit });
```

`resolve` and `submit` are your own calls to your API. Call `client.startScanning()`, then `client.scan(frame)` once per camera frame until it returns a code, and `worker.close()` when you are done. A scan rejects if the worker fails or stops answering, so catch that and offer typing the code instead. Grabbing frames from the camera is your application's job; the [Astro example](examples/astro) has a small helper for it.

## 🏗️ How it works

hanko owns the **grant lifecycle** and nothing else. It never mints sessions or
touches your user table: it tells you a grant was approved, by whom and for what, and
issuing a token from that is your application's decision.

```mermaid
flowchart LR
    subgraph device["📺 Device"]
        client["@saeris/hanko/client"]
    end

    subgraph api["⚙️ Your API"]
        server["@saeris/hanko + /handlers"]
        store[("DeviceGrantStore")]
        server <--> store
    end

    subgraph phone["📱 Phone"]
        approve["@saeris/hanko/approve"]
        scan["your QrScanner<br/>e.g. @saeris/handoku"]
        approve --> scan
    end

    client -->|authorize, then poll| server
    approve -->|approve| server
```

### Decisions worth knowing

- **Zero runtime dependencies.** The grant lifecycle is the product; rendering a
  QR is a different class of problem, so it sits behind `@saeris/hanko/qr` and
  defers to [`etiket`][etiket] as an optional peer. Reading one is left to the
  scanner you inject, such as [`@saeris/handoku`][handoku].
- **WinterTC primitives only.** `Request`, `Response`, `crypto.getRandomValues` —
  so one build runs on Node, Deno, Bun, Cloudflare Workers and in a browser,
  with no adapter per runtime.
- **A short code is a small keyspace.** That is the deliberate trade for readability, and [RFC 8628 §5.1][rfc-guessing] recommends limiting attempts to make up for it. hanko does not count them for you, because that takes storage shared by all your instances, but the approval handler will not start until you pass `rateLimit` or say `false`.
- **Approval is two steps, not one.** Scanning a code that says "approve this" and approving it are separate, because a QR is a link anyone can point a camera at. `/approve` will not submit until your confirmation step passes. That step is a prompt to look, and it runs on the phone: [your server never hears about it](#-what-it-protects-and-what-it-does-not).
- **The store is four methods.** `create`, `findByDeviceCode`, `findByUserCode` and `update`, plus an optional `prune` — small enough that an adapter for your database is a short file. [Two of them are conditional](#-choosing-a-store), which is what stops a phone and a device from undoing each other.

## 📦 Install

```sh
yarn add @saeris/hanko
```

Add `etiket` only if you render the device screen:

```sh
yarn add etiket
```

Add [`@saeris/handoku`][handoku] only if the approving device scans in-app:

```sh
yarn add @saeris/handoku
```

Codes follow the spec's worked example: 8 characters from a 20-consonant
alphabet, shown as `WDJB-MJHT`. No vowels, so a code cannot spell a word; no
digits, so there is no `0`/`O` or `1`/`l`/`I` to misread.

## 🧩 Using it

A server with one known address, using the handlers:

```ts
import { createHankoServer } from "@saeris/hanko";
import { createHandlers } from "@saeris/hanko/handlers";

const hanko = createHankoServer({
  store,
  verificationUri: "https://example.com/link"
});

export const { authorize, token, approval } = createHandlers({
  server: hanko,
  // Whoever is signed in on the phone. The device becomes them.
  authenticate: async (request) => (await getSession(request))?.userId ?? null,
  // Called when a code is looked up and again when it is decided, so an ordinary approval spends two.
  rateLimit: async ({ subject }) => limiter.allow(subject),
  // What the approval page calls the client. Your record of it, not its own word.
  describeClient: async (clientId) => clients.find(clientId),
  createSession: async ({ subject }) => ({
    access_token: await issueToken(subject),
    token_type: "Bearer"
  })
});
```

`authorize` and `token` are for the device, `approval` is for the phone. Each takes a `Request` and returns a `Response`, so mount them wherever your framework keeps its routes.

An error thrown by a function you pass in is not caught. It rejects the handler, and your framework answers for it. For `authenticate`, `rateLimit`, `describeClient` and `approvalData` that costs nothing but the request, because nothing has been decided yet. **`createSession` is different: the approval is already spent when it runs.** If it throws, the device's next poll says the code expired and the user has to start again, so keep it to work that is unlikely to fail, and retry inside it.

A device page that can be reloaded should not start a new sign-in each time. Keep the `device_code` where only that device can present it, and ask `hanko.peek(deviceCode)`, which returns the state, the code to show and the time left without collecting anything. It is for the device's own side: never answer the approver from it.

### Approving more than an identity

`subject` says who approved. When the device also needs to know _what_ they approved — which venue it belongs to, which profile it should load — send that as `data`, and give the server a parser for it. The parser sets the type everywhere the data comes out, and a schema library's `parse` fits as it is:

```ts
import { createHankoServer } from "@saeris/hanko";
import * as v from "valibot";

const Venue = v.object({ venueId: v.string() });

const hanko = createHankoServer({
  store,
  verificationUri: "https://example.com/link",
  parseApproval: (value) => v.parse(Venue, value)
});

await hanko.approve(userCode, { subject: user.id, data: { venueId } });

const result = await hanko.poll(deviceCode);
if (result.status === "approved") result.data.venueId; // string
```

Data the parser refuses throws `InvalidApprovalError` and leaves the code usable. The parser may be async. It runs again when the device polls, so it should give the same answer for the same value.

The data has to be JSON-serializable. `approve` reduces it to its JSON form before anything else, so the parser sees what the device will get, whichever store you use: a `Date` is already a string, and `null` counts as no data. With the handlers, build it in `approvalData({ request, subject, params })`, and check there that `subject` may grant what they picked.

### When the device is the server

A kiosk or a sign on a local network can be its own authorization server: it shows the code, serves the approval page, and collects the approval in the same process. Nothing else is needed, and the memory store is the right one.

```ts
import { hostname } from "node:os";
import { createHankoServer } from "@saeris/hanko";
import { MemoryDeviceGrantStore } from "@saeris/hanko/stores/memory";

const hanko = createHankoServer({
  store: new MemoryDeviceGrantStore(),
  // Its own name, never the `Host` a request happened to carry.
  verificationUri: `http://${hostname()}.local:3000/link`,
  // A Raspberry Pi has no battery-backed clock, so wall time jumps when NTP first syncs.
  now: () => performance.timeOrigin + performance.now(),
  parseApproval: (value) => v.parse(Venue, value)
});

const signIn = async () => {
  const grant = await hanko.requestAuthorization();
  show(grant.user_code, grant.verification_uri_complete);

  let { interval } = grant;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000));
    // No `clientId`: the caller is the client, so there is nobody to check.
    const result = await hanko.poll(grant.device_code);
    if (result.status === "slow_down") interval = result.interval;
    else if (result.status !== "pending") return result;
  }
};
```

- **Poll; do not read the store.** `poll` validates the data, and reports a denial or an expiry too. Several codes can be pending at once, and each is followed by its own `device_code`.
- **Save what you collect before anything else.** `poll` spends the approval as it hands it over, before your device has written it down. If saving fails, the approval is gone and polling again says the code expired. Write it to disk first, then act on it, and when the write fails, say so on the screen and start again with a new code.
- **When one of several screens is paired, `deny` the rest.** If the device shows a code in several places, or replaced one that is still live, the others stay approvable until they expire, and a second approval would overwrite the first.
- **Address:** if it is only known later, leave `verificationUri` off the server and pass it to `requestAuthorization({ verificationUri })`.
- **What the approval page should say:** there is no third-party client to describe, so describe the device. Use a stable name that is also printed on its screen, such as "Taproom sign 2", and say what approving changes: "This sign will show the menu for The Copper Still". A name the user can check against the thing in front of them is worth more than a product name.
- **Write your own routes.** The approval handler needs a signed-in user, and answers in a fixed shape. Here nobody is signed in: being on the network and reading the code off the screen is the whole check. The sketch below calls the core instead.
- **Limiting still applies, and is yours to do.** Anyone on the network can reach the page. There is no signed-in user to count per, so count per client address, and put a cap on all of them together, since one machine can hold many addresses. Ten attempts a minute per address and sixty overall leave plenty of room for people and none for guessing.
- **Plain HTTP is readable** by anyone on the same network, session cookies and codes included. RFC 8628 requires TLS for the device's requests. In-process ones never cross the network, but the phone's do, so do not send anything over them that you would mind a stranger in the building having.

The routes, over the core:

```ts
// `address` comes from the socket. A header would let the caller pick it.
const handleLink = async (
  request: Request,
  address: string
): Promise<Response> => {
  if (!perAddress.allow(address) || !overall.allow("all")) {
    return new Response("Too many attempts. Wait a minute.", { status: 429 });
  }

  if (request.method === "GET") {
    const code = new URL(request.url).searchParams.get("user_code") ?? "";
    const pending = await hanko.lookup(code);
    // The page shows `pending.userCode` to compare with the screen, and a form for the venue.
    return pending
      ? html(approvalPage(pending))
      : html(codeEntryPage(), { status: 404 });
  }

  // The device's own address, as configured. Another site must not be able to post here.
  if (request.headers.get("origin") !== deviceOrigin) {
    return new Response("Forbidden", { status: 403 });
  }
  const form = await request.formData();
  const code = String(form.get("user_code") ?? "");
  if (form.get("approved") !== "true") {
    await hanko.deny(code);
    return html(donePage("Nothing was changed."));
  }
  try {
    const result = await hanko.approve(code, {
      // Nobody signed in, so say where it came from. It must not be empty.
      subject: `lan:${address}`,
      data: { venueId: form.get("venue_id") }
    });
    return result.ok
      ? html(donePage("The sign is updating."))
      : html(codeEntryPage(), { status: 404 });
  } catch (error) {
    if (!(error instanceof InvalidApprovalError)) throw error;
    return html(codeEntryPage("Pick a venue."), { status: 400 });
  }
};
```

`html`, the pages, `deviceOrigin` and the two limiters are yours. Send `Content-Security-Policy: frame-ancestors 'none'` with the pages.

### Behind a proxy or a tunnel

The link in the QR comes from `verificationUri`, so no request can change it. A dev stack, a preview deployment or a tunnel does not know its address until a request arrives. For those, build it per request:

```ts
import {
  createAuthorizationHandler,
  forwardedOrigin
} from "@saeris/hanko/handlers";

const authorize = createAuthorizationHandler({
  server: hanko,
  verificationUri: (request) => `${forwardedOrigin(request)}/link`
});
```

`forwardedOrigin` reads `X-Forwarded-Host` and `X-Forwarded-Proto`. Anyone can send those, so only use it when every request passes through a proxy that overwrites them. Otherwise a stranger chooses where your QR leads. A proxy that adds TLS has to send `X-Forwarded-Proto`, because without it the scheme is taken from the request.

## 💾 Choosing a store

| Your deployment                      | Store                                                         |
| ------------------------------------ | ------------------------------------------------------------- |
| One process, such as a kiosk or a Pi | `MemoryDeviceGrantStore`. Pending codes end with the process. |
| Several instances, or serverless     | `KvDeviceGrantStore` over Redis or a Durable Object           |
| You already have a database          | Your own, against `DeviceGrantStore`                          |

The phone and the device write the same grant from different requests, so writes are conditional. `create` returns `false` when either code is taken. `update(grant, expected)` writes only while the stored status is still `expected`, and returns whether it did. In SQL that is `UPDATE … WHERE device_code = $1 AND status = $2`. The check and the write have to be one operation, or one approval can sign in two devices. Keep the higher `interval` and the later `lastPolledAt` when you write, so that overlapping polls cannot undo a `slow_down`.

Two things are easy to get wrong with a remote service. Reads have to see every confirmed write, so do not read grants from a replica that lags. And the client must not retry a conditional write by itself: when a write is applied but its reply is lost, the retry finds the new value and reports a refusal. An approval is delivered at most once, so a lost reply can cost one, but never repeats it.

**Cloudflare Workers KV is not supported.** It is eventually consistent and has no compare-and-set, so it cannot keep that promise. On Workers, use a Durable Object or D1.

## 🔒 What it protects, and what it does not

hanko makes sure that:

- an approval is delivered once, and only to the client that asked for it if that client sent a `client_id`, and never lost to two requests arriving together;
- looking a code up never reveals the device's own secret, and a wrong, spent or expired code all get the same answer from the handlers;
- no request can change where the QR leads, unless you opt in;
- codes stop working after ten minutes by default.

It cannot tell who is looking at the screen. **An attacker can start a sign-in on their own device and send the code to your user.** If the user approves, the attacker is signed in as them. This is the known weakness of the whole flow, and [RFC 10027][rfc-cross-device] is about little else. The confirmation challenges do not stop it, since the attacker can send whatever the user is asked for, and your server is never told whether one passed.

What is left for you:

- **Limit attempts.** The approval handler asks for a limiter; count per signed-in user. This matters more than hiding answers: how long a request takes can still differ a little between a code that just expired and one that never existed. The polling interval is no substitute, since it paces honest devices and polls that arrive together can all get through. If you call `lookup`, `approve` or `deny` yourself, limit those too. Limit `/device/authorize` per address as well: it needs no sign-in, and every call stores a grant.
- **Show who is asking, and the code.** The approval `GET` returns both. Put the client's name where it will be read, next to a warning to approve only a sign-in they started, and make Deny as easy to find as Approve.
- **Check where they are, if you can.** RFC 10027 §6.2.1.5 says to always add a mitigation such as proximity, or to allow only devices registered beforehand, and not to use this flow for anything sensitive or high-value. Only you know what "nearby" or "registered" means, so there is no option for it: check in your own route, before calling `approve()` or passing the request to the approval handler.
- **Protect the approval `POST` against other sites** if your session is a cookie. Compare `Origin` with your own configured origin, or use your framework's CSRF protection. hanko does neither, and without one, another site can approve on behalf of a signed-in user. Do not compare it with `forwardedOrigin`, which the caller can influence. Sign-in and sign-out need the same check.
- **Forbid framing the approval page**, with `Content-Security-Policy: frame-ancestors 'none'`. Otherwise another site can load it invisibly under a button of its own, and the click lands on Approve. hanko serves no pages, so it cannot send this for you.
- **Serve it over HTTPS**, and let users [see and revoke](examples/astro/README.md#the-device-list) what they approved.

## 🔧 Examples

The whole sign-in flow, wired end to end, lives in
[`examples/astro`](examples/astro) — three surfaces, a store, rate limiting and
the confirmation step, with the framework-specific parts explained in
[its README](examples/astro/README.md). That is the reference for building the
flow; this README covers the pieces rather than the assembly.

More are planned — Next.js first, mirroring the Astro one closely enough to
diff, then other frameworks and UI stacks.

| Route      | What it is                                                         |
| ---------- | ------------------------------------------------------------------ |
| `/`        | the map — what to open where, and whether the URL reaches a phone  |
| `/tv`      | the device screen — a short code and a QR for a pending grant      |
| `/signin`  | the phone's own sign-in; this identity is what the device inherits |
| `/account` | approved devices, and revoking them                                |
| `/link`    | the approval page — scans that QR, or takes a typed code           |

```bash
yarn demo        # builds the library, then serves the example
yarn demo:share  # the same, over TLS so a phone can reach it
```

A camera needs a secure context, so a bare LAN IP will not do — `demo:share`
puts a TLS proxy in front, which is what makes the phone half testable at all.

## 🧪 Checks

| What       | Command     | Notes                                           |
| ---------- | ----------- | ----------------------------------------------- |
| Everything | `vp run ci` | `vp pack && vp check && vp test`, what CI runs. |
| Tests      | `vp test`   | Pure TypeScript; never imports react-native.    |

`vp pack` has to run before `vp check`: the example resolves `@saeris/hanko`
through the `exports` map, which points at `dist/`, so a clean checkout cannot
typecheck it until the library is built.

## 🚀 Releasing

Driven by [bumpy][bumpy]. Every change carries a **bump file** in `.bumpy/`
saying what moved and how far, so the changelog cannot fall behind the code.

```bash
yarn bumpy add
```

Merging that opens a **Version PR**; merging _that_ tags the release and
publishes to npm over OIDC trusted publishing, so no token is stored. The
example deploys to Vercel on push, independently of releases.

## 🥂 License

[MIT][license] © [Drake Costa][personal-website]

[rfc]: https://datatracker.ietf.org/doc/html/rfc8628
[rfc-guessing]: https://datatracker.ietf.org/doc/html/rfc8628#section-5.1
[rfc-cross-device]: https://www.rfc-editor.org/rfc/rfc10027
[etiket]: https://github.com/productdevbook/etiket
[handoku]: https://github.com/Saeris/handoku
[bumpy]: https://github.com/dmno-dev/bumpy
[ci_badge]: https://github.com/Saeris/hanko/actions/workflows/ci.yml/badge.svg
[ci]: https://github.com/Saeris/hanko/actions/workflows/ci.yml
[npm_badge]: https://img.shields.io/npm/v/@saeris/hanko.svg
[npm]: https://www.npmjs.com/package/@saeris/hanko
[license_badge]: https://img.shields.io/badge/license-MIT-blue.svg
[license]: https://github.com/Saeris/hanko/blob/main/LICENSE.md
[personal-website]: https://saeris.gg
