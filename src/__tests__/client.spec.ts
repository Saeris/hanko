import { describe, expect, it, vi } from "vite-plus/test";
import {
  DeviceAuthClient,
  pollUntilAuthorized,
  requestDeviceAuthorization,
  sleep,
  type PollHooks
} from "../client/index.js";
import { DEVICE_CODE_GRANT_TYPE } from "../types.js";

/** Queue of canned token-endpoint responses. */
const stubFetch = (
  responses: object[]
): { impl: typeof fetch; calls: { body: URLSearchParams }[] } => {
  const calls: { body: URLSearchParams }[] = [];
  let index = 0;
  const impl = vi.fn<typeof fetch>(async (_url, init) => {
    calls.push({ body: init?.body as URLSearchParams });
    const payload = responses[Math.min(index++, responses.length - 1)];
    return {
      ok: true,
      json: async (): Promise<object | undefined> => payload
    } as Response;
  });
  return { impl, calls };
};

/** Queue of real HTTP responses, for tests where the status or a non-JSON body matters. */
const stubHttp = (replies: [status: number, body: string][]) => {
  let index = 0;
  return vi.fn<typeof fetch>(async () => {
    const [status, body] = replies[Math.min(index++, replies.length - 1)];
    return new Response(body, { status });
  });
};

const TOKEN_REPLY: [number, string] = [200, `{"access_token":"tok"}`];

/** Enforces the receiver the way a browser's native fetch does. */
async function strictFetch(this: unknown): Promise<Response> {
  if (this !== undefined && this !== globalThis) {
    throw new TypeError(`Illegal invocation`);
  }
  return new Response(TOKEN_REPLY[1]);
}

/** Start a flow against a server that answers 200 with `body`. */
const request = async (body: object) =>
  requestDeviceAuthorization({
    authorizationUrl: `https://example.com/authorize`,
    fetchImpl: stubHttp([[200, JSON.stringify(body)]])
  });

/**
 * Instant sleep that records what the loop *would* have waited.
 *
 * Lets the growing intervals be asserted directly instead of inferred from
 * callbacks — and keeps the suite from actually waiting them out.
 */
const recordingSleep = () => {
  const delays: number[] = [];
  const impl = async (ms: number, signal?: AbortSignal) => {
    delays.push(ms);
    if (signal?.aborted) return;
    await Promise.resolve();
  };
  return { impl, delays };
};

/**
 * A realistic 5s interval, but the wait is stubbed out by default so the suite
 * runs instantly. Tests that assert cadence override `sleepImpl` with a
 * recording sleeper; the abort test overrides it back to the real one.
 */
const base = {
  tokenUrl: `https://example.com/token`,
  deviceCode: `dev-code`,
  interval: 5,
  expiresIn: 900,
  sleepImpl: async () => {
    await Promise.resolve();
  }
};

