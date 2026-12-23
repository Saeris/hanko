import { createHankoServer } from "../server.js";
import type { HankoServerOptions, ParserFor } from "../server.js";
import { KvDeviceGrantStore } from "../stores/kv.js";
import type { KeyValueAdapter } from "../stores/kv.js";
import { MemoryDeviceGrantStore } from "../stores/memory.js";
import type { DeviceGrant, DeviceGrantStore, GrantStatus } from "../types.js";

/** Controllable clock so expiry and interval logic are deterministic. */
export const createClock = (start = 1_700_000_000_000) => {
  let current = start;
  return {
    now: () => current,
    advanceSeconds: (seconds: number) => {
      current += seconds * 1000;
    }
  };
};

/** In-memory key-value service with compare-and-set, standing in for Redis or a Durable Object. */
export const fakeKv = (): KeyValueAdapter & { store: Map<string, string> } => {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    compareAndSet: async (key, expected, value) => {
      if ((store.get(key) ?? null) !== expected) return false;
      store.set(key, value);
      return true;
    }
  };
};

/** Reads an unset field back as `null`, the way a nullable SQL column does. */
class NullingStore implements DeviceGrantStore {
  readonly #inner = new KvDeviceGrantStore({ kv: fakeKv() });

  static #nulled(grant: DeviceGrant | null): DeviceGrant | null {
    if (grant === null) return null;
    const unset = {
      clientId: null,
      scope: null,
      subject: null,
      data: null,
      lastPolledAt: null
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the point of this store: a row does not match the type its adapter claims
    return { ...unset, ...grant } as unknown as DeviceGrant;
  }

  async create(grant: DeviceGrant): Promise<boolean> {
    return this.#inner.create(grant);
  }

  async findByDeviceCode(deviceCode: string): Promise<DeviceGrant | null> {
    return NullingStore.#nulled(await this.#inner.findByDeviceCode(deviceCode));
  }

  async findByUserCode(userCode: string): Promise<DeviceGrant | null> {
    return NullingStore.#nulled(await this.#inner.findByUserCode(userCode));
  }

  async update(grant: DeviceGrant, expected: GrantStatus): Promise<boolean> {
    return this.#inner.update(grant, expected);
  }
}

/** Every bundled store, and one that behaves like a database adapter. Contract and race tests run against each, because the guarantee belongs to the interface. */
export const STORES: [string, () => DeviceGrantStore][] = [
  [`memory`, () => new MemoryDeviceGrantStore()],
  [`key-value`, () => new KvDeviceGrantStore({ kv: fakeKv() })],
  [`SQL-style`, () => new NullingStore()]
];

/**
 * A store that can hold one `update` open.
 *
 * Races are tested by stopping an operation after its read and before its write, running another to completion in the gap, then letting the first continue. Nothing depends on timing.
 */
export class PausableStore implements DeviceGrantStore {
  readonly #inner: DeviceGrantStore;
  #hold: { reached: () => void; released: Promise<undefined> } | undefined;

  constructor(inner: DeviceGrantStore) {
    this.#inner = inner;
  }

  /** Hold the next `update`. `reached` resolves once it is waiting. */
  holdNextUpdate(): { reached: Promise<undefined>; release: () => void } {
    const reached = Promise.withResolvers<undefined>();
    const released = Promise.withResolvers<undefined>();
    this.#hold = {
      reached: () => reached.resolve(undefined),
      released: released.promise
    };
    return {
      reached: reached.promise,
      release: () => released.resolve(undefined)
    };
  }

  async create(grant: DeviceGrant): Promise<boolean> {
    return this.#inner.create(grant);
  }

  async findByDeviceCode(deviceCode: string): Promise<DeviceGrant | null> {
    return this.#inner.findByDeviceCode(deviceCode);
  }

  async findByUserCode(userCode: string): Promise<DeviceGrant | null> {
    return this.#inner.findByUserCode(userCode);
  }

  async update(grant: DeviceGrant, expected: GrantStatus): Promise<boolean> {
    const hold = this.#hold;
    if (hold) {
      // Cleared first, so only this call waits and later ones pass it.
      this.#hold = undefined;
      hold.reached();
      await hold.released;
    }
    return this.#inner.update(grant, expected);
  }

  async prune(now: number): Promise<void> {
    await this.#inner.prune?.(now);
  }
}

export const setupServer = <T = unknown>(
  options: Partial<HankoServerOptions<T>> = {}
) => {
  const clock = createClock();
  const store = new MemoryDeviceGrantStore();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a generic wrapper cannot prove that a parser comes with `T`; each test that names a type passes one
  const server = createHankoServer<T>({
    store,
    verificationUri: `https://example.com/link`,
    now: clock.now,
    ...options
  } as HankoServerOptions<T> & ParserFor<T>);
  return { clock, store, server };
};
