import { describe, expect, it, vi } from "vite-plus/test";
import { createAuthorizationHandler, createHandlers } from "../handlers.js";
import type { HandlerOptions } from "../handlers.js";
import { HankoServer } from "../server.js";
import type { Approval } from "../server.js";
import { DEVICE_CODE_GRANT_TYPE } from "../types.js";
import { KvDeviceGrantStore } from "../stores/kv.js";
import { fakeKv } from "./support.js";

const setup = ({
  subject = `did:plc:example`,
  now,
  parseApproval,
  ...options
}: {
  subject?: string | null;
  now?: () => number;
  parseApproval?: (value: unknown) => unknown;
} & Partial<Omit<HandlerOptions, `server` | `authenticate`>> = {}) => {
  const kv = fakeKv();
  const server = new HankoServer({
    store: new KvDeviceGrantStore({ kv }),
    verificationUri: `https://example.com/link`,
    now,
    parseApproval
  });
  const createSession = vi.fn<(approval: Approval) => unknown>((approval) => ({
    access_token: `tok-${approval.subject}`
  }));
  const handlers = createHandlers({
    server,
    authenticate: () => subject,
    createSession,
    ...options
  });
  return { handlers, kv, createSession };
};

const post = (url: string, body: Record<string, string>): Request =>
  new Request(url, {
    method: `POST`,
    headers: { "content-type": `application/x-www-form-urlencoded` },
    body: new URLSearchParams(body)
  });

/** A well-formed device poll: what a compliant client sends. */
const poll = (
  deviceCode: string,
  extra: Record<string, string> = {}
): Request =>
  post(`https://api.test/device/token`, {
    grant_type: DEVICE_CODE_GRANT_TYPE,
    device_code: deviceCode,
    ...extra
  });

/** A POST whose body and content type are sent exactly as given. */
const raw = (url: string, contentType: string, body: string): Request =>
  new Request(url, {
    method: `POST`,
    headers: { "content-type": contentType },
    body
  });

const startFlow = async (
  handlers: ReturnType<typeof createHandlers>,
  params: Record<string, string> = {}
): Promise<{ device_code: string; user_code: string }> => {
  const response = await handlers.authorize(
    post(`https://api.test/device/authorize`, params)
  );
  return (await response.json()) as {
    device_code: string;
    user_code: string;
  };
};

/** Decide a code the way the approval page does. */
const decide = async (
  handlers: ReturnType<typeof createHandlers>,
  userCode: string,
  fields?: Record<string, string>
): Promise<Response> =>
  handlers.approval(
    post(`https://api.test/link`, {
      user_code: userCode,
      ...(fields ?? { approved: `true` })
    })
  );

/** Everything a caller can observe about a response. */
const observed = async (
  response: Response
): Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
}> => ({
  status: response.status,
  headers: Object.fromEntries(response.headers),
  body: await response.text()
});

