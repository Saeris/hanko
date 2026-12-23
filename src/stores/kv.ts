/**
 * Grant store over any key-value service with a TTL and an atomic compare-and-set.
 *
 * Suits stateless edge functions specifically: nothing is cached in the
 * instance, so a flow survives its requests landing on different workers, and
 * TTL expiry means abandoned grants cost nothing to clean up.
 *
 * The compare-and-set is not negotiable, because the phone and the device write the same grant from different requests. Redis has it through a script, and a Durable Object gets it for free by running one request at a time. **Workers KV does not have one and cannot be used**: it is eventually consistent, so it could redeem one approval twice or lose it entirely.
 *
 * With Redis, through `ioredis`:
 *
 * ```ts
 * const SET_IF = `
 *   local current = redis.call("GET", KEYS[1])
 *   if ARGV[1] == "absent" then
 *     if current then return 0 end
 *   elseif current ~= ARGV[2] then
 *     return 0
 *   end
 *   redis.call("SET", KEYS[1], ARGV[3], "EX", ARGV[4])
 *   return 1`;
 *
 * const kv: KeyValueAdapter = {
 *   get: (key) => redis.get(key),
 *   compareAndSet: async (key, expected, value, ttlSeconds) =>
 *     (await redis.eval(
 *       SET_IF, 1, key,
 *       expected === null ? "absent" : "present", expected ?? "", value, ttlSeconds
 *     )) === 1
 * };
 * ```
 *
 * `get` has to return the string exactly as it was stored. A client that parses JSON on the way out (Upstash does by default) needs that turned off.
 */

import type { DeviceGrant, DeviceGrantStore, GrantStatus } from "../types.js";
import { keepPacing } from "./pacing.js";

/** What hanko needs from a key-value service. */
export interface KeyValueAdapter {
  get(key: string): Promise<string | null>;
  /**
   * Set `key` to `value` only if it currently holds exactly `expected`, where `null` means it does not exist. Resolves to whether it was set.
   *
   * The comparison and the write must be one atomic operation on the service. A `get` followed by a `set` here brings back every race this method exists to close.
   *
   * `ttlSeconds` is when the service may drop the key. A service without expiry may ignore it, at the cost of keeping every grant.
   */
  compareAndSet(
    key: string,
    expected: string | null,
    value: string,
    ttlSeconds: number
  ): Promise<boolean>;
}

export interface KvDeviceGrantStoreOptions {
  kv: KeyValueAdapter;
  /** Namespace, so grants cannot collide with the host app's own keys. */
  prefix?: string;
  /**
   * Extra seconds to keep a grant past its own deadline.
   *
   * Without this, a grant vanishes at the instant it expires, and approving it
   * reports `not_found` — indistinguishable from a typo. The grace window lets
   * the server say `expired` honestly, and lets `onExpired` fire.
   */
  graceSeconds?: number;
  /** Clock for the TTL. Pass the server's, if you gave it one. */
  now?: () => number;
}

/**
 * Attempts at one update before giving up.
 *
 * Losing means another request wrote the same grant between our read and our write. Only the device's own polls do that without changing the status, so a second attempt nearly always wins and this is only reached by an adapter that never accepts a write.
 */
const MAX_UPDATE_ATTEMPTS = 10;

/**
 * Structural check for a stored grant.
 *
 * Only the fields the machine cannot run without. Optional ones are left
 * unchecked — a missing `scope` costs a label on the approval screen, while a
 * missing `status` would put the state machine in an undefined state.
 */
const isDeviceGrant = (value: unknown): value is DeviceGrant =>
  typeof value === `object` &&
  value !== null &&
  `device_code` in value &&
  typeof value.device_code === `string` &&
  `user_code` in value &&
  typeof value.user_code === `string` &&
  `display_code` in value &&
  typeof value.display_code === `string` &&
  `status` in value &&
  typeof value.status === `string` &&
  `expiresAt` in value &&
  typeof value.expiresAt === `number` &&
  `interval` in value &&
  typeof value.interval === `number`;

