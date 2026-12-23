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

Three entry points, one per device in the flow. No UI components for any of
them — state and lifecycle hooks instead, so React, Vue, Svelte, Solid, Angular
and React Native each bind it with their own conventions.

| Entry                         | Runs on                | Gives you                                  |
| ----------------------------- | ---------------------- | ------------------------------------------ |
| `@saeris/hanko` + `/handlers` | your API               | grant lifecycle, `Request`→`Response` glue |
| `@saeris/hanko/client`        | the device signing in  | poll loop, QR rendering                    |
| `@saeris/hanko/approve`       | the device granting it | QR payloads, confirmation challenges       |

## 📷 Reading codes

`@saeris/hanko/approve` does not read QR codes itself. Its `ApprovalClient` takes any scanner matching `QrScanner`, a single `detect` method that turns a camera frame into an array of `{ rawValue }`. The recommended one is [`@saeris/handoku`][handoku] (判読, "to decipher"), a dependency-free QR reader that runs in a worker.

Give handoku a worker to decode in:

```ts
// decoder.worker.ts
import { serveDecoder } from "@saeris/handoku/worker";

// No time budget: a worker has no preview to block.
serveDecoder(self, { timeBudgetMs: 0 });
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

`resolve` and `submit` are your own calls to your API. Call `client.startScanning()`, then `client.scan(frame)` once per camera frame until it returns a code, and `worker.close()` when you are done. Grabbing frames from the camera is your application's job; the [Astro example](examples/astro) has a small helper for it.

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

Data the parser refuses throws `InvalidApprovalError` and leaves the code usable. It has to survive JSON if your store writes JSON. With the handlers, build it in `approvalData({ request, subject, params })`, and check there that `subject` may grant what they picked.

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

- **Poll; do not read the store.** `poll` spends the approval as it hands it over, validates the data, and reports a denial or an expiry too. Several codes can be pending at once, and each is followed by its own `device_code`.
- **Address:** if it is only known later, leave `verificationUri` off the server and pass it to `requestAuthorization({ verificationUri })`.
- **What the approval page should say:** there is no third-party client to describe, so describe the device. Use a stable name that is also printed on its screen, such as "Taproom sign 2", and say what approving changes: "This sign will show the menu for The Copper Still". A name the user can check against the thing in front of them is worth more than a product name.
- **Limiting still applies.** Anyone on the network can reach the page. If your routes call `lookup`, `approve` and `deny` themselves, instead of going through the approval handler, limiting them is yours to do.
- **Plain HTTP is readable** by anyone on the same network, session cookies and codes included. RFC 8628 requires TLS for the device's requests. In-process ones never cross the network, but the phone's do, so do not send anything over them that you would mind a stranger in the building having.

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

`forwardedOrigin` reads `X-Forwarded-Host` and `X-Forwarded-Proto`. Anyone can send those, so only use it when every request passes through a proxy that overwrites them. Otherwise a stranger chooses where your QR leads.

## 💾 Choosing a store

| Your deployment                      | Store                                                         |
| ------------------------------------ | ------------------------------------------------------------- |
| One process, such as a kiosk or a Pi | `MemoryDeviceGrantStore`. Pending codes end with the process. |
| Several instances, or serverless     | `KvDeviceGrantStore` over Redis or a Durable Object           |
| You already have a database          | Your own, against `DeviceGrantStore`                          |

The phone and the device write the same grant from different requests, so writes are conditional. `create` returns `false` when either code is taken. `update(grant, expected)` writes only while the stored status is still `expected`, and returns whether it did. In SQL that is `UPDATE … WHERE device_code = $1 AND status = $2`. The check and the write have to be one operation, or one approval can sign in two devices.

**Cloudflare Workers KV is not supported.** It is eventually consistent and has no compare-and-set, so it cannot keep that promise. On Workers, use a Durable Object or D1.

## 🔒 What it protects, and what it does not

hanko makes sure that:

- an approval is delivered once, and only to the client that asked for it if that client sent a `client_id`, and never lost to two requests arriving together;
- looking a code up never reveals the device's own secret, and a wrong, spent or expired code all get the same answer from the handlers;
- no request can change where the QR leads, unless you opt in;
- codes stop working after ten minutes by default.

It cannot tell who is looking at the screen. **An attacker can start a sign-in on their own device and send the code to your user.** If the user approves, the attacker is signed in as them. This is the known weakness of the whole flow, and [RFC 10027][rfc-cross-device] is about little else. The confirmation challenges do not stop it, since the attacker can send whatever the user is asked for, and your server is never told whether one passed.

What is left for you:

- **Limit attempts.** The approval handler asks for a limiter; count per signed-in user. If you call `lookup`, `approve` or `deny` yourself, limit those too. Limit `/device/authorize` per address as well: it needs no sign-in, and every call stores a grant.
- **Show who is asking, and the code.** The approval `GET` returns both. Put the client's name where it will be read, next to a warning to approve only a sign-in they started, and make Deny as easy to find as Approve.
- **Check where they are, if you can.** RFC 10027 §6.2.1.5 says to always add a mitigation such as proximity, or to allow only devices registered beforehand, and not to use this flow for anything sensitive or high-value. Only you know what "nearby" or "registered" means, so there is no option for it: check in your own route, before calling `approve()` or passing the request to the approval handler.
- **Check `Origin` on the approval `POST`** if your session is a cookie. Otherwise another site can approve on behalf of a signed-in user.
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
