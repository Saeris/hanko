/**
 * In-memory grant store.
 *
 * State lives in one process: it dies with it and is not shared with any other. That suits development, tests, and a single-process deployment where grants should not outlive a restart, such as a device that is its own authorization server. It is wrong for any deployment with more than one instance (including serverless and edge runtimes, which start and discard instances freely), or one that must survive a restart mid-grant. Those supply a Redis / Postgres / Durable Object adapter against the same interface.
 */

import type { DeviceGrant, DeviceGrantStore } from "../types.js";

export class MemoryDeviceGrantStore implements DeviceGrantStore {
  /** Keyed by device_code. */
  readonly #byDeviceCode = new Map<string, DeviceGrant>();
  /** user_code → device_code. Avoids scanning on the user-facing lookup. */
  readonly #userCodeIndex = new Map<string, string>();

  create(grant: DeviceGrant): void {
    this.#byDeviceCode.set(grant.device_code, grant);
    this.#userCodeIndex.set(grant.user_code, grant.device_code);
  }

  findByDeviceCode(deviceCode: string): DeviceGrant | null {
    return this.#byDeviceCode.get(deviceCode) ?? null;
  }

  findByUserCode(userCode: string): DeviceGrant | null {
    const deviceCode = this.#userCodeIndex.get(userCode);
    return deviceCode === undefined ? null : this.findByDeviceCode(deviceCode);
  }

  update(grant: DeviceGrant): void {
    this.#byDeviceCode.set(grant.device_code, grant);
  }

  /**
   * Drop grants past their deadline.
   *
   * Without this the maps grow without bound in a long-lived dev server. Both
   * indexes must be cleared together or the user_code index leaks entries
   * pointing at deleted grants.
   */
  prune(now: number): void {
    for (const [deviceCode, grant] of this.#byDeviceCode) {
      if (now >= grant.expiresAt) {
        this.#byDeviceCode.delete(deviceCode);
        this.#userCodeIndex.delete(grant.user_code);
      }
    }
  }

  /** Test affordance: current grant count. */
  get size(): number {
    return this.#byDeviceCode.size;
  }
}