describe(`edge handlers`, () => {
  it(`carries a whole flow across separate requests`, async () => {
    // WHY: the point of the edge story. Nothing is held in the instance
    // between calls, so each request rehydrates from the store — which is what
    // lets these run on a worker that may be frozen or replaced mid-flow.
    const { handlers, createSession } = setup();

    const authorized = await handlers.authorize(
      post(`https://api.test/device/authorize`, { client_id: `taproom-tv` })
    );
    const grant = (await authorized.json()) as {
      device_code: string;
      user_code: string;
    };

    const client = { client_id: `taproom-tv` };
    const pending = await handlers.token(poll(grant.device_code, client));
    expect(pending.status).toBe(400);
    await expect(pending.json()).resolves.toEqual({
      error: `authorization_pending`
    });

    const approved = await handlers.approval(
      post(`https://api.test/link`, {
        user_code: grant.user_code,
        approved: `true`
      })
    );
    expect(approved.status).toBe(200);

    const redeemed = await handlers.token(poll(grant.device_code, client));
    await expect(redeemed.json()).resolves.toEqual({
      access_token: `tok-did:plc:example`
    });
    expect(createSession).toHaveBeenCalledWith({
      subject: `did:plc:example`,
      data: undefined,
      clientId: `taproom-tv`,
      scope: undefined
    });
  });

  it(`returns RFC status codes, not 200s`, async () => {
    // WHY: a compliant client reads `error` from a 400 body. Answering 200 for
    // `authorization_pending` would make hanko's server incompatible with any
    // client it did not ship itself.
    const { handlers } = setup();
    const response = await handlers.token(poll(`nope`));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: `expired_token` });
  });

  it(`returns what the approval screen must show, and nothing more`, async () => {
    // WHY: RFC 8628 §3.3.1 asks the server to display the user code so the
    // person can check it matches the device — "The server SHOULD display the
    // user_code to the user and ask them to verify that it matches the
    // user_code being displayed on the device". Withholding it would leave
    // them approving an unlabelled request with nothing to compare.
    //
    // `device_code` is different: it IS the bearer credential. Returning it
    // would let anyone able to resolve a user code redeem the grant instead of
    // the device that started the flow.
    const { handlers } = setup();
    const authorized = await handlers.authorize(
      post(`https://api.test/device/authorize`, { client_id: `demo-tv` })
    );
    const grant = (await authorized.json()) as { user_code: string };

    const lookup = await handlers.approval(
      new Request(
        `https://api.test/link?user_code=${encodeURIComponent(grant.user_code)}`
      )
    );
    const body = (await lookup.json()) as Record<string, unknown>;

    // As the device shows it, dash included: this is one half of a comparison by eye.
    expect(body).toEqual({
      user_code: grant.user_code,
      client_id: `demo-tv`,
      expires_in: expect.any(Number)
    });
  });

  it(`refuses approval from an unauthenticated caller`, async () => {
    // WHY: the trust boundary. The approving device's session is what the TV
    // inherits — an anonymous caller must not be able to grant anything.
    const { handlers } = setup({ subject: null });
    const response = await handlers.approval(
      post(`https://api.test/link`, {
        user_code: `WDJB-MJHT`,
        approved: `true`
      })
    );
    expect(response.status).toBe(401);
  });

  it(`denies when the approval flag is absent`, async () => {
    // WHY: fail closed. A malformed or truncated body must never be read as
    // consent.
    const { handlers } = setup();
    const authorized = await handlers.authorize(
      post(`https://api.test/device/authorize`, {})
    );
    const grant = (await authorized.json()) as {
      device_code: string;
      user_code: string;
    };

    await handlers.approval(
      post(`https://api.test/link`, { user_code: grant.user_code })
    );

    const polled = await handlers.token(poll(grant.device_code));
    await expect(polled.json()).resolves.toEqual({ error: `access_denied` });
  });

  it(`honors a rate limiter on the approval endpoint`, async () => {
    // WHY: RFC 8628 §5.1 REQUIRES rate limiting — the user code is short by
    // design and not brute-force resistant on its own. hanko cannot implement
    // it portably, so the seam must at least be wired.
    const { handlers } = setup({ rateLimit: () => false });
    const response = await handlers.approval(
      new Request(`https://api.test/link?user_code=WDJB-MJHT`)
    );
    expect(response.status).toBe(429);
  });

  it(`marks responses no-store`, async () => {
    // WHY: a cached `authorization_pending` served to a later poll would stall
    // the device until its code expired, with no error to explain why.
    const { handlers } = setup();
    const response = await handlers.authorize(
      post(`https://api.test/device/authorize`, {})
    );
    expect(response.headers.get(`cache-control`)).toBe(`no-store`);
  });

  it(`accepts JSON as well as form encoding`, async () => {
    // WHY: the spec says form-encoded, but hosts post JSON from their own front
    // end constantly. Rejecting it would be pedantry, not security.
    const { handlers } = setup();
    const response = await handlers.authorize(
      new Request(`https://api.test/device/authorize`, {
        method: `POST`,
        headers: { "content-type": `application/json` },
        body: JSON.stringify({ client_id: `taproom-tv` })
      })
    );
    expect(response.status).toBe(200);
  });

  it(`requires grant_type, so a request is only ever read as the grant it names`, async () => {
    // WHY: RFC 8628 §3.4 makes `grant_type` REQUIRED. A token endpoint that
    // ignores it redeems device codes for requests that never asked to.
    const { handlers, createSession } = setup();
    const grant = await startFlow(handlers);
    await handlers.approval(
      post(`https://api.test/link`, {
        user_code: grant.user_code,
        approved: `true`
      })
    );

    const attempts: Record<string, string>[] = [
      { device_code: grant.device_code },
      // RFC 6749 §3.2: a parameter sent without a value counts as omitted.
      { grant_type: ``, device_code: grant.device_code }
    ];
    for (const body of attempts) {
      const response = await handlers.token(
        post(`https://api.test/device/token`, body)
      );
      expect(response.status).toBe(400);
      expect(response.headers.get(`cache-control`)).toBe(`no-store`);
      await expect(response.json()).resolves.toEqual({
        error: `invalid_request`
      });
    }
    expect(createSession).not.toHaveBeenCalled();
  });

  it(`refuses another grant type without spending the approval the device is waiting for`, async () => {
    // WHY: redeeming is one-shot. A wrong request that consumed the grant would
    // sign nobody in and leave the real device with `expired_token`.
    const { handlers, createSession } = setup();
    const grant = await startFlow(handlers);
    await handlers.approval(
      post(`https://api.test/link`, {
        user_code: grant.user_code,
        approved: `true`
      })
    );

    const wrong = await handlers.token(
      post(`https://api.test/device/token`, {
        grant_type: `authorization_code`,
        device_code: grant.device_code
      })
    );
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get(`cache-control`)).toBe(`no-store`);
    await expect(wrong.json()).resolves.toEqual({
      error: `unsupported_grant_type`
    });
    expect(createSession).not.toHaveBeenCalled();

    const correct = await handlers.token(poll(grant.device_code));
    await expect(correct.json()).resolves.toEqual({
      access_token: `tok-did:plc:example`
    });
  });

  it(`reports a missing device_code as a broken request, not an expired code`, async () => {
    // WHY: `expired_token` tells a device to start over. A client that forgot
    // the parameter has a bug, and restarting the flow would never fix it.
    const { handlers } = setup();
    const attempts: Record<string, string>[] = [
      { grant_type: DEVICE_CODE_GRANT_TYPE },
      { grant_type: DEVICE_CODE_GRANT_TYPE, device_code: `` }
    ];
    for (const body of attempts) {
      const response = await handlers.token(
        post(`https://api.test/device/token`, body)
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: `invalid_request`
      });
    }
  });

  it(`answers unknown, expired and decided codes identically, so POST cannot be used to find real codes`, async () => {
    // WHY: the GET hides which codes exist. If the POST tells them apart, anyone
    // guessing user codes just asks the POST instead.
    let time = 0;
    const { handlers } = setup({ now: () => time });

    const expired = await startFlow(handlers);
    time = 901_000;
    const approved = await startFlow(handlers);
    const denied = await startFlow(handlers);
    const consumed = await startFlow(handlers);
    await decide(handlers, approved.user_code);
    await decide(handlers, denied.user_code, { approved: `false` });
    await decide(handlers, consumed.user_code);
    await handlers.token(poll(consumed.device_code));

    // What the GET says about a code it will not resolve.
    const hidden = await observed(
      await handlers.approval(
        new Request(`https://api.test/link?user_code=BCDF-GHJK`)
      )
    );
    expect(hidden.status).toBe(404);

    const codes = [`BCDF-GHJK`, expired, approved, denied, consumed].map(
      (code) => (typeof code === `string` ? code : code.user_code)
    );
    for (const code of codes) {
      for (const decision of [`true`, `false`]) {
        await expect(
          observed(await decide(handlers, code, { approved: decision }))
        ).resolves.toEqual(hidden);
      }
    }
  });

  const malformed: [string, string, string][] = [
    [`truncated JSON`, `application/json`, `{"user_code":`],
    [`an empty JSON body`, `application/json`, ``],
    [`a JSON array`, `application/json`, `["device_code"]`],
    [`a JSON string`, `application/json`, `"device_code"`],
    [`JSON null`, `application/json`, `null`],
    [`a nested JSON value`, `application/json`, `{"client_id":{"a":1}}`],
    [`a multipart body`, `multipart/form-data; boundary=x`, `--x--`],
    [`a plain-text body`, `text/plain`, `user_code=BCDF-GHJK`]
  ];

  it.each(malformed)(
    `answers %s with invalid_request on every endpoint instead of crashing or guessing`,
    async (_label, contentType, body) => {
      // WHY: a thrown parse error is an unexplained 500 from the host, and a
      // body read as the wrong type issues or decides grants from garbage.
      const { handlers } = setup();
      for (const [handler, url] of [
        [handlers.authorize, `https://api.test/device/authorize`],
        [handlers.token, `https://api.test/device/token`],
        [handlers.approval, `https://api.test/link`]
      ] as const) {
        const response = await handler(raw(url, contentType, body));
        expect(response.status).toBe(400);
        expect(response.headers.get(`cache-control`)).toBe(`no-store`);
        await expect(response.json()).resolves.toEqual({
          error: `invalid_request`
        });
      }
    }
  );

  it(`never reads a wrongly typed approval as consent`, async () => {
    // WHY: `String(["true"])` is `"true"`. Coercing structured values would
    // approve a sign-in from a body that never said so.
    const { handlers } = setup();
    const grant = await startFlow(handlers);

    const response = await handlers.approval(
      raw(
        `https://api.test/link`,
        `application/json`,
        JSON.stringify({ user_code: grant.user_code, approved: [`true`] })
      )
    );
    expect(response.status).toBe(400);

    const polled = await handlers.token(poll(grant.device_code));
    await expect(polled.json()).resolves.toEqual({
      error: `authorization_pending`
    });
  });

  it(`accepts a device that posts no body at all`, async () => {
    // WHY: `client_id` and `scope` are optional here, so rejecting malformed
    // bodies must not also reject a minimal device that sends none.
    const { handlers } = setup();
    const response = await handlers.authorize(
      new Request(`https://api.test/device/authorize`, { method: `POST` })
    );
    expect(response.status).toBe(200);
  });

  it(`routes by path for single-entry runtimes`, async () => {
    // WHY: a Workers `fetch` is one function. Without a router, every host
    // rewrites the same three-way path match.
    const { handlers } = setup();
    expect(
      (await handlers.fetch(post(`https://api.test/device/authorize`, {})))
        .status
    ).toBe(200);
    expect(
      (await handlers.fetch(new Request(`https://api.test/nope`))).status
    ).toBe(404);
  });
});

