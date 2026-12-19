# Security Review — Bambu Controller

Date: 2026-11-18 | Reviewer: Claude (automated audit + fixes) — **pending human sign-off**
Scope: full repository (server, web UI, Docker image, CI), deployment as a self-hosted LAN app.
Method: security-hardening checklist (secrets, dependencies, code, auth, data protection, scanning,
infrastructure, monitoring, incident response), verified against a real Bambu Lab X1C on the LAN.

## Threat model (summary)

- **Assets:** printer access codes (full control of the printers), user accounts, physical safety
  (heaters, motion), print files and timelapses.
- **Actors:** other devices/users on the LAN; anyone who can reach the web UI if it is exposed
  beyond the LAN; malicious packages in the supply chain.
- **Trust boundaries:** browser ↔ app (HTTP/HTTPS), app ↔ printers (MQTT/FTPS/RTSPS/TLS socket),
  app ↔ host (data volume, ffmpeg child process).

## Vulnerabilities found

| ID | Severity | Description | Location |
|----|----------|-------------|----------|
| V1 | High | `@fastify/static` < 9: path traversal / route-guard bypass (4 advisories) | dependency |
| V2 | High | `basic-ftp` < 6: listing-parser DoS, crashes on malformed responses | dependency |
| V3 | High | Printer TLS certificates were not verified (`rejectUnauthorized: false`) → a LAN attacker could impersonate a printer and capture its access code | `server/bambu/*` |
| V4 | Medium | Printer access codes stored in plain text in SQLite | `server/db.ts` |
| V5 | Medium | No Content-Security-Policy; streaming responses (SSE, camera, video) bypassed the security headers | `server/index.ts` |
| V6 | Medium | Rate limiting only on login; no per-account lockout | `server/routes/auth.ts` |
| V7 | Medium | Weak password policy (8 chars, no complexity) | `server/routes/auth.ts` |
| V8 | Medium | Printer host could be any address → SSRF / internal port probing via the app | `server/routes/printers.ts` |
| V9 | Medium | Upload accepted any file type/name; partial uploads left on the printer | `server/routes/files.ts` |
| V10 | Low | First-run setup race (two concurrent requests could create two admins) | `server/routes/auth.ts` |
| V11 | Low | 5xx errors returned internal error messages | `server/index.ts` |
| V12 | Low | Sessions had no idle timeout and could not be listed/revoked | `server/auth.ts` |
| V13 | Low | No security audit trail | — |
| V14 | Low | Container: unpinned base image, no healthcheck, writable root FS, npm/yarn shipped at runtime | `Dockerfile`, compose |
| V15 | Low | Semgrep: AES-GCM decipher without explicit auth-tag length | `server/secrets.ts` |
| V16 | Low | Supply chain: no CI, no Dependabot, mutable action tags, no release-age delay | repo |
| V17 | Low | Invalid file paths returned 500/502 instead of 400 | `server/bambu/ftps.ts` |

## Vulnerabilities fixed

