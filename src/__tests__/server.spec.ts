import { describe, expect, it, vi } from "vite-plus/test";
import { InvalidApprovalError } from "../server.js";
import type { GrantHooks } from "../hooks.js";
import { normalizeUserCode } from "../codes.js";
import {
  PausableStore,
  STORES,
  createClock,
  setupServer as setup
} from "./support.js";

describe(`requestAuthorization`, () => {
  it(`returns every field the device needs to render the sign-in screen`, async () => {
    // WHY: the TV screen shows the code, the URL, and a QR built from
    // verification_uri_complete. A missing field means a blank region on a
    // screen nobody can interact with to recover.
    const { server } = setup();
    const res = await server.requestAuthorization();

    // Non-empty rather than merely present: an empty string would render a
    // blank code on the TV and still satisfy a truthiness check on the key.
    expect(res.device_code.length).toBeGreaterThan(0);
    expect(res.user_code.length).toBeGreaterThan(0);
    expect(res.verification_uri).toBe(`https://example.com/link`);
    expect(res.verification_uri_complete).toContain(`user_code=`);
    // Ten minutes: long enough to fetch a phone and sign in on it, short enough to limit what a phished code is worth.
    expect(res.expires_in).toBe(600);
    expect(res.interval).toBe(5);
  });

  it(`embeds the displayed code in the QR target`, async () => {
    // WHY: scanning the QR must land the user on a page already scoped to THIS
    // device. If the embedded code drifted from the displayed one, the user
    // would be asked to approve a code that does not match their screen — the
    // exact condition §5.4's confirmation step exists to catch.
    const { server } = setup();
    const res = await server.requestAuthorization();
    const embedded = new URL(res.verification_uri_complete!).searchParams.get(
      `user_code`
    );
    expect(embedded).toBe(res.user_code);
  });

  it(`stores the code normalized so lookup is display-format agnostic`, async () => {
    // WHY: the wire shows `WDJB-MJHT`; a user may type `wdjb mjht`. Storing the
    // normalized form means the separator can change later without orphaning
    // in-flight grants.
    const { server, store } = setup();
    const res = await server.requestAuthorization();
    expect(
      store.findByUserCode(normalizeUserCode(res.user_code))
    ).not.toBeNull();
  });

  it(`honors a custom QR URL builder`, async () => {
    const { server } = setup({
      buildVerificationUriComplete: (code, uri) => `${uri}/${code}`
    });
    const res = await server.requestAuthorization();
    expect(res.verification_uri_complete).toBe(
      `https://example.com/link/${res.user_code}`
    );
  });
});

