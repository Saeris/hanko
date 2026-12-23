---
"@saeris/hanko": minor
---

**Breaking:** the request handlers are stricter. The token endpoint now requires `grant_type=urn:ietf:params:oauth:grant-type:device_code`, answering `invalid_request` when it is missing and `unsupported_grant_type` when it differs, and an empty `device_code` is `invalid_request` instead of `expired_token`. A refused approval `POST` now answers 404 `{"error":"invalid_code"}` for unknown, expired and already-decided codes alike, matching `GET`, instead of 400 with `not_found`, `expired` or `already_resolved`. Malformed bodies answer 400 `invalid_request` instead of throwing: invalid JSON, JSON that is not an object or holds arrays or objects, and non-empty bodies that are neither `application/json` nor `application/x-www-form-urlencoded`. A `null` JSON member now counts as omitted.

These also answer 400 `invalid_request` now: a parameter given more than once, in a form, a JSON object or the approval `GET`'s query, where the last one used to win; a `client_id` over 2048 characters or a `scope` over 4096; and a body over 64 KiB, which is not read to its end. If your approval form has a field that repeats, such as a group of checkboxes, send it as one value.

The approval endpoint answers 401 unless `authenticate` returns a non-empty string. `undefined` and `""` used to count as signed in.
