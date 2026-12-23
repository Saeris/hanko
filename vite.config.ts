import { defaultServerConditions, defineConfig } from "vite-plus";
import { lint, fmt } from "@saeris/configs";
import manifest from "./package.json" with { type: "json" };

export default defineConfig({
  lint: {
    ...lint,
    ignorePatterns: [
      ...(lint.ignorePatterns ?? []),
      // Astro regenerates these on every `dev` and `build`, and the Vercel
      // adapter writes `.vercel/output`. Linting generated output reports
      // problems nobody can fix in the source.
      "**/.astro/**",
      "**/.vercel/**",
      "**/dist/**"
    ]
  },
  fmt: {
    ...fmt,
    ignorePatterns: [
      ...(fmt.ignorePatterns ?? []),
      "**/.astro/**",
      "**/.vercel/**",
      "**/dist/**"
    ]
  },
  // ── Builds (tsdown) ─────────────────────────────────────────────────
  pack: {
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true
    },
    // Read from the exports map, so an entry point cannot be exported without
    // being built. The condition is named after this package, not
    // `development`, because `src` is not published: Vite and webpack turn
    // `development` on by themselves, and a consumer's dev server would then
    // resolve to files that are not in the tarball.
    entry: [
      manifest.exports["."].import["@saeris/hanko-source"],
      manifest.exports["./qr"].import["@saeris/hanko-source"],
      manifest.exports["./client"].import["@saeris/hanko-source"],
      manifest.exports["./approve"].import["@saeris/hanko-source"],
      manifest.exports["./handlers"].import["@saeris/hanko-source"],
      manifest.exports["./stores/memory"].import["@saeris/hanko-source"],
      manifest.exports["./stores/kv"].import["@saeris/hanko-source"]
    ],
    clean: true,
    format: [`esm`],
    dts: true,
    outDir: `./dist`
  },
  // The examples import this package by name. In tests that is its source, so
  // they do not need a build and cannot pass against a stale one.
  ssr: {
    resolve: {
      conditions: ["@saeris/hanko-source", ...defaultServerConditions]
    }
  },
  // ── Testing (Vitest) ────────────────────────────────────────────────
  test: {
    // Vitest v4 compatibility: preserve mock call history.
    // Remove after tests no longer rely on calls from setup or earlier tests.
    // https://viteplus.dev/guide/vitest-v5#remove-unneeded-compatibility-settings
    // https://vitest.dev/guide/migration/#clearmocks-is-enabled-by-default
    clearMocks: false,
    name: manifest.name,
    globals: true,
    include: [
      "src/**/*.{test,spec}.{ts,tsx}",
      "examples/*/src/**/*.{test,spec}.{ts,tsx}"
    ],
    exclude: ["**/node_modules/**", "**/dist/**"],
    environment: "node",
    passWithNoTests: true
  }
});