describe(`poll`, () => {
  it(`reports pending until someone approves`, async () => {
    const { server, clock } = setup();
    const res = await server.requestAuthorization();

    const first = await server.poll(res.device_code);
    expect(first).toEqual({
      status: `pending`,
      error: `authorization_pending`
    });

    clock.advanceSeconds(5);
    const second = await server.poll(res.device_code);
    expect(second.status).toBe(`pending`);
  });

  it(`returns who approved and for which client, so the host can mint a session`, async () => {
    // WHY: this hand-off IS the library's purpose — carrying an opaque identity
    // from the phone that authenticated to the TV that could not.
    const { server } = setup();
    const res = await server.requestAuthorization({
      clientId: `taproom-tv`,
      scope: `display`
    });
    await server.approve(res.user_code, { subject: `did:plc:example` });

    await expect(server.poll(res.device_code)).resolves.toEqual({
      status: `approved`,
      subject: `did:plc:example`,
      data: undefined,
      clientId: `taproom-tv`,
      scope: `display`
    });
  });

  it(`refuses to hand out the subject twice`, async () => {
    // WHY: a device_code is a bearer credential. If a replayed poll kept
    // returning the subject, anyone who captured it could mint sessions
    // indefinitely. Redemption — not approval — must be terminal.
    const { server } = setup();
    const res = await server.requestAuthorization();
    await server.approve(res.user_code, { subject: `did:plc:example` });

    expect((await server.poll(res.device_code)).status).toBe(`approved`);
    await expect(server.poll(res.device_code)).resolves.toEqual({
      status: `expired`,
      error: `expired_token`
    });
  });

  it(`raises the interval by exactly 5 seconds when polled too fast`, async () => {
    // WHY: RFC 8628 §3.5 mandates "increased by 5 seconds for this and all
    // subsequent requests" — additive and sticky, NOT exponential backoff
    // (which the spec reserves for connection timeouts). Getting this wrong
    // makes a compliant client and this server disagree about cadence.
    const { server, clock } = setup();
    const res = await server.requestAuthorization();

    await server.poll(res.device_code);
    clock.advanceSeconds(1);

    const tooFast = await server.poll(res.device_code);
    expect(tooFast).toEqual({
      status: `slow_down`,
      error: `slow_down`,
      interval: 10
    });

    clock.advanceSeconds(1);
    const stillTooFast = await server.poll(res.device_code);
    expect(stillTooFast).toMatchObject({ status: `slow_down`, interval: 15 });
  });

  it(`does not penalize a client that waits its turn`, async () => {
    const { server, clock } = setup();
    const res = await server.requestAuthorization();
    await server.poll(res.device_code);

    clock.advanceSeconds(5);
    expect((await server.poll(res.device_code)).status).toBe(`pending`);
  });

  it(`expires on read rather than relying on a sweeper`, async () => {
    // WHY: serverless instances die and TVs outlive any timer we set. If expiry
    // were only enforced by a background job, a grant could be observed as
    // pending — and approved — long past its deadline, defeating the short
    // lifetime that limits phishing value.
    const { server, clock } = setup();
    const res = await server.requestAuthorization();

    clock.advanceSeconds(601);
    await expect(server.poll(res.device_code)).resolves.toEqual({
      status: `expired`,
      error: `expired_token`
    });
  });

  it(`reports denial so the device stops polling`, async () => {
    const { server } = setup();
    const res = await server.requestAuthorization();
    await server.deny(res.user_code);

    await expect(server.poll(res.device_code)).resolves.toEqual({
      status: `denied`,
      error: `access_denied`
    });
  });

  it(`does not reveal whether an unknown device code ever existed`, async () => {
    // WHY: answering "not found" differently from "expired" would let an
    // attacker probe which device codes are live. Both collapse to
    // expired_token.
    const { server } = setup();
    await expect(server.poll(`totally-made-up`)).resolves.toEqual({
      status: `expired`,
      error: `expired_token`
    });
  });
});

describe(`approve / deny`, () => {
  it(`accepts the code as the user actually typed it`, async () => {
    // WHY: the approving device is a phone. Users paste with stray whitespace,
    // keyboards lowercase, and the dash may or may not survive. All of these
    // must resolve to the same grant or the flow dead-ends with no explanation.
    const { server } = setup();
    const res = await server.requestAuthorization();
    const messy = ` ${res.user_code.toLowerCase().replace(`-`, ` `)} `;

    await expect(
      server.approve(messy, { subject: `did:plc:example` })
    ).resolves.toMatchObject({
      ok: true
    });
  });

  it(`refuses an unknown code`, async () => {
    const { server } = setup();
    await expect(
      server.approve(`ZZZZ-ZZZZ`, { subject: `did:plc:x` })
    ).resolves.toMatchObject({
      ok: false,
      reason: `not_found`
    });
  });

  it(`refuses to approve an expired grant`, async () => {
    // WHY: short lifetimes are the mitigation for a phished code. Approving
    // past the deadline would restore exactly the value an attacker wants.
    const { server, clock } = setup();
    const res = await server.requestAuthorization();
    clock.advanceSeconds(601);

    await expect(
      server.approve(res.user_code, { subject: `did:plc:x` })
    ).resolves.toMatchObject({
      ok: false,
      reason: `expired`
    });
  });

  it(`refuses to re-decide a resolved grant`, async () => {
    // WHY: without this, a denied grant could be flipped to approved by a
    // second request — a trivial way to override the user's refusal.
    const { server } = setup();
    const res = await server.requestAuthorization();
    await server.deny(res.user_code);

    await expect(
      server.approve(res.user_code, { subject: `did:plc:x` })
    ).resolves.toMatchObject({
      ok: false,
      reason: `already_resolved`
    });
  });

  it(`keeps concurrent flows independent`, async () => {
    // WHY: a taproom may bring several screens online at once. Approving one
    // must not authorize the others.
    const { server } = setup();
    const a = await server.requestAuthorization();
    const b = await server.requestAuthorization();

    await server.approve(a.user_code, { subject: `did:plc:a` });

    await expect(server.poll(a.device_code)).resolves.toMatchObject({
      subject: `did:plc:a`
    });
    expect((await server.poll(b.device_code)).status).toBe(`pending`);
  });
});