describe(`pollUntilAuthorized`, () => {
  it(`keeps polling through pending and resolves with the host's payload`, async () => {
    // WHY: the pass-through is deliberate — hanko does not mint sessions, it
    // carries whatever credential the host app returns. Parsing or reshaping
    // it here would couple the library to one auth provider.
    const { impl } = stubFetch([
      { error: `authorization_pending` },
      { error: `authorization_pending` },
      { access_token: `tok`, token_type: `Bearer` }
    ]);

    const outcome = await pollUntilAuthorized({ ...base, fetchImpl: impl });

    expect(outcome).toEqual({
      status: `authorized`,
      tokens: { access_token: `tok`, token_type: `Bearer` }
    });
  });

  it(`sends the spec's grant type`, async () => {
    // WHY: a compliant OAuth server rejects anything else, and the failure is
    // an opaque invalid_request rather than a useful message.
    const { impl, calls } = stubFetch([{ access_token: `tok` }]);
    await pollUntilAuthorized({
      ...base,
      clientId: `taproom-tv`,
      fetchImpl: impl
    });

    expect(calls[0].body.get(`grant_type`)).toBe(DEVICE_CODE_GRANT_TYPE);
    expect(calls[0].body.get(`device_code`)).toBe(`dev-code`);
    expect(calls[0].body.get(`client_id`)).toBe(`taproom-tv`);
  });

  it(`adds 5 seconds per slow_down and never resets`, async () => {
    // WHY: mirrors the server's rule. If the client reset its interval after a
    // successful poll it would immediately earn another slow_down, ratcheting
    // the cadence up until the code expires.
    const onSlowDown = vi.fn<(interval: number) => void>();
    const sleeper = recordingSleep();
    const { impl } = stubFetch([
      { error: `slow_down` },
      { error: `slow_down` },
      { access_token: `tok` }
    ]);

    await pollUntilAuthorized({
      ...base,
      fetchImpl: impl,
      sleepImpl: sleeper.impl,
      onSlowDown
    });

    expect(onSlowDown.mock.calls.map(([interval]) => interval)).toEqual([
      10, 15
    ]);
    // The waits themselves must grow, not just the reported number.
    expect(sleeper.delays).toEqual([5000, 10_000, 15_000]);
  });

  it(`stops on denial`, async () => {
    const { impl, calls } = stubFetch([{ error: `access_denied` }]);
    await expect(
      pollUntilAuthorized({ ...base, fetchImpl: impl })
    ).resolves.toEqual({
      status: `denied`
    });
    expect(calls).toHaveLength(1);
  });

  it(`stops on server-reported expiry`, async () => {
    const { impl } = stubFetch([{ error: `expired_token` }]);
    await expect(
      pollUntilAuthorized({ ...base, fetchImpl: impl })
    ).resolves.toEqual({
      status: `expired`
    });
  });

  it(`gives up at its own deadline even if the server never says so`, async () => {
    // WHY: a screen left polling a dead code forever is both a support call and
    // needless load. The client owns its deadline independently.
    const { impl } = stubFetch([{ error: `authorization_pending` }]);
    const sleeper = recordingSleep();
    let current = 0;

    const outcome = await pollUntilAuthorized({
      ...base,
      expiresIn: 10,
      fetchImpl: impl,
      sleepImpl: sleeper.impl,
      now: () => {
        current += 20_000;
        return current;
      }
    });

    expect(outcome).toEqual({ status: `expired` });
  });

  it(`backs off exponentially on network failure without ending the flow`, async () => {
    // WHY: venue wifi drops. A blip must not look like denial — the user has
    // done nothing wrong and the code is still valid. Note this is exponential,
    // unlike slow_down's fixed +5s: congestion, not server policy.
    const onSlowDown = vi.fn<(interval: number) => void>();
    const sleeper = recordingSleep();
    let call = 0;
    const impl = vi.fn<typeof fetch>(async () => {
      call += 1;
      if (call <= 2) throw new Error(`network down`);
      return {
        ok: true,
        json: async (): Promise<object> => ({ access_token: `tok` })
      } as Response;
    });

    const outcome = await pollUntilAuthorized({
      ...base,
      interval: 1,
      fetchImpl: impl,
      sleepImpl: sleeper.impl,
      onSlowDown
    });

    expect(outcome).toMatchObject({ status: `authorized` });
    // Doubling, not +5s — this is congestion, not server policy.
    expect(sleeper.delays).toEqual([1000, 2000, 4000]);
    // Recovery is silent: a transient blip is not a cadence change the UI
    // should announce.
    expect(onSlowDown).not.toHaveBeenCalled();
  });

  it(`aborts promptly when the screen is dismissed`, async () => {
    // WHY: without wiring abort into the sleep, the loop finishes a full
    // interval before noticing — on a 15s cadence that is a visibly stuck UI.
    const controller = new AbortController();
    const { impl } = stubFetch([{ error: `authorization_pending` }]);

    // Deliberately uses a REAL timer that honors the signal — the same shape as
    // the library's own sleep. An instant stub would bypass the very behavior
    // under test.
    const pending = pollUntilAuthorized({
      ...base,
      interval: 30,
      fetchImpl: impl,
      signal: controller.signal,
      // The library's own sleep — the behavior under test is that IT honors
      // the signal, so substituting a stub would prove nothing.
      sleepImpl: sleep
    });
    controller.abort();

    // Resolves immediately rather than after 30s — that IS the assertion.
    await expect(pending).resolves.toEqual({ status: `aborted` });
  }, 1000);

  it(`never signs in on a server failure, and recovers when the server does`, async () => {
    // WHY: a 500 or a proxy page has no `error` field, which is also what success looks like. Reading it as success puts a signed-in screen in front of someone who never approved anything; ending the flow would discard a code that is still valid.
    const onNetworkError = vi.fn<NonNullable<PollHooks[`onNetworkError`]>>();
    const sleeper = recordingSleep();
    const impl = stubHttp([
      [500, `{"message":"boom"}`],
      [429, `{"error":"rate_limited"}`],
      [502, `<html>Bad gateway</html>`],
      TOKEN_REPLY
    ]);

    const outcome = await pollUntilAuthorized({
      ...base,
      fetchImpl: impl,
      sleepImpl: sleeper.impl,
      hooks: { onNetworkError }
    });

    expect(outcome).toEqual({
      status: `authorized`,
      tokens: { access_token: `tok` }
    });
    expect(sleeper.delays).toEqual([5000, 10_000, 20_000, 40_000]);
    expect(onNetworkError).toHaveBeenCalledTimes(3);
  });

  it(`stops on a client error that carries no OAuth error, whatever its body`, async () => {
    // WHY: a 404 means the device is misconfigured. It is neither a sign-in nor something a later poll can fix, so the caller has to hear about it now rather than when the code expires.
    for (const body of [`{"message":"Not found"}`, `<html>Not found</html>`]) {
      const impl = stubHttp([[404, body], TOKEN_REPLY]);

      await expect(
        pollUntilAuthorized({ ...base, fetchImpl: impl })
      ).resolves.toEqual({ status: `failed`, error: { code: `http_404` } });
      expect(impl).toHaveBeenCalledOnce();
    }
  });

  it(`follows the spec's error codes whatever status carries them`, async () => {
    // WHY: RFC 8628 sends "keep going" as a 400, so judging by status alone would end every flow on its first poll. A 429 that says `slow_down` must get the spec's fixed +5s rather than the outage backoff.
    const sleeper = recordingSleep();
    const impl = stubHttp([
      [400, `{"error":"authorization_pending"}`],
      // Twice, because from 5s a single +5 and a single doubling both give 10s.
      [429, `{"error":"slow_down"}`],
      [429, `{"error":"slow_down"}`],
      TOKEN_REPLY
    ]);

    const outcome = await pollUntilAuthorized({
      ...base,
      fetchImpl: impl,
      sleepImpl: sleeper.impl
    });

    expect(outcome).toMatchObject({ status: `authorized` });
    expect(sleeper.delays).toEqual([5000, 5000, 10_000, 15_000]);
  });

  it(`keeps going when the connection drops partway through an error response`, async () => {
    // WHY: every pending poll is a 400, so a drop while reading one is ordinary bad wifi. Mistaking it for a 400 with an unreadable body would end a valid flow.
    const dropped = new Response(null, { status: 400 });
    vi.spyOn(dropped, `json`).mockRejectedValue(new TypeError(`terminated`));
    const impl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(dropped)
      .mockResolvedValueOnce(new Response(TOKEN_REPLY[1]));

    await expect(
      pollUntilAuthorized({ ...base, fetchImpl: impl })
    ).resolves.toMatchObject({ status: `authorized` });
  });

  it(`does not sign in on a 2xx that carries no credential`, async () => {
    // WHY: the payload's shape belongs to the host, so the client cannot demand a particular field, but an empty one leaves the device "signed in" with nothing to sign in with.
    const impl = stubHttp([[200, `{}`], [200, `[]`], TOKEN_REPLY]);

    await expect(
      pollUntilAuthorized({ ...base, fetchImpl: impl })
    ).resolves.toEqual({
      status: `authorized`,
      tokens: { access_token: `tok` }
    });
  });

  it(`stops on a fatal OAuth error and tells the caller which one`, async () => {
    // WHY: RFC 8628 §3.5 continues only on `authorization_pending` and `slow_down`. The token queued behind the error proves the client did not ask again.
    const impl = stubHttp([
      [
        400,
        `{"error":"invalid_grant","error_description":"proof key does not match"}`
      ],
      TOKEN_REPLY
    ]);

    await expect(
      pollUntilAuthorized({ ...base, fetchImpl: impl })
    ).resolves.toEqual({
      status: `failed`,
      error: { code: `invalid_grant`, description: `proof key does not match` }
    });
    expect(impl).toHaveBeenCalledOnce();
  });

  it(`calls fetch without a receiver, as browsers require`, async () => {
    // WHY: a browser's native fetch throws "Illegal invocation" when called as a method of another object. The loop would take that for bad wifi and back off until the code expired, so no browser could ever sign in. Node's fetch does not reliably enforce this, hence the strict stand-in.
    // Sleeping advances the clock, so a client that never gets through expires instead of hanging the suite.
    let clock = 0;

    const outcome = await pollUntilAuthorized({
      ...base,
      fetchImpl: strictFetch,
      now: () => clock,
      sleepImpl: async (ms) => {
        clock += ms;
        await Promise.resolve();
      }
    });

    expect(outcome).toMatchObject({ status: `authorized` });
  });

  it(`waits the spec's 5 seconds when the server names no interval`, async () => {
    // WHY: RFC 8628 §3.2 makes `interval` optional and the 5s default a MUST. Without it the wait is NaN, which a timer treats as zero, so the device hammers the token endpoint as fast as it answers.
    const sleeper = recordingSleep();
    const { impl } = stubFetch([
      { error: `slow_down` },
      { access_token: `tok` }
    ]);

    await pollUntilAuthorized({
      ...base,
      interval: undefined,
      fetchImpl: impl,
      sleepImpl: sleeper.impl
    });

    expect(sleeper.delays).toEqual([5000, 10_000]);
  });
});