| ID | Fix applied | Verified |
|----|-------------|----------|
| V1, V2 | Upgraded to `@fastify/static@10.1.11`, `basic-ftp@6.2.6` (+ `@fastify/multipart@10.1.9`); all deps pinned to exact versions | `npm audit`: 0 vulnerabilities |
| V3 | All four TLS clients (MQTT, FTPS, camera socket, ffmpeg RTSPS) verify the chain against the Bambu "BBL CA" (extracted from LanBu, valid to 2032) and require certificate CN = printer serial. Per-printer opt-out for models with a different CA (default on) | Real X1C connects on all services; wrong serial → "Printer certificate is for … expected …" |
| V4 | AES-256-GCM encryption at rest (`APP_SECRET` / `APP_SECRET_FILE` or generated `data/secret.key`, 0600); existing rows migrated automatically | DB shows `enc:v1:…`; printer still connects after restart |
| V5 | Strict CSP (`script-src 'self'`, no inline scripts, `frame-ancestors 'none'`, …), COOP/CORP, Permissions-Policy, no-referrer, HSTS when HTTPS; headers set on the raw response so streams get them; `Cache-Control: no-store` on API | Headers present on `/`, API and media stream responses |
| V6 | Global API rate limit (600/min/IP), 10/min on credential endpoints; per-IP exponential lockout + per-account lockout (5 failures → 15 min), tracked for unknown names too (no user enumeration) | 6th attempt → 429 even with the right password |
| V7 | ≥10 chars with 3 of 4 classes or a 16+ char passphrase; common passwords and username-containing passwords rejected | Policy cases tested |
| V8 | Printer hosts must resolve to private/loopback/link-local/CGNAT ranges (`ALLOW_PUBLIC_PRINTER_HOSTS=true` to override) | `8.8.8.8` rejected |
| V9 | Only `.3mf` / `.gcode`; filenames normalized (no separators/control chars/leading dot, ≤200 chars); partial files deleted on failure; safe `Content-Disposition` | `.html` upload rejected |
| V10 | Conditional `INSERT … WHERE NOT EXISTS` | Code review |
| V11 | Error handler returns "Internal server error" for 5xx, details only in logs; cookies/authorization redacted from logs | Code review |
| V12 | Idle timeout (72 h, sliding) + absolute 30 days; Settings lists sessions with revoke / "sign out others"; password change rotates the token and signs out all other sessions | Session list verified |
| V13 | `audit_log` table (90-day retention) + structured log mirror: logins/failures/lockouts, setup, password changes, users, printers, commands (incl. G-code), uploads/deletes/downloads, print starts; Settings → Security log | Entries verified |
| V14 | Base image pinned by version + digest, `apk upgrade`, npm/yarn/corepack removed, non-root, `HEALTHCHECK`; compose: `read_only`, `cap_drop: ALL`, `no-new-privileges`, pids/mem limits, `APP_SECRET` required | Container healthy, uid 1000, CapEff 0, root FS read-only |
| V15 | `authTagLength: 16` on cipher and decipher | Existing ciphertext still decrypts |
| V16 | GitHub Actions CI (audit, type check, build, SBOM, gitleaks, Trivy) with SHA-pinned actions and least-privilege permissions; Dependabot (npm, Docker, Actions) with 7-day cooldown; `.npmrc` `min-release-age=7`, `save-exact` | Semgrep re-check |
| V17 | Path validation errors carry status 400 | `/../etc` → 400 |

## Accepted risks

