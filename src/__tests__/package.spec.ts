import { describe, expect, it } from "vite-plus/test";
import manifest from "../../package.json" with { type: "json" };

/** This repo's own condition, which nothing turns on by itself. */
const SOURCE = `@saeris/hanko-source`;

/** Every `[condition, target]` in an exports entry, however deeply nested. */
const targets = (entry: unknown, condition = `default`): [string, string][] =>
  typeof entry === `string`
    ? [[condition, entry]]
    : Object.entries(entry ?? {}).flatMap(([key, value]) =>
        targets(value, key)
      );

describe(`package exports`, () => {
  it(`never sends a consumer to a file that is not published`, () => {
    // WHY: only `dist` is in the tarball. The source used to sit behind `development`, which Vite and webpack turn on for every dev server, so the package failed to resolve in development for anyone but us.
    const reachable = Object.values(manifest.exports)
      .flatMap((entry) => targets(entry))
      .filter(([condition]) => condition !== SOURCE)
      .map(([, target]) => target);

    expect(reachable.length).toBeGreaterThan(0);
    expect(
      reachable.filter(
        (target) => target !== `./package.json` && !target.startsWith(`./dist/`)
      )
    ).toEqual([]);
  });
});
