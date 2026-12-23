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
touches your user table: it tells you a grant was approved and by whom, and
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
- **A short code is a small keyspace.** That is the deliberate trade for
  readability, and [RFC 8628 §5.1][rfc-security] **requires you to rate-limit
  attempts**. hanko does not do it for you: that belongs at your HTTP boundary,
  where you can see IPs.
- **Approval is two steps, not one.** Scanning a code that says "approve this"
  and approving it are separate, because a QR is a link anyone can point a
  camera at. `/approve` ships the confirmation challenge that closes that gap.
- **The store is four methods.** `create`, `findByDeviceCode`, `findByUserCode`
  and `update`, plus an optional `prune` — small enough that an adapter for your
  database is a short file. The bundled memory store is for development only.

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

## 🔧 Examples

The whole sign-in flow, wired end to end, lives in
[`examples/astro`](examples/astro) — three surfaces, a store, rate limiting and
the confirmation challenge, with the framework-specific parts explained in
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
[rfc-security]: https://datatracker.ietf.org/doc/html/rfc8628#section-5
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