describe(`lookup`, () => {
  it(`returns the code exactly as the device shows it, so the two can be compared by eye`, async () => {
    // WHY: RFC 8628 §3.3.1 asks the user to check the code against the device's screen. Showing `WDJBMJHT` next to a screen that says `WDJB-MJHT` makes people hunt for a difference that is not there, and teaches them to wave real ones through.
    for (const userCode of [undefined, { separator: ` `, groupSize: 2 }]) {
      const { server } = setup({ userCode });
      const res = await server.requestAuthorization();
      const found = await server.lookup(normalizeUserCode(res.user_code));
      expect(found?.userCode).toBe(res.user_code);
    }
  });

  it(`returns only what an approval page may show`, async () => {
    // WHY: `device_code` redeems the grant. An approval page that returned the stored record to the browser would let anyone who can resolve a code take the session. The exact match keeps a field added to the record later from leaking through here.
    const { server, clock } = setup();
    const res = await server.requestAuthorization({
      clientId: `taproom-tv`,
      scope: `display`
    });
    clock.advanceSeconds(100.5);

    await expect(server.lookup(res.user_code)).resolves.toEqual({
      userCode: res.user_code,
      clientId: `taproom-tv`,
      scope: `display`,
      expiresInSeconds: 500
    });
  });

  it(`answers null for every code that cannot be approved`, async () => {
    // WHY: one answer for unknown, decided and expired codes, so a page built on this cannot be used to find out which codes are real.
    const { server, clock } = setup();
    const expired = await server.requestAuthorization();
    clock.advanceSeconds(300);
    const approved = await server.requestAuthorization();
    const denied = await server.requestAuthorization();
    await server.approve(approved.user_code, { subject: `a` });
    await server.deny(denied.user_code);
    clock.advanceSeconds(300);

    for (const code of [
      `ZZZZ-ZZZZ`,
      expired.user_code,
      approved.user_code,
      denied.user_code
    ]) {
      await expect(server.lookup(code)).resolves.toBeNull();
    }
  });

  it(`keeps the device code out of every decision result`, async () => {
    // WHY: hosts return these objects from their approval endpoint. This used to carry the whole grant, device code included.
    const { server } = setup();
    const res = await server.requestAuthorization();

    await expect(
      server.approve(res.user_code, { subject: `a` })
    ).resolves.toEqual({ ok: true });
    await expect(server.deny(res.user_code)).resolves.toEqual({
      ok: false,
      reason: `already_resolved`
    });
  });
});

/** Shaped like a schema library's `parse`: returns the typed value or throws. */
const parseApproval = (value: unknown): { venue: string } => {
  if (
    typeof value !== `object` ||
    value === null ||
    !(`venue` in value) ||
    typeof value.venue !== `string`
  ) {
    throw new TypeError(`venue is required`);
  }
  return { venue: value.venue.toUpperCase() };
};

