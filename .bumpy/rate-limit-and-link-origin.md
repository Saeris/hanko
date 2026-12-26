---
"@saeris/hanko": minor
---

**Breaking:** `rateLimit` is required by `createApprovalHandler` and `createHandlers`, and is called as `rateLimit({ request, subject })` instead of `rateLimit(request, userCode)`. Count per `subject`, the signed-in approver. Counting per code, as the old arguments invited, never limits anyone who is guessing, because each guess is a different code. Pass `rateLimit: false` if something in front of the endpoint already limits it. If you call the core directly, limiting `lookup`, `approve` and `deny` is still yours to do.

**Breaking:** a request can no longer change the verification link. `createAuthorizationHandler` used to build it from `X-Forwarded-Host`, which any caller can send; it now uses the server's `verificationUri`. `trustForwardedHost` and `verificationPath` are removed. If your public address is only known per request, behind a proxy or tunnel that overwrites the forwarded headers, opt in with the new `forwardedOrigin` helper: ``verificationUri: (request) => `${forwardedOrigin(request)}/link` ``. It keeps the request's own scheme when the proxy sends no `X-Forwarded-Proto`. `createAuthorizationHandler` and `createHandlers` throw when neither they nor the server have a `verificationUri`, instead of failing every request.

A new handler option, `describeClient(clientId)`, returns `{ name, uri, logoUri }` for the approval page to show who is asking. The approval `GET` sends them as `client_name`, `client_uri` and `logo_uri`, and `ResolvedGrant` in `@saeris/hanko/approve` has `client` and `expiresInSeconds` for them.