describe(`client_id`, () => {
  it(`refuses a poll from any client but the one the device named, and keeps the approval`, async () => {
    // WHY: RFC 8628 §3.4 requires `client_id` from a client that does not authenticate. Without the check, a device code leaked to another client is as good as its own.
    const { handlers, createSession } = setup();
    const grant = await startFlow(handlers, { client_id: `taproom-tv` });
    await decide(handlers, grant.user_code);

    const attempts: [Record<string, string>, string][] = [
      [{ client_id: `other` }, `invalid_grant`],
      [{}, `invalid_request`],
      // A parameter sent without a value counts as omitted.
      [{ client_id: `` }, `invalid_request`]
    ];
    for (const [extra, error] of attempts) {
      const response = await handlers.token(poll(grant.device_code, extra));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error });
    }
    expect(createSession).not.toHaveBeenCalled();

    const own = await handlers.token(
      poll(grant.device_code, { client_id: `taproom-tv` })
    );
    expect(own.status).toBe(200);
  });

  it(`treats an empty client_id as none when the grant is made`, async () => {
    // WHY: storing the empty string would bind the grant to a client that no poll can name, so the device could never collect.
    const { handlers } = setup();
    const grant = await startFlow(handlers, { client_id: `` });
    await decide(handlers, grant.user_code);

    expect((await handlers.token(poll(grant.device_code))).status).toBe(200);
  });
});

