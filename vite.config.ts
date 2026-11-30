import { defineConfig } from "vite-plus";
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
    entry: [
      manifest.exports["."].import.development,
      manifest.exports["./qr"].import.development,
      manifest.exports["./client"].import.development,
      manifest.exports["./approve"].import.development,
      manifest.exports["./scan"].import.development,
      manifest.exports["./scan/worker"].import.development,
      manifest.exports["./scan/linear"].import.development,
      manifest.exports["./handlers"].import.development,
      manifest.exports["./stores/memory"].import.development,
      manifest.exports["./stores/kv"].import.development
    ],
    clean: true,
    format: [`esm`],
    dts: true,
    outDir: `./dist`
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
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    environment: "node",
    passWithNoTests: true
  }
});