/**
 * Two keys per grant: `device:<code>` holds the record, `user:<code>` points at
 * it.
 *
 * A pointer rather than a duplicate, because the record changes on every poll
 * and two copies would diverge — the device would see a raised interval the
 * approval page did not.
 */
export class KvDeviceGrantStore implements DeviceGrantStore {
  readonly #kv: KeyValueAdapter;
  readonly #prefix: string;
  readonly #graceSeconds: number;
  readonly #now: () => number;

  constructor({
    kv,
    prefix = `hanko`,
    graceSeconds = 60,
    now = (): number => Date.now()
  }: KvDeviceGrantStoreOptions) {
    this.#kv = kv;
    this.#prefix = prefix;
    this.#graceSeconds = graceSeconds;
    this.#now = now;
  }

  #deviceKey(code: string): string {
    return `${this.#prefix}:device:${code}`;
  }

  #userKey(code: string): string {
    return `${this.#prefix}:user:${code}`;
  }

  /** Seconds until this grant may be dropped. At least 1 — never 0 or negative. */
  #ttl(grant: DeviceGrant): number {
    const remaining = Math.ceil((grant.expiresAt - this.#now()) / 1000);
    return Math.max(1, remaining + this.#graceSeconds);
  }

  async create(grant: DeviceGrant): Promise<boolean> {
    const ttl = this.#ttl(grant);
    // The user code first, because it is the one that collides. Claiming it is what decides the race; until the record follows, the pointer leads nowhere and the code reads as unknown.
    const claimed = await this.#kv.compareAndSet(
      this.#userKey(grant.user_code),
      null,
      grant.device_code,
      ttl
    );
    if (!claimed) return false;

    return this.#kv.compareAndSet(
      this.#deviceKey(grant.device_code),
      null,
      JSON.stringify(grant),
      ttl
    );
  }

  static #parse(raw: string | null): DeviceGrant | null {
    if (raw === null) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      // Validated rather than asserted: this value came back from a shared
      // store that another deploy — or an older version of this library — may
      // have written. A half-shaped record would fail deep inside the machine
      // instead of here.
      return isDeviceGrant(parsed) ? parsed : null;
    } catch {
      // A corrupt value is not a live grant. Returning null lets the caller
      // report `expired_token` rather than crashing an edge function.
      return null;
    }
  }

  async findByDeviceCode(deviceCode: string): Promise<DeviceGrant | null> {
    return KvDeviceGrantStore.#parse(
      await this.#kv.get(this.#deviceKey(deviceCode))
    );
  }

  async findByUserCode(userCode: string): Promise<DeviceGrant | null> {
    const deviceCode = await this.#kv.get(this.#userKey(userCode));
    if (deviceCode === null) return null;
    const grant = await this.findByDeviceCode(deviceCode);
    // A pointer is only as good as the record it leads to.
    return grant?.user_code === userCode ? grant : null;
  }

  async update(grant: DeviceGrant, expected: GrantStatus): Promise<boolean> {
    const key = this.#deviceKey(grant.device_code);

    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const raw = await this.#kv.get(key);
      const stored = KvDeviceGrantStore.#parse(raw);
      if (stored?.status !== expected) return false;
      // Merged on every attempt, because the write that beat the last one was probably a poll.
      const value = JSON.stringify(keepPacing(stored, grant));

      // Rewrites the TTL on every update, which keeps the key alive exactly as
      // long as the grant's own deadline says — not as long as the last write
      // happened to leave it.
      if (await this.#kv.compareAndSet(key, raw, value, this.#ttl(grant))) {
        return true;
      }
    }
    return false;
  }

  /**
   * No-op: TTL is the pruning mechanism.
   *
   * Present so the interface is satisfied without a scan. Sweeping a KV store
   * for expired keys would cost a list operation per request to do worse than
   * what the service already does for free.
   */
  // Must stay an instance method to satisfy `DeviceGrantStore`; making it
  // static would take it off the interface.
  // oxlint-disable-next-line eslint/class-methods-use-this
  prune(): void {
    // Intentionally empty.
  }
}