describe(`deviceAuthClient`, () => {
  it(`keeps waiting when the wall clock jumps`, async () => {
    // WHY: a Raspberry Pi has no battery-backed clock, so it boots with the wrong time and jumps, often by months, when NTP answers. Timing the deadline by that clock would expire a code that is seconds old, on exactly the hardware this client is for.
    const wallClock = vi.spyOn(Date, `now`).mockReturnValue(0);
    const { impl } = stubFetch([
      { error: `authorization_pending` },
      { access_token: `tok` }
    ]);

    const outcome = await pollUntilAuthorized({
      ...base,
      fetchImpl: impl,
      onPending: () => {
        wallClock.mockReturnValue(1_700_000_000_000);
      }
    });
    wallClock.mockRestore();

    expect(outcome).toMatchObject({ status: `authorized` });
  });

  it(`delivers the tokens even when every hook fails`, async () => {
    // WHY: the server hands an approval over once. If a hook that repaints the screen throws at that moment and the error escapes, the tokens are gone and the user has to start again.
    const failure = new Error(`render failed`);
    const onHookError = vi.fn<NonNullable<PollHooks[`onHookError`]>>();
    const fail = (): never => {
      throw failure;
    };
    const impl = stubHttp([
      [400, `{"error":"authorization_pending"}`],
      [400, `{"error":"slow_down"}`],
      [500, ``],
      TOKEN_REPLY
    ]);

    await expect(
      pollUntilAuthorized({
        ...base,
        fetchImpl: impl,
        hooks: {
          onTransition: fail,
          onPending: fail,
          onSlowDown: fail,
          // oxlint-disable-next-line typescript/no-misused-promises -- the mistake under test: TypeScript alone accepts it
          onNetworkError: async () => Promise.reject(failure),
          onHookError
        }
      })
    ).resolves.toEqual({
      status: `authorized`,
      tokens: { access_token: `tok` }
    });
    expect(onHookError).toHaveBeenCalledWith(failure);
  });

  it(`refuses an interval that cannot be waited out`, () => {
    // WHY: a timer treats zero, a negative and NaN alike as "now", so the device would hammer the token endpoint as fast as it answers. `requestDeviceAuthorization` rejects these, but the interval can also be passed directly.
    for (const interval of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => new DeviceAuthClient({ ...base, interval }),
        `interval: ${interval}`
      ).toThrow(RangeError);
    }
  });
});