const parseApproval = (value: unknown): string => {
  if (typeof value !== `string`) throw new TypeError(`venue is required`);
  return value;
};

describe(`approval data`, () => {
  it(`takes what was approved from the host and delivers it with the session`, async () => {
    // WHY: the handler cannot know which form fields mean anything, and the host cannot reread a body the handler has consumed.
    const { handlers, createSession } = setup({
      parseApproval,
      approvalData: ({ subject, params }) => `${subject}/${params.venue}`
    });
    const grant = await startFlow(handlers);
    await decide(handlers, grant.user_code, {
      approved: `true`,
      venue: `taproom`
    });
    await handlers.token(poll(grant.device_code));

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ data: `did:plc:example/taproom` })
    );
  });

  it(`answers invalid data as the client's mistake and leaves the code usable`, async () => {
    // WHY: the data usually comes from a form. A 500 would tell the user the service is broken, and a spent code would make them start over at the screen.
    const { handlers } = setup({
      parseApproval,
      approvalData: ({ params }) => params.venue
    });
    const grant = await startFlow(handlers);

    const refused = await decide(handlers, grant.user_code);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({ error: `invalid_request` });

    const accepted = await decide(handlers, grant.user_code, {
      approved: `true`,
      venue: `taproom`
    });
    expect(accepted.status).toBe(200);
  });

  it(`does not ask for data to refuse a request`, async () => {
    // WHY: a user saying no has filled nothing in, and must always be able to.
    const { handlers } = setup({
      parseApproval,
      approvalData: () => {
        throw new Error(`not needed`);
      }
    });
    const grant = await startFlow(handlers);
    const denied = await decide(handlers, grant.user_code, {
      approved: `false`
    });
    expect(denied.status).toBe(200);
  });
});

