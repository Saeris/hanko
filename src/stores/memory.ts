/**
 * In-memory grant store.
 *
 * State lives in one process: it dies with it and is not shared with any other. That suits development, tests, and a single-process deployment where grants should not outlive a restart, such as a device that is its own authorization server. It is wrong for any deployment with more than one instance (including serverless and edge runtimes, which start and discard instances freely), or one that must survive a restart mid-grant. Those supply a Redis / Postgres / Durable Object adapter against the same interface.
 */

import type { DeviceGrant, DeviceGrantStore, GrantStatus } from "../types.js";
import { keepPacing } from "./pacing.js";

/** Copied both ways, `data` included. A caller holding the stored object could change what was approved without going through `update`. */
const copy = (grant: DeviceGrant): DeviceGrant => ({
  ...grant,
  data: structuredClone(grant.data)
});

export class MemoryDeviceGrantStore implements DeviceGrantStore {
  /** Keyed by device_code. */
  readonly #byDeviceCode = new Map<string, DeviceGrant>();
  /** user_code → device_code. Avoids scanning on the user-facing lookup. */
  readonly #userCodeIndex = new Map<string, string>();

  create(grant: DeviceGrant): boolean {
    if (
      this.#byDeviceCode.has(grant.device_code) ||
      this.#userCodeIndex.has(grant.user_code)
    ) {
      return false;
    }
    this.#byDeviceCode.set(grant.device_code, copy(grant));
    this.#userCodeIndex.set(grant.user_code, grant.device_code);
    return true;
  }

  findByDeviceCode(deviceCode: string): DeviceGrant | null {
    const grant = this.#byDeviceCode.get(deviceCode);
    return grant === undefined ? null : copy(grant);
  }

  findByUserCode(userCode: string): DeviceGrant | null {
    const deviceCode = this.#userCodeIndex.get(userCode);
    return deviceCode === undefined ? null : this.findByDeviceCode(deviceCode);
  }

  /** Atomic without a lock: nothing here awaits, so no other call can run between the comparison and the write. */
  update(grant: DeviceGrant, expected: GrantStatus): boolean {
    const stored = this.#byDeviceCode.get(grant.device_code);
    if (stored?.status !== expected) return false;
    this.#byDeviceCode.set(grant.device_code, copy(keepPacing(stored, grant)));
    return true;
  }

  /**
   * Drop grants past their deadline.
   *
   * Without this the maps grow without bound in a long-lived process. Both
   * indexes must be cleared together or the user_code index leaks entries
   * pointing at deleted grants.
   */
  prune(now: number): void {
    for (const [deviceCode, grant] of this.#byDeviceCode) {
      if (now >= grant.expiresAt) {
        this.#byDeviceCode.delete(deviceCode);
        // Only this grant's own entry. A code can have moved on to a live grant.
        if (this.#userCodeIndex.get(grant.user_code) === deviceCode) {
          this.#userCodeIndex.delete(grant.user_code);
        }
      }
    }
  }

  /** Test affordance: current grant count. */
  get size(): number {
    return this.#byDeviceCode.size;
  }
}