describe(`approval data`, () => {
  it(`carries what was approved to the device, parsed`, async () => {
    // WHY: an approval can hand over configuration rather than an identity. Without a place for it, hosts packed JSON into `subject`.
    const { server } = setup({ parseApproval });
    const res = await server.requestAuthorization();
    await server.approve(res.user_code, {
      subject: `did:plc:a`,
      data: { venue: `taproom` }
    });

    const result = await server.poll(res.device_code);
    // Reading `venue` without a cast is part of the assertion: the type comes from `parseApproval`.
    expect(result.status === `approved` && result.data.venue).toBe(`TAPROOM`);
  });

  it(`accepts a parser that changes the value's type`, async () => {
    // WHY: form fields arrive as strings, so parsers convert. Storing the converted value would make the second run refuse the first one's output, after the user has already approved.
    const { server } = setup({
      parseApproval: (value) => {
        if (typeof value !== `string`) throw new TypeError(`not a string`);
        return Number(value);
      }
    });
    const res = await server.requestAuthorization();
    await server.approve(res.user_code, { subject: `a`, data: `3` });

    await expect(server.poll(res.device_code)).resolves.toMatchObject({
      status: `approved`,
      data: 3
    });
  });

  it(`refuses an invalid payload without spending the code`, async () => {
    // WHY: the user is standing in front of the screen. A form mistake has to be correctable, not cost them a new code.
    const { server } = setup({ parseApproval });
    const res = await server.requestAuthorization();

    for (const data of [undefined, { venue: 7 }]) {
      const attempt = server.approve(res.user_code, { subject: `a`, data });
      await expect(attempt).rejects.toBeInstanceOf(InvalidApprovalError);
      await expect(attempt).rejects.toMatchObject({
        cause: new TypeError(`venue is required`)
      });
    }
    await expect(
      server.approve(res.user_code, {
        subject: `a`,
        data: { venue: `taproom` }
      })
    ).resolves.toEqual({ ok: true });
  });

  it(`never hands the device data that no longer parses, and settles the grant`, async () => {
    // WHY: the shape can change between approval and poll, through a deploy or another writer to the store. The device must get a fresh start rather than a payload its host has disowned, and a later poll must not succeed.
    const onInvalid = vi.fn<NonNullable<GrantHooks[`onInvalid`]>>();
    const onRedeemed = vi.fn<NonNullable<GrantHooks[`onRedeemed`]>>();
    let accepts = true;
    const { server } = setup({
      hooks: { onInvalid, onRedeemed },
      parseApproval: (value) => {
        if (!accepts) throw new TypeError(`changed`);
        return value;
      }
    });
    const res = await server.requestAuthorization();
    await server.approve(res.user_code, { subject: `a`, data: { old: 1 } });

    accepts = false;
    const expired = { status: `expired`, error: `expired_token` };
    await expect(server.poll(res.device_code)).resolves.toEqual(expired);
    expect(onInvalid).toHaveBeenCalledExactlyOnceWith(
      new TypeError(`changed`),
      expect.objectContaining({ status: `consumed` })
    );
    expect(onRedeemed).not.toHaveBeenCalled();

    accepts = true;
    await expect(server.poll(res.device_code)).resolves.toEqual(expired);
  });
});

describe(`client binding`, () => {
  it(`refuses another client's poll and leaves the approval for the right one`, async () => {
    // WHY: RFC 6749 §5.2 gives `invalid_grant` for a grant issued to another client. If the refusal also spent the grant, any holder of a leaked device code could cancel the real sign-in.
    const { server } = setup();
    const res = await server.requestAuthorization({ clientId: `taproom-tv` });
    await server.approve(res.user_code, { subject: `a` });

    await expect(
      server.poll(res.device_code, { clientId: `other` })
    ).resolves.toEqual({ status: `invalid`, error: `invalid_grant` });
    // `null` is a request that named no client, as opposed to a caller that does not check.
    await expect(
      server.poll(res.device_code, { clientId: null })
    ).resolves.toEqual({ status: `invalid`, error: `invalid_request` });

    await expect(
      server.poll(res.device_code, { clientId: `taproom-tv` })
    ).resolves.toMatchObject({ status: `approved` });
  });

  it(`does not count a refused poll against the device's interval`, async () => {
    // WHY: "untouched" includes the pacing. Otherwise a stranger could slow a device down until its code expired.
    const { server } = setup();
    const res = await server.requestAuthorization({ clientId: `taproom-tv` });
    await server.poll(res.device_code, { clientId: `other` });

    await expect(
      server.poll(res.device_code, { clientId: `taproom-tv` })
    ).resolves.toMatchObject({ status: `pending` });
  });

  it(`lets a core caller that tracks no clients poll without naming one`, async () => {
    // WHY: a device that is its own server has one client, itself. It must not have to prove that to itself.
    const { server } = setup();
    const bound = await server.requestAuthorization({ clientId: `board` });
    const unbound = await server.requestAuthorization();

    await expect(server.poll(bound.device_code)).resolves.toMatchObject({
      status: `pending`
    });
    await expect(
      server.poll(unbound.device_code, { clientId: `board` })
    ).resolves.toMatchObject({ status: `pending` });
  });
});

