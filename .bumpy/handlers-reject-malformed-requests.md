---
"@saeris/hanko": minor
---

**Breaking:** the request handlers are stricter. The token endpoint now requires `grant_type=urn:ietf:params:oauth:grant-type:device_code`, answering `invalid_request` when it is missing and `unsupported_grant_type` when it differs, and an empty `device_code` is `invalid_request` instead of `expired_token`. A refused approval `POST` now answers 404 `{"error":"invalid_code"}` for unknown, expired and already-decided codes alike, matching `GET`, instead of 400 with `not_found`, `expired` or `already_resolved`. Malformed bodies answer 400 `invalid_request` instead of throwing: invalid JSON, JSON that is not an object or holds arrays or objects, and non-empty bodies that are neither `application/json` nor `application/x-www-form-urlencoded`. A `null` JSON member now counts as omitted.
