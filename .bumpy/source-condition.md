---
"@saeris/hanko": minor
---

Fix the package failing to resolve in a consumer's dev server. The exports map had a `development` condition pointing at source files that are not published, and Vite and webpack turn that condition on by themselves. It is now named `@saeris/hanko-source`, which nothing turns on unless you do. Remove any alias or `resolve.conditions` override you added to work around this.