describe(`verification link`, () => {
  it(`needs no configured link when every request brings its own`, async () => {
    // WHY: a device on a LAN learns its own address at runtime. Making it configure a placeholder invites the placeholder onto a screen.
    const { server } = setup({ verificationUri: undefined });
    await expect(
      server.requestAuthorization({ verificationUri: `http://board.local/l` })
    ).resolves.toMatchObject({ verification_uri: `http://board.local/l` });
  });

  it(`fails where the link is missing rather than on the screen`, async () => {
    // WHY: a QR for "undefined" scans as a dead link, on a device nobody can debug.
    const { server, store } = setup({ verificationUri: undefined });
    await expect(server.requestAuthorization()).rejects.toThrow(
      /verificationUri/u
    );
    expect(store.size).toBe(0);
  });
});

describe(`hooks`, () => {
  it(`keeps an approval, and its redemption, when a hook throws`, async () => {
    // WHY: hooks are telemetry and side effects. A logger that is down must not cost a sign-in, and after redemption there is no second chance to deliver it.
    const failure = new Error(`logger is down`);
    const onHookError = vi.fn<NonNullable<GrantHooks[`onHookError`]>>();
    const { server } = setup({
      hooks: {
        onHookError,
        onTransition: () => {
          throw failure;
        },
        // An async hook fails later, as a rejection nobody would be handling.
        // oxlint-disable-next-line typescript/no-misused-promises -- the mistake under test: TypeScript alone accepts it
        onApproved: async () => Promise.reject(failure),
        onRedeemed: () => {
          throw failure;
        }
      }
    });
    const res = await server.requestAuthorization();

    await expect(
      server.approve(res.user_code, { subject: `a` })
    ).resolves.toEqual({ ok: true });
    await expect(server.poll(res.device_code)).resolves.toMatchObject({
      status: `approved`,
      subject: `a`
    });
    expect(onHookError.mock.calls.map(([error]) => error)).toEqual([
      failure,
      failure,
      failure,
      failure
    ]);
  });

  it(`survives a hook-error reporter that fails itself, at once or later`, async () => {
    // WHY: an unhandled rejection ends a Node process. An error reporter is often an async call to a logging service, so it fails exactly when the rest is failing too, and one bad telemetry call would take down every sign-in in flight.
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on(`unhandledRejection`, unhandled);
    const failure = new Error(`logger is down`);
    const reporters: NonNullable<GrantHooks[`onHookError`]>[] = [
      () => {
        throw failure;
      },
      // oxlint-disable-next-line typescript/no-misused-promises -- the mistake under test: TypeScript alone accepts it
      async () => Promise.reject(failure)
    ];
    for (const onHookError of reporters) {
      const { server } = setup({
        hooks: {
          onHookError,
          onApproved: () => {
            throw failure;
          }
        }
      });
      const res = await server.requestAuthorization();
      await expect(
        server.approve(res.user_code, { subject: `a` })
      ).resolves.toEqual({ ok: true });
      await expect(server.poll(res.device_code)).resolves.toMatchObject({
        status: `approved`
      });
    }
    // Node reports these after the microtask queue drains.
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    process.off(`unhandledRejection`, unhandled);

    expect(unhandled).not.toHaveBeenCalled();
  });

  it(`logs a hook failure when nobody is listening for one`, async () => {
    // WHY: surviving the error must not mean hiding it.
    const log = vi.spyOn(console, `error`).mockImplementation(() => {});
    const failure = new Error(`logger is down`);
    const { server } = setup({
      hooks: {
        onDenied: () => {
          throw failure;
        }
      }
    });
    const res = await server.requestAuthorization();
    await server.deny(res.user_code);

    expect(log).toHaveBeenCalledWith(expect.any(String), failure);
    log.mockRestore();
  });

  it(`fires nothing when the store did not take the write`, async () => {
    // WHY: a hook that provisions something for an approval the store never kept leaves the two disagreeing, with no later event to correct it.
    const onTransition = vi.fn<NonNullable<GrantHooks[`onTransition`]>>();
    const { server, store } = setup({ hooks: { onTransition } });
    const res = await server.requestAuthorization();
    vi.spyOn(store, `update`).mockImplementation(() => {
      throw new Error(`store is down`);
    });

    await expect(
      server.approve(res.user_code, { subject: `a` })
    ).rejects.toThrow(`store is down`);
    expect(onTransition).not.toHaveBeenCalled();
  });

  it(`shows an observer the state the grant moved to`, async () => {
    // WHY: an observer that mirrors the grant elsewhere would otherwise always be one step behind.
    const onTransition = vi.fn<NonNullable<GrantHooks[`onTransition`]>>();
    const onApproved = vi.fn<NonNullable<GrantHooks[`onApproved`]>>();
    const { server } = setup({ hooks: { onTransition, onApproved } });
    const res = await server.requestAuthorization();
    await server.approve(res.user_code, { subject: `a`, data: 1 });

    const approved = expect.objectContaining({
      status: `approved`,
      subject: `a`,
      data: 1
    });
    expect(onTransition).toHaveBeenCalledWith(`pending`, `approved`, approved);
    expect(onApproved).toHaveBeenCalledWith(`a`, approved);
  });

  it(`surfaces a refused decision`, async () => {
    // WHY: one is a double tap; a burst of them is a confused caller worth seeing in logs.
    const onRejected = vi.fn<NonNullable<GrantHooks[`onRejected`]>>();
    const { server } = setup({ hooks: { onRejected } });
    const res = await server.requestAuthorization();
    await server.deny(res.user_code);
    await server.approve(res.user_code, { subject: `a` });

    expect(onRejected).toHaveBeenCalledExactlyOnceWith(`denied`, `APPROVE`);
  });
});

