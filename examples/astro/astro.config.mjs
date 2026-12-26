// @ts-check
import { defineConfig } from "astro/config";
import node from "@astrojs/node";
import vercel from "@astrojs/vercel";
import { defaultClientConditions, defaultServerConditions } from "vite";

/**
 * Resolve `@saeris/hanko` to its source while the dev server runs, so an edit to the library shows up without a `vp pack`. `astro build` is left on `dist`, so building the demo exercises what gets published.
 *
 * Per environment rather than a top-level `resolve.conditions`, because setting conditions replaces Vite's defaults and the client's defaults differ from the server's.
 *
 * @returns {import("vite").Plugin}
 */
const hankoSource = () => ({
  name: "hanko-source",
  apply: "serve",
  configEnvironment(name, environment) {
    const consumer =
      environment.consumer ?? (name === "client" ? "client" : "server");

    return {
      resolve: {
        conditions: [
          "@saeris/hanko-source",
          ...(consumer === "client"
            ? defaultClientConditions
            : defaultServerConditions)
        ]
      }
    };
  }
});

export default defineConfig({
  // Server-rendered: every endpoint here touches grant state, and a
  // statically-built page cannot poll or approve anything.
  output: "server",
  // Vercel in CI, Node locally. The adapters differ in how they serve — one
  // builds a serverless function, the other a standalone server — and the
  // local one is what `portless` proxies to for phone testing over TLS.
  adapter: process.env.VERCEL ? vercel() : node({ mode: "standalone" }),
  server: {
    // Bind all interfaces so the phone can reach the dev server. Portless
    // proxies to this and terminates TLS in front of it — the camera on the
    // approving device needs a secure context, which a bare LAN IP is not.
    host: true,
    port: 4321
  },
  security: {
    // Astro rejects form-encoded POSTs whose Origin does not match the host.
    // That is the right default for browser forms — but the device endpoints
    // are machine-to-machine: a Fire Stick posting to /api/device/token sends
    // no Origin at all, and RFC 8628 REQUIRES form encoding. The check would
    // reject every compliant client.
    //
    // Acceptable HERE because those endpoints act on behalf of nobody who is
    // signed in. The routes that do (/api/link, /api/sessions, /signin and
    // /signout) check Origin themselves, through `sameOrigin` in
    // `src/lib/hanko.ts`. A new one has to as well.
    checkOrigin: false,
    // Proxies whose `X-Forwarded-*` headers are believed, which is what makes
    // `Astro.url` the address the browser used. The Origin check and the
    // `Secure` flag on cookies both rest on it. These are what `demo:share` and
    // Portless put in front of the demo; for anything else, set PUBLIC_ORIGIN.
    allowedDomains: [
      { protocol: "https", hostname: "**.ngrok-free.app" },
      { protocol: "https", hostname: "**.ngrok-free.dev" },
      { protocol: "https", hostname: "**.ngrok.app" },
      { protocol: "https", hostname: "**.ngrok.dev" },
      { protocol: "https", hostname: "**.local" },
      { protocol: "https", hostname: "**.localhost" }
    ]
  },
  vite: {
    plugins: [hankoSource()],
    server: {
      // Portless serves at https://hanko.local; Vite's HMR client has to be
      // told the public origin or it tries to reach the dev server directly
      // and the page reloads in a loop.
      allowedHosts: [".local", ".localhost"]
    }
  }
});