describe(`requestDeviceAuthorization`, () => {
  const valid = {
    device_code: `dev-code`,
    user_code: `WDJB-MJHT`,
    verification_uri: `https://example.com/link`,
    expires_in: 900,
    interval: 5
  };

  it(`rejects a response without every field the spec requires`, async () => {
    // WHY: without `verification_uri` the screen shows a QR for "undefined", and without a numeric `expires_in` the deadline is NaN and the loop never gives up. Failing here names the broken server instead.
    await expect(request(valid)).resolves.toEqual(valid);

    for (const field of [
      `device_code`,
      `user_code`,
      `verification_uri`,
      `expires_in`
    ]) {
      // `undefined` is dropped by JSON.stringify, so this covers missing as well as mistyped.
      for (const value of [undefined, null, {}]) {
        await expect(
          request({ ...valid, [field]: value }),
          `${field}: ${JSON.stringify(value)}`
        ).rejects.toThrow(/unexpected body/u);
      }
    }
  });

  it(`fills in the spec's 5 seconds when the server omits the interval`, async () => {
    // WHY: the field is optional on the wire but the return type promises a number, so callers pass it on or do arithmetic with it unchecked.
    const { interval: _, ...withoutInterval } = valid;

    await expect(request(withoutInterval)).resolves.toEqual(valid);
    // A server that does name one is obeyed.
    await expect(request({ ...valid, interval: 12 })).resolves.toMatchObject({
      interval: 12
    });
  });

  it(`rejects an interval that cannot be waited out`, async () => {
    // WHY: zero, a negative or a non-number all end up as a timer that fires at once. Only absence has a default in the spec; anything else is a broken server, reported like any other mistyped field.
    for (const interval of [0, -5, `5`, null]) {
      await expect(
        request({ ...valid, interval }),
        `interval: ${JSON.stringify(interval)}`
      ).rejects.toThrow(/unexpected body/u);
    }

    // Overflows to Infinity when parsed, which JSON.stringify cannot produce.
    const overflowing = JSON.stringify(valid).replace(
      `"interval":5`,
      `"interval":1e999`
    );
    await expect(
      requestDeviceAuthorization({
        authorizationUrl: `https://example.com/authorize`,
        fetchImpl: stubHttp([[200, overflowing]])
      })
    ).rejects.toThrow(/unexpected body/u);
  });
});