describe.each(STORES)(`races: %s store`, (_name, createStore) => {
  const race = (hooks: GrantHooks = {}) => {
    const store = new PausableStore(createStore());
    // The key-value store times its keys with the real clock, so this starts there.
    const clock = createClock(Date.now());
    const { server } = setup({ store, hooks, now: clock.now });
    return { store, clock, server };
  };

  it(`redeems one approval once when two polls arrive together`, async () => {
    // WHY: both polls read "approved" before either writes. Handing it to both mints two sessions from one consent, and one of the pollers may not be the device.
    const onRedeemed = vi.fn<NonNullable<GrantHooks[`onRedeemed`]>>();
    const { store, server } = race({ onRedeemed });
    const res = await server.requestAuthorization();
    await server.approve(res.user_code, { subject: `a` });

    const held = store.holdNextUpdate();
    const first = server.poll(res.device_code);
    await held.reached;
    const second = await server.poll(res.device_code);
    held.release();

    expect(second.status).toBe(`approved`);
    await expect(first).resolves.toEqual({
      status: `expired`,
      error: `expired_token`
    });
    expect(onRedeemed).toHaveBeenCalledOnce();
  });

  it(`keeps an approval that lands while the device is polling`, async () => {
    // WHY: the poll read "pending" and is about to write it back. Doing so would erase the approval: the phone says approved and the screen waits until the code expires.
    const { store, server } = race();
    const res = await server.requestAuthorization();

    const held = store.holdNextUpdate();
    const polling = server.poll(res.device_code);
    await held.reached;
    await server.approve(res.user_code, { subject: `a` });
    held.release();

    await expect(polling).resolves.toMatchObject({
      status: `approved`,
      subject: `a`
    });
  });

  it(`lets the first of two conflicting decisions stand`, async () => {
    // WHY: an approval already in flight must not override a refusal that was recorded first, nor announce itself as if it had.
    const onApproved = vi.fn<NonNullable<GrantHooks[`onApproved`]>>();
    const { store, server } = race({ onApproved });
    const res = await server.requestAuthorization();

    const held = store.holdNextUpdate();
    const approving = server.approve(res.user_code, { subject: `a` });
    await held.reached;
    await server.deny(res.user_code);
    held.release();

    await expect(approving).resolves.toEqual({
      ok: false,
      reason: `already_resolved`
    });
    expect(onApproved).not.toHaveBeenCalled();
    await expect(server.poll(res.device_code)).resolves.toMatchObject({
      status: `denied`
    });
  });

  it(`announces an expiry once when two requests notice it together`, async () => {
    const onExpired = vi.fn<NonNullable<GrantHooks[`onExpired`]>>();
    const { store, clock, server } = race({ onExpired });
    const res = await server.requestAuthorization();
    clock.advanceSeconds(601);

    const held = store.holdNextUpdate();
    const first = server.poll(res.device_code);
    await held.reached;
    await server.lookup(res.user_code);
    held.release();

    await expect(first).resolves.toMatchObject({ status: `expired` });
    expect(onExpired).toHaveBeenCalledOnce();
  });

  it(`gives a device a different code when the one it drew is on another screen`, async () => {
    // WHY: short codes collide. Reusing one would silently disconnect the device already showing it.
    const { server } = race();
    // One byte per character: the first two draws are the same code, the third is not.
    const draws = [0, 0, 1].flatMap((byte) =>
      Array.from({ length: 8 }, () => byte)
    );
    const random = vi
      .spyOn(crypto, `getRandomValues`)
      .mockImplementation((buffer) => {
        if (buffer instanceof Uint8Array) {
          buffer.fill(
            buffer.length === 1 ? draws.shift()! : Math.random() * 256
          );
        }
        return buffer;
      });
    const first = await server.requestAuthorization();
    const second = await server.requestAuthorization();
    random.mockRestore();

    expect(first.user_code).toBe(`BBBB-BBBB`);
    expect(second.user_code).toBe(`CCCC-CCCC`);
    await server.approve(first.user_code, { subject: `a` });
    await expect(server.poll(first.device_code)).resolves.toMatchObject({
      status: `approved`
    });
    await expect(server.poll(second.device_code)).resolves.toMatchObject({
      status: `pending`
    });
  });
});

describe(`a store that never accepts a write`, () => {
  it(`fails the request with a reason instead of hanging it`, async () => {
    // WHY: an adapter that forgets to return `true`, or a code space with no free codes, would otherwise loop forever.
    const { server, store } = setup();
    const res = await server.requestAuthorization();
    vi.spyOn(store, `create`).mockReturnValue(false);
    vi.spyOn(store, `update`).mockReturnValue(false);

    await expect(server.requestAuthorization()).rejects.toThrow(/user code/u);
    await expect(server.poll(res.device_code)).rejects.toThrow(/store/u);
  });

  it(`frees expired codes before drawing a new one`, async () => {
    // WHY: pruning afterwards leaves a dead grant holding its code exactly when the new device needs it. With one possible code, the order decides whether this works at all.
    const { server, clock } = setup();
    const random = vi
      .spyOn(crypto, `getRandomValues`)
      .mockImplementation((buffer) => buffer);
    const first = await server.requestAuthorization();
    clock.advanceSeconds(601);
    const second = await server.requestAuthorization();
    random.mockRestore();

    expect(second.user_code).toBe(first.user_code);
  });
});