| Risk | Justification | Mitigations | Review date |
|------|---------------|-------------|-------------|
| Roles are global (no per-printer permissions) | Small household/workshop tool: an operator may control every printer | Viewer / operator / admin roles enforced server-side (state-changing routes default to operator), refused requests audited, audit log of every action, per-user sessions revocable | 2027-05-18 |
| Invitation / password reset links are bearer secrets | Handed over by the admin, or emailed when SMTP is configured | 256-bit random token, only its hash stored, single use, expires (reset: 24 h, invite: up to 7 days), revocable, kept in the URL fragment (never sent in requests or logs), creation and use audited | 2027-05-18 |
| Personal API tokens are long-lived bearer secrets | Scripts and Home Assistant can't use a browser session | `bc_` + 256-bit random, only the SHA-256 stored, shown once; role capped at creation by the owner's role and at every request by the owner's current role (deleted with the account); optional expiry (7 days to 1 year), last use time and IP shown, revocable by the owner or any admin; can't manage tokens, password, email, sessions, users or links (session only); bad tokens throttled per IP (10 / 15 min → 15 min block); the CSRF header is skipped only for requests authenticated by a valid token (browsers never add `Authorization` by themselves); a sent token takes precedence over the session cookie; creation, revocation and refused requests audited with the token's name | 2027-05-18 |
| Self-service password reset by email ("Forgot password?") | Lets users recover without an admin; whoever controls the mailbox controls the account | Off without SMTP; identical answer whether or not the account exists or has an address (email sent after responding); one email per account per 5 min; 5 requests/min per IP; links built from `PUBLIC_URL`, never the Host header; SMTP requires TLS unless `SMTP_TLS=none`; changing one's own address needs the password; addresses are unique and can't equal another account's username | 2027-05-18 |
| Two-factor authentication is optional unless an admin requires it | Opt-in per user by default; a household LAN tool shouldn't force it, but an admin can require it for admins, or operators and admins (Settings → Sign-in) | TOTP (RFC 6238, ±1 step, each code once, key encrypted with `APP_SECRET`) or passkeys as second factor, 10 one-time recovery codes stored as keyed hashes, two-step sign-in with a 5-minute challenge (5 wrong codes, then the password again; wrong codes count towards lockout), turning it off needs password + code (or passkey), a password reset no longer signs in past it, admin resets audited. Required: sessions without a second factor are limited to setting one up (checked on every request), the last factor can't be removed; existing API tokens are not affected | 2027-05-18 |
| Passkeys (WebAuthn) verified without a library | No dependency for a small, well-specified subset | Attestation not requested (any authenticator accepted); user verification required; challenges random, single use, 5 min, bound to purpose, user and (second factor) the sign-in; origin and RP ID hash checked against `PUBLIC_URL` (or the request host, IP addresses refused); ES256 / Ed25519 / RS256 ≥ 2048 bits only; signature counter must increase when non-zero (cloned authenticators refused); user handle checked; minimal CBOR decoder bounded (definite lengths, depth 16); passwordless failures throttled per IP; adding needs the password, removing too | 2027-05-18 |
| OIDC sign-in trusts the configured provider | Lets Authentik / Keycloak / Google handle sign-in | Off unless `OIDC_ISSUER` is set; https issuer only (http on loopback); discovery issuer must match exactly; code flow with PKCE S256, `state` (hashed, single use, 10 min) bound to the browser by an httpOnly SameSite=Lax cookie, `nonce`; ID token signature from the provider JWKS (RS/PS/ES/EdDSA, never `none` or HMAC), `iss`, `aud`/`azp`, `exp`, `iat` checked; accounts matched by `iss`+`sub` only (never name or email); auto-created accounts never take an existing name; linking needs the password; the app's own second factor still asked unless `OIDC_2FA=provider`; unverified emails ignored | 2027-05-18 |
| Reverse-proxy forward-auth trusts a header | Lets Authelia / Authentik handle sign-in, MFA and SSO | Off unless `AUTH_PROXY_HEADER` is set; required `AUTH_PROXY_TRUSTED` list checked against the TCP peer (never `X-Forwarded-For`), `0.0.0.0/0` refused at startup; headers from other addresses ignored and audited; created accounts have no password; the operator must keep the app unreachable except through the proxy, which must strip the header from client requests | 2027-05-18 |
| Plain HTTP by default | LAN appliance; certificates are deployment-specific | Built-in HTTPS (`TLS_CERT_FILE`/`TLS_KEY_FILE`) or reverse proxy; startup warning; `COOKIE_SECURE` + HSTS when enabled | 2027-05-18 |
| Raw G-code console | Intended power-user feature; equivalent to physical control | Authenticated, CSRF-protected, every command audited | 2027-05-18 |
| Per-printer "verify certificate" opt-out | Some models may use a CA other than "BBL CA" | Default on; opt-out is explicit and audited; `PRINTER_EXTRA_CA_FILE` to add CAs instead | 2027-05-18 |
| Access code visible in ffmpeg's command line (`ps`) on the host | ffmpeg has no other way to receive RTSP credentials | Runs as non-root in an isolated container; only local host users could see it | 2027-05-18 |
| `secret.key` stored next to the DB when `APP_SECRET` is unset | Zero-config local installs | Docker compose requires `APP_SECRET` (kept outside the volume) | 2027-05-18 |
| Account lockout can be triggered by others (DoS) | Standard trade-off of lockout | 15-min window, IP-based throttling first, lockouts audited | 2027-05-18 |
| Outbound push requests to user-supplied endpoints (Web Push) | Needed to deliver notifications through the browser's push service | Authenticated + CSRF-protected subscribe, audited; endpoint must be `https:` on the default port with a host name (no IP literals, no credentials, ≤ 1024 chars) that resolves only to public unicast addresses, checked at subscribe and again before every send; redirects not followed, 15 s timeout, response bodies discarded; endpoints never logged or returned to the browser (host only); 20 devices per user; payloads end-to-end encrypted (RFC 8291), VAPID key encrypted at rest with `APP_SECRET`. Residual: DNS rebinding between the check and `fetch`'s own lookup | 2027-05-18 |
| Outbound requests to admin-chosen notification channels (ntfy, Gotify, Discord, Telegram, webhook) | Lets notifications reach phones without HTTPS or a browser, including self-hosted services on the LAN | Admin only (create, edit, delete, test), CSRF-protected, audited; per-type checks (http(s) URLs without credentials or fragment, Discord webhooks on discord.com only, Telegram token / chat id formats); settings encrypted at rest with `APP_SECRET`, secret ones never returned to the browser and never logged (failures log the channel id and type only); redirects not followed, 15 s timeout, error text capped at 200 characters; 20 channels at most; Discord `allowed_mentions` empty so printer or file names can't ping; webhooks optionally signed (HMAC-SHA256). LAN destinations are allowed on purpose: the admin already controls every printer | 2027-05-18 |
| MQTT bridge publishes printer state to the user's broker | Home Assistant and other subscribers read printers without an account | Off unless `MQTT_URL` is set; credentials only from `MQTT_USERNAME` / `MQTT_PASSWORD(_FILE)` (refused in the URL, so never logged); read-only: the only subscriptions are the bridge's own availability topics and HA's status, nothing received can reach a printer; no access codes, IPs or file contents are published (state, task name, serial, model); `mqtts`/`wss` with an optional private CA. Residual: anyone allowed to read the topics on the broker sees printer activity | 2027-05-18 |
| Data in an external PostgreSQL server (`DATABASE_URL`) | Operators who already run, back up and monitor PostgreSQL | Off unless `DATABASE_URL` is set; password only from `DATABASE_PASSWORD(_FILE)` (refused in the URL, never logged: logs name user, host and database); TLS with libpq's `sslmode` (`verify-full` with `DATABASE_CA_FILE`); secrets stay encrypted under `APP_SECRET` before they reach the server (access codes, TOTP keys, channel settings), tokens and sessions are stored as hashes, as with SQLite; all queries parameterized (placeholders numbered by the adapter, identifiers only from fixed lists). Residual: whoever administers the database server can read and change accounts, history and settings, and an unencrypted connection (`sslmode=disable`, the default) exposes them on the network | 2027-05-18 |
| Settings backups hold every secret (access codes, password hashes, push key) | Needed to move hosts and rotate `APP_SECRET` without re-entering everything | Admin only, CSRF-protected, 5 calls/min; the whole payload is AES-256-GCM encrypted under a scrypt key (N=2^16, r=8) from a 12+ character passphrase, with the plain-text header as additional data; import checks the format, schema version (not newer than the server), KDF bounds and every row before changing anything, decompression capped; restore is one transaction after a `VACUUM INTO` safety copy, ends every session; export and import (including failures) audited. Residual: a weak passphrase on a leaked file can be brute-forced offline | 2027-05-18 |
| Semgrep `insecure-object-assign` in `scripts/fake-printer.ts` | Dev-only simulator, not in the Docker image | — | — |
| Classical (non post-quantum) crypto on the printer link | MQTT/FTPS/camera TLS is negotiated by Bambu Lab firmware; the app cannot change it | LAN-only; certificate pinned to BBL CA + serial; re-check when firmware offers ML-KEM | 2027-05-18 |
| Classical (non post-quantum) crypto in Web Push | RFC 8291/8292 mandate P-256 ECDH and ES256; no post-quantum variant is standardized | Payloads carry only notification text (no secrets), delivered over the push service's own TLS | 2027-05-18 |
| Encryption at rest of the DB file as a whole | Only the secret (access codes) is sensitive; usernames/hashes are low value | Owner-only file permissions, `secure_delete` | 2027-05-18 |

