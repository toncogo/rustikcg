# Account settings

The profile page now loads the authenticated account from `GET /api/users/me`. It displays CPF, birth date, contact details, the complete address, profession, avatar, account metadata, and the last password change. Age is derived from the date-only birth date in the browser. CPF and age cannot be submitted through the self-service profile endpoint; email and avatars have dedicated verification/upload flows.

## Deployment

1. Apply `src/database/migrations/005_add_account_settings.sql` with an authorized database connection **before** deploying the backend. It is additive and idempotent. Existing installations must already have migrations 001–004. Fresh databases receive the same schema from `init.sql`.
2. Rebuild the backend with the updated package lock, which includes Sharp. The Docker image prepares `/data/avatars` with ownership for the unprivileged `node` user.
3. Deploy the backend with the new `avatar_data` named volume mounted at `/data/avatars`. Include this volume in backups alongside PostgreSQL. A container rebuild must retain the volume. For direct Node development, configure `AVATAR_STORAGE_PATH` to an absolute, writable directory outside the public document root. `.env.example` contains the Docker default.
4. Deploy the updated frontend and Nginx configuration. Nginx now accepts request bodies up to 5 MiB; application JSON remains limited to 16 KiB. Security headers and CSP are unchanged.
5. Check `/api/health` and `/api/health/database` through Nginx. Verify registration, email verification, email OTP and authenticator sign-in, and both email-change confirmation stages with disposable accounts and Mailpit in an explicitly authorized isolated stack. Verify that an avatar survives a backend restart.

No live migration or container deployment is performed by the test commands. Worktree deployments must follow the repository's isolated Compose workflow. The existing untracked worktree override is not modified by this change; its volume settings must preserve the avatar mount when used.

## API changes

All self-service operations require the existing session cookie. Mutations require the configured application origin. The server rechecks active account status and session version inside each write transaction.

| Method and path | Body / behavior |
| --- | --- |
| `GET /api/users/me` | Adds `cpf`, date-only `birth_date`, `account_status`, `two_factor_method`, and nullable `password_changed_at`; returns no authentication secrets. |
| `PUT /api/users/me` | Allows `name`, `phone`, `birth_date`, `city`, `state`, `address`, and `profession`. Arbitrary avatar URLs and direct email/CPF/age changes are rejected. |
| `PATCH /api/users/me/password` | `{ currentPassword, newPassword, confirmPassword }`; enforces the registration password policy. |
| `POST /api/users/me/email-change` | `{ email, method, password }`, where `method` is `EMAIL` or `TOTP`; returns `challengeId` and `expiresAt`. |
| `POST /api/users/me/email-change/verify` | `{ challengeId, code }`; authorizes using the old mailbox or an already configured authenticator, then sends a different code to the new mailbox. |
| `POST /api/users/me/email-change/confirm` | `{ challengeId, code }`; verifies the new mailbox and atomically changes the account email. |
| `DELETE /api/users/me/email-change` | `{ challengeId }`; expires the pending request while preserving the resend cooldown. |
| `PUT /api/users/me/avatar` | Raw image bytes with `Content-Type: image/jpeg`, `image/png`, or `image/webp`; not multipart or base64 JSON. |
| `DELETE /api/users/me/avatar` | Clears the avatar reference and removes the owned image file. |
| `GET /api/users/me/avatar/:fileName` | Returns only the current authenticated user's processed image with `image/webp`, `nosniff`, and `private, no-store`. |

Successful password/email changes renew the current session cookie and invalidate every older session and pending authentication/email-change challenge. The password timestamp is written only by a successful password change; unrelated profile updates do not modify it. Historical timestamps remain NULL and display as unknown rather than using the account's general update timestamp.

Old-email confirmation works without an enabled 2FA method. TOTP fallback requires an existing confirmed authenticator and a session established through 2FA. Codes used for TOTP login cannot immediately be reused to authorize a change. Email challenges are account/session-bound, expire after 15 minutes, have separate five-attempt limits for each stage, and enforce a 60-second resend cooldown. Wrong attempts are committed even when verification fails. SMTP failure rolls back the corresponding stage. Administrator email protection remains in place: another administrator must first revoke the role.

## Avatar processing

Uploads are limited to 5 MiB, 16 million pixels, and 8,000 pixels per side. Binary signatures, declared media type, decoded format, dimensions, and animation are checked. SVG, animated WebP/APNG, truncated images, and non-image content are rejected. Original filenames are never used or stored.

Sharp rotates according to the original orientation and creates a static WebP of at most 512 × 512 pixels without enlarging small images. Metadata is stripped and the resulting file must be at most 200 KiB. Processing has a five-second timeout and at most two concurrent operations per Node process. Only the processed output is persisted under a random UUID filename, with restrictive filesystem permissions. The database stores its internal URL, never the original image or a base64 payload.

The previous file is removed after a successful replacement. Failed database writes remove the newly created file. Administrative account deletion also removes the owned avatar after the transaction commits. Cleanup failures are logged without filenames or user data; a process crash between filesystem and database operations can leave an orphan file, so operational storage reconciliation should preserve every currently referenced file. External legacy avatar URLs are not rendered by this panel.

## Verification

- `npm test` runs the account/API regression tests using PGlite (PostgreSQL in memory), temporary image fixtures under `node_modules/.cache`, and an in-memory email delivery stub. It never loads deployment `.env` files or connects to the live database/SMTP service. Its local HTTP listener requires permission to bind a loopback port.
- `npm run test:browser` runs the complete profile/password/email/avatar flows in installed headless Chrome, with the same disposable database and email stub. It checks the full phone number at 1280, 768, and 390 pixel widths and verifies CSP compliance. Set `CHROME_BIN` if Chrome is not at `/usr/bin/google-chrome`. Screenshots are written to `node_modules/.cache/account-browser/`.
- Run `node --check` on modified JavaScript files and `git diff --check`.
- Run `npm audit --omit=dev` for production dependencies. Compatible updates to body-parser, proxy-addr, qs, and brace-expansion address alerts observed during this change. The full development dependency audit still reports the existing nodemon/minimatch advisories; no forced downgrade is included.

The email stub verifies recipients, purpose, expiry, and confirmation behavior, but does not verify real SMTP delivery. Mailpit, the production PostgreSQL server, volume permissions/persistence, and the final Docker image require deployment validation.