describe(`forwarded origin`, () => {
  it(`builds the QR target from the host the client actually reached`, async () => {
    // WHY: the whole reason this exists. Behind a tunnel or a proxy the request
    // URL carries the INTERNAL host, so a QR built from it points somewhere the
    // phone cannot reach — and the failure is silent, because the code looks
    // perfectly valid on screen.
    const { handlers } = setup();
    const response = await handlers.authorize(
      new Request(`https://api.test/device/authorize`, {
        method: `POST`,
        headers: {
          "content-type": `application/x-www-form-urlencoded`,
          "x-forwarded-host": `abcd-1-2-3-4.ngrok-free.app`,
          "x-forwarded-proto": `https`
        },
        body: new URLSearchParams({})
      })
    );
    const grant = (await response.json()) as {
      verification_uri: string;
      verification_uri_complete: string;
    };

    expect(grant.verification_uri).toBe(
      `https://abcd-1-2-3-4.ngrok-free.app/link`
    );
    expect(grant.verification_uri_complete).toContain(
      `https://abcd-1-2-3-4.ngrok-free.app/link?user_code=`
    );
  });

  it(`takes the first host when proxies chain`, async () => {
    // WHY: each hop appends, so the list reads client-first. Taking the last
    // would give the innermost proxy — the one host guaranteed to be private.
    const { handlers } = setup();
    const response = await handlers.authorize(
      new Request(`https://api.test/device/authorize`, {
        method: `POST`,
        headers: {
          "content-type": `application/x-www-form-urlencoded`,
          "x-forwarded-host": `public.example.com, internal.lan`,
          "x-forwarded-proto": `https, http`
        },
        body: new URLSearchParams({})
      })
    );
    const grant = (await response.json()) as { verification_uri: string };

    expect(grant.verification_uri).toBe(`https://public.example.com/link`);
  });

  it(`falls back to the configured URI when no proxy is involved`, async () => {
    // WHY: a direct request has no forwarded headers, and guessing from the
    // request URL would break the single-machine case that works today.
    const { handlers } = setup();
    const response = await handlers.authorize(
      post(`https://api.test/device/authorize`, {})
    );
    const grant = (await response.json()) as { verification_uri: string };

    expect(grant.verification_uri).toBe(`https://example.com/link`);
  });

  it(`can be turned off for platforms that do not strip the headers`, async () => {
    // WHY: `x-forwarded-*` is client-settable when nothing upstream overwrites
    // it. Safe for building a URL the same client will visit, but an operator
    // may still prefer to pin the origin — so the behavior is opt-out.
    const kv = fakeKv();
    const server = new HankoServer({
      store: new KvDeviceGrantStore({ kv }),
      verificationUri: `https://pinned.example.com/link`
    });
    const authorize = createAuthorizationHandler({
      server,
      trustForwardedHost: false
    });

    const response = await authorize(
      new Request(`https://api.test/device/authorize`, {
        method: `POST`,
        headers: {
          "content-type": `application/x-www-form-urlencoded`,
          "x-forwarded-host": `attacker.example`
        },
        body: new URLSearchParams({})
      })
    );
    const grant = (await response.json()) as { verification_uri: string };

    expect(grant.verification_uri).toBe(`https://pinned.example.com/link`);
  });
});
