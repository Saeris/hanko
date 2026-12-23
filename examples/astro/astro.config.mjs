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
    // Acceptable HERE because those endpoints are not state-changing on behalf
    // of a logged-in user. /api/link IS, and it is protected by the session
    // check in `authenticate` plus the confirmation challenge — not by Origin.
    // A production app should keep this on and exempt only the device routes.
    checkOrigin: false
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