## Tools run

| Tool | Result | Date |
|------|--------|------|
| gitleaks 8.x (git history + working tree) | No leaks (only the simulator's dummy code `12345678`) | 2026-11-18 |
| grep secret patterns (`sk-`, `AKIA`, `ghp_`, private keys, passwords) | Clean | 2026-11-18 |
| npm audit | 4 (2 high) → **0** after upgrades | 2026-11-18 |
| npm sbom (CycloneDX 1.5) | 95 components | 2026-11-18 |
| semgrep `--config=auto` | 13 findings → 9 fixed, 4 accepted (see above) | 2026-11-18 |
| trivy image (Alpine 3.24.4 + node_modules) | 0 critical / high / medium | 2026-11-18 |
| trivy config (Dockerfile) | 0 misconfigurations | 2026-11-18 |
| Live tests against X1C | MQTT, FTPS, camera, RTSPS with cert verification; negative tests for cert mismatch, SSRF, upload type, path traversal, lockout, rate limit | 2026-11-18 |

## Deployment readiness

- [x] All critical/high resolved
- [x] All scans clean (remaining findings accepted above)
- [x] Secrets audit passed
- [x] Auth audit passed
- [x] Monitoring configured (audit log + structured logs; see below)
- [ ] **Human sign-off:** reviewer has verified the fixes and accepts the residual risks above
  — Name: ________________ Date: ____________

## Monitoring

The app writes JSON logs (pino) to stdout. Security events are logged with an `audit` object
(`level 30` success, `level 40` failure/blocked) and stored in the `audit_log` table
(Settings → Security log). Suggested alerts if you ship logs to a collector (Loki/Grafana, etc.):

| Signal | Query idea | Threshold |
|--------|-----------|-----------|
| Brute force | `audit.action="auth.login" and audit.outcome!="success"` | > 10 / 5 min |
| Lockouts | `audit.detail.lockout=true` or `outcome="blocked"` | any |
| Rate limiting | `msg="rate limit exceeded"` | > 5 / 5 min |
| Account changes | `audit.action=~"user\\..*|auth.password_change"` | any (notify) |
| Two-factor | `audit.action=~"auth.(login_2fa|2fa_.*)" and audit.outcome!="success"`, or `audit.action=~"auth.2fa_disable|user.2fa_reset"` | > 5 / 5 min, or any (notify) |
| Forward-auth | `audit.action="auth.proxy_login" and audit.outcome!="success"` | any |
| Passkeys / OIDC | `audit.action=~"auth.(passkey_.*|oidc.*)" and audit.outcome!="success"`, or `audit.action="auth.login" and audit.outcome="failure" and audit.detail.method="passkey"` | > 5 / 5 min |
| 2FA policy | `audit.action="settings.2fa_policy"` | any (notify) |
| Printer config | `audit.action=~"printer\\.(add|update|delete)"` | any (notify) |
| Notification channels | `audit.action=~"channel\\.(create|update|delete)"`, or `msg="notification channel delivery failed"` | any (notify), or > 5 / hour |
| Server errors | `level>=50` | > 5 / 5 min |
| Container health | Docker health status `unhealthy` | any |

## Incident response (runbook)

1. **Detect** — alert or suspicious entry in Settings → Security log (unknown IP, logins at odd
   hours, unexpected G-code or print starts).
2. **Contain** — Settings → Active sessions → *Sign out other sessions*; delete unknown users;
   stop the container if the printer is being driven (`docker compose stop`). Power off / pause
   the printer if it is moving or heating unexpectedly.
3. **Eradicate** — change all account passwords. **Rotate printer access codes**: toggle LAN Only
   Mode off/on on the printer (generates a new code), then update it in *Edit printer*. If the
   database or `APP_SECRET` leaked, rotate `APP_SECRET` too (re-enter access codes afterwards).
4. **Recover** — update the image (`docker compose build --pull`), review the audit log for the
   whole window, restore `data/` from a backup if it was tampered with.
5. **Post-incident** — record timeline and root cause, add missing alerts, re-run this review.

Backups: the whole state is the `data/` directory (SQLite DB + `secret.key` when `APP_SECRET`
is unset). Back it up while the app is stopped, or use `sqlite3 .backup`; keep `APP_SECRET`
separately — the DB is useless without it. Alternatively, Settings → Backup exports a
passphrase-encrypted file that doesn't depend on `APP_SECRET`. Restoring it is also how to
[rotate `APP_SECRET`](STORAGE.md#rotate-app_secret), instead of re-entering access codes.
