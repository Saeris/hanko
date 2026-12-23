import { describe, expect, it, vi } from "vite-plus/test";
import { KvDeviceGrantStore } from "../stores/kv.js";
import type { KeyValueAdapter } from "../stores/kv.js";
import { MemoryDeviceGrantStore } from "../stores/memory.js";
import type { DeviceGrant } from "../types.js";
import { PausableStore, STORES, createClock, fakeKv } from "./support.js";

const grant = (overrides: Partial<DeviceGrant> = {}): DeviceGrant => ({
  device_code: `dev-1`,
  user_code: `WDJBMJHT`,
  display_code: `WDJB-MJHT`,
  status: `pending`,
  expiresAt: 4_000_000_000_000,
  interval: 5,
  ...overrides
});

describe.each(STORES)(`store contract: %s`, (_name, createSyncOrAsync) => {
  // Awaited throughout, so a synchronous store is held to the same contract as a remote one.
  const createStore = () => new PausableStore(createSyncOrAsync());

  it(`finds a grant by either code, with everything the server stored on it`, async () => {
    // WHY: the device knows one code and the user the other. A field the store drops is lost between two requests, and the approved payload is one of them.
    const store = createStore();
    const stored = grant({
      clientId: `taproom-tv`,
      scope: `display`,
      status: `approved`,
      subject: `did:plc:a`,
      data: { venue: [1, `two`] },
      lastPolledAt: 5
    });
    await expect(store.create(stored)).resolves.toBe(true);

    await expect(store.findByDeviceCode(`dev-1`)).resolves.toEqual(stored);
    await expect(store.findByUserCode(`WDJBMJHT`)).resolves.toEqual(stored);
    await expect(store.findByDeviceCode(`dev-2`)).resolves.toBeNull();
    await expect(store.findByUserCode(`BCDFGHJK`)).resolves.toBeNull();
  });

  it(`refuses a second grant under a live user code, so one device cannot take over another's`, async () => {
    // WHY: overwriting would point the code on the first screen at the second device. Whoever approved what they read would sign in the wrong one.
    const store = createStore();
    await store.create(grant());

    await expect(store.create(grant({ device_code: `dev-2` }))).resolves.toBe(
      false
    );
    await expect(store.findByUserCode(`WDJBMJHT`)).resolves.toMatchObject({
      device_code: `dev-1`
    });
    await expect(store.findByDeviceCode(`dev-2`)).resolves.toBeNull();
  });

  it(`lets only one of two simultaneous grants claim a user code`, async () => {
    // WHY: a check followed by a separate write passes the test above and still loses this race.
    const store = createStore();
    const claims = await Promise.all([
      store.create(grant({ device_code: `dev-1` })),
      store.create(grant({ device_code: `dev-2` }))
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it(`writes only when the status is still the one the caller read`, async () => {
    // WHY: this is the whole defense against lost updates. A poll that read "pending" must not write it back over an approval.
    const store = createStore();
    await store.create(grant());

    await expect(
      store.update(grant({ status: `approved`, subject: `a` }), `pending`)
    ).resolves.toBe(true);
    await expect(
      store.update(grant({ lastPolledAt: 1 }), `pending`)
    ).resolves.toBe(false);
    await expect(store.findByDeviceCode(`dev-1`)).resolves.toMatchObject({
      status: `approved`,
      subject: `a`
    });
  });

  it(`never lets a late write shorten the interval or turn back the last poll`, async () => {
    // WHY: two polls in flight at once each write what they read plus their own change. The slower one would undo the other's `slow_down`, so a device that polls in bursts would never be slowed at all. A decision carries old pacing too.
    const store = createStore();
    await store.create(grant());
    await store.update(grant({ interval: 15, lastPolledAt: 2000 }), `pending`);

    for (const late of [
      grant({ interval: 10, lastPolledAt: 1000 }),
      grant({ status: `approved`, subject: `a` })
    ]) {
      await expect(store.update(late, `pending`)).resolves.toBe(true);
      await expect(store.findByDeviceCode(`dev-1`)).resolves.toMatchObject({
        status: late.status,
        interval: 15,
        lastPolledAt: 2000
      });
    }
  });

  it(`lets only one of two simultaneous updates move a grant on`, async () => {
    // WHY: two polls redeeming one approval at once would both hand out a session.
    const store = createStore();
    await store.create(grant({ status: `approved` }));
    const writes = await Promise.all([
      store.update(grant({ status: `consumed` }), `approved`),
      store.update(grant({ status: `consumed` }), `approved`)
    ]);
    expect(writes.filter(Boolean)).toHaveLength(1);
  });

  it(`refuses to update a grant it does not hold, rather than bringing it back`, async () => {
    // WHY: a grant pruned while a request was in flight is over. Recreating it would revive a dead code.
    const store = createStore();
    await expect(store.update(grant(), `pending`)).resolves.toBe(false);
    await expect(store.findByDeviceCode(`dev-1`)).resolves.toBeNull();
  });

  it(`is unaffected by changes to objects passed in or handed out`, async () => {
    // WHY: a caller that edits a grant it was given would otherwise change the stored status without going through the conditional write.
    const store = createStore();
    const venue = { name: `taproom` };
    const mine = grant({ data: venue });
    await store.create(mine);
    mine.status = `approved`;
    venue.name = `edited`;
    const found = await store.findByDeviceCode(`dev-1`);
    found!.status = `denied`;
    Object.assign(found!.data as object, { name: `edited` });

    await expect(store.findByDeviceCode(`dev-1`)).resolves.toMatchObject({
      status: `pending`,
      data: { name: `taproom` }
    });
  });
});

describe(`memoryDeviceGrantStore`, () => {
  it(`frees the user code of an expired grant`, () => {
    // WHY: clearing only the primary map leaks an index entry per grant on a device that runs for months, and keeps the code unusable.
    const store = new MemoryDeviceGrantStore();
    store.create(grant({ expiresAt: 1000 }));
    expect(store.create(grant({ device_code: `dev-2` }))).toBe(false);

    store.prune(1000);

    expect(store.size).toBe(0);
    expect(store.findByUserCode(`WDJBMJHT`)).toBeNull();
    expect(store.create(grant({ device_code: `dev-2` }))).toBe(true);
  });

  it(`keeps a live grant reachable when a pruned one carried the same code`, () => {
    // WHY: deleting the index entry by code alone would cut off the live grant, whose screen would then show a code nobody can approve. `create` no longer lets two grants share a code, so the overlap is staged through `update`.
    const store = new MemoryDeviceGrantStore();
    store.create(grant({ user_code: `BCDFGHJK` }));
    store.create(grant({ device_code: `dev-2` }));
    store.update(grant({ expiresAt: 1000 }), `pending`);

    store.prune(1000);

    expect(store.findByUserCode(`WDJBMJHT`)).toMatchObject({
      device_code: `dev-2`
    });
  });
});

describe(`kvDeviceGrantStore`, () => {
  it(`survives a corrupt stored value`, async () => {
    // WHY: a shared store may hold a record written by an older deploy. An edge function must answer `expired_token`, not throw a 500.
    const kv = fakeKv();
    const store = new KvDeviceGrantStore({ kv });
    kv.store.set(`hanko:device:broken`, `{not json`);
    kv.store.set(`hanko:device:partial`, `{"device_code":"x"}`);

    await expect(store.findByDeviceCode(`broken`)).resolves.toBeNull();
    await expect(store.findByDeviceCode(`partial`)).resolves.toBeNull();
  });

  it(`keeps keys alive past the deadline so expiry can be reported`, async () => {
    // WHY: without the grace window a grant vanishes exactly when it expires, and the server can only say "unknown code" about one the user watched run out.
    const ttls: number[] = [];
    const kv = fakeKv();
    const recording: KeyValueAdapter = {
      ...kv,
      compareAndSet: async (key, expected, value, ttl) => {
        ttls.push(ttl);
        return kv.compareAndSet(key, expected, value, ttl);
      }
    };
    const store = new KvDeviceGrantStore({
      kv: recording,
      graceSeconds: 60,
      now: () => 0
    });

    await store.create(grant({ expiresAt: 900_000 }));
    await store.update(grant({ expiresAt: 900_000 }), `pending`);

    // The user-code pointer, the record, and the rewritten record.
    expect(ttls).toEqual([960, 960, 960]);
  });

  it(`gives a user code out again once its grant is over, on a service that never expires keys`, async () => {
    // WHY: short codes are few, and such a service kept every one ever drawn. A numeric space of a million runs dry, and then no device can start a sign-in. A decided grant still holds its code until its deadline, because its device has yet to be told.
    const clock = createClock(0);
    const kv = fakeKv();
    const store = new KvDeviceGrantStore({ kv, now: clock.now });
    await store.create(grant({ expiresAt: 10_000 }));
    await store.update(
      grant({ expiresAt: 10_000, status: `denied` }),
      `pending`
    );
    const next = (device: string) =>
      grant({ device_code: device, expiresAt: 20_000 });

    clock.advanceSeconds(9);
    await expect(store.create(next(`dev-2`))).resolves.toBe(false);

    clock.advanceSeconds(1);
    const claims = await Promise.all([
      store.create(next(`dev-2`)),
      store.create(next(`dev-3`))
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await expect(store.findByUserCode(`WDJBMJHT`)).resolves.toMatchObject({
      device_code: claims[0] ? `dev-2` : `dev-3`
    });

    // The record can also be gone while its pointer is not.
    kv.store.set(`hanko:user:BCDFGHJK`, `dropped`);
    await expect(
      store.create(grant({ device_code: `dev-4`, user_code: `BCDFGHJK` }))
    ).resolves.toBe(true);
  });

  it(`does not mistake a grant that is still being written for one that is over`, async () => {
    // WHY: creating takes two writes. If another request can take the code between them, the first device shows a code that signs in the second.
    const kv = fakeKv();
    const reached = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let writes = 0;
    const slow = new KvDeviceGrantStore({
      kv: {
        ...kv,
        compareAndSet: async (key, expected, value, ttl) => {
          writes += 1;
          if (writes === 2) {
            reached.resolve(undefined);
            await release.promise;
          }
          return kv.compareAndSet(key, expected, value, ttl);
        }
      }
    });
    const first = slow.create(grant({ device_code: `dev-1` }));
    await reached.promise;
    const second = await new KvDeviceGrantStore({ kv }).create(
      grant({ device_code: `dev-2` })
    );
    release.resolve(undefined);

    await expect(first).resolves.toBe(!second);
    await expect(
      new KvDeviceGrantStore({ kv }).findByUserCode(`WDJBMJHT`)
    ).resolves.toMatchObject({ device_code: second ? `dev-2` : `dev-1` });
  });

  it(`reads as much for a code that never existed as for one that did`, async () => {
    // WHY: the answers are the same, but each read is a round trip. One against two is measurable from outside, and tells a guesser which codes were real.
    const kv = fakeKv();
    const get = vi.fn<KeyValueAdapter[`get`]>(async (key) => kv.get(key));
    const store = new KvDeviceGrantStore({ kv: { ...kv, get } });
    await store.create(grant({ status: `denied` }));

    get.mockClear();
    await store.findByUserCode(`WDJBMJHT`);
    const known = get.mock.calls.length;
    get.mockClear();
    await expect(store.findByUserCode(`BCDFGHJK`)).resolves.toBeNull();
    expect(get).toHaveBeenCalledTimes(known);
  });

  it(`is not beaten by a write that left the status alone`, async () => {
    // WHY: every poll rewrites the record without changing its status. If losing to one counted as a conflict, an approval could be refused because the device happened to poll at the same moment.
    const kv = fakeKv();
    let interfere = true;
    const store = new KvDeviceGrantStore({
      kv: {
        ...kv,
        compareAndSet: async (key, expected, value, ttl) => {
          if (interfere && expected !== null) {
            interfere = false;
            kv.store.set(key, JSON.stringify(grant({ lastPolledAt: 7 })));
          }
          return kv.compareAndSet(key, expected, value, ttl);
        }
      }
    });
    await store.create(grant());

    await expect(
      store.update(grant({ status: `approved` }), `pending`)
    ).resolves.toBe(true);
  });

  it(`loses to a decision that lands between its own read and write`, async () => {
    // WHY: checking the status and then writing leaves a gap. Only comparing against the exact record that was checked closes it.
    const kv = fakeKv();
    const denied = JSON.stringify(grant({ status: `denied` }));
    const store = new KvDeviceGrantStore({
      kv: {
        ...kv,
        get: async (key) => {
          const value = await kv.get(key);
          if (key === `hanko:device:dev-1`) kv.store.set(key, denied);
          return value;
        }
      }
    });
    await store.create(grant());

    await expect(
      store.update(grant({ status: `approved` }), `pending`)
    ).resolves.toBe(false);
    expect(kv.store.get(`hanko:device:dev-1`)).toBe(denied);
  });

  it(`gives up on an adapter that never accepts a write, instead of spinning`, async () => {
    // WHY: an adapter that returns the wrong value would otherwise hang every request it serves.
    const kv = fakeKv();
    await new KvDeviceGrantStore({ kv }).create(grant());
    const broken = new KvDeviceGrantStore({
      kv: { ...kv, compareAndSet: async () => false }
    });

    await expect(broken.update(grant(), `pending`)).resolves.toBe(false);
  });
});
