# Configuration

[Back to the README](../README.md) · [Server configuration source](../server/config.ts)

The server reads its environment at startup. Blank values count as unset.
Use `true` to enable a boolean option.

- **Docker Compose** reads `.env` for substitution. Only values passed to the service reach the
  app. For example, put `PUBLIC_URL=https://printers.example.com` in `.env`, add
  `PUBLIC_URL: ${PUBLIC_URL}` under `environment` in [docker-compose.yml](../docker-compose.yml),
  then run `docker compose up -d`. Use container paths for mounted files.
- **Node.js** inherits your shell environment. To load a file explicitly, run
  `node --env-file=.env server/index.ts` after building the frontend. See [.env.example](../.env.example).
- **Unraid** exposes the options in the [container template](../unraid/README.md#configuration).

## Server and storage

Use an origin such as `https://printers.example.com` for `PUBLIC_URL`. Paths, credentials, queries and fragments are rejected.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | listen address |
| `DATA_DIR` | `./data` | data directory: the SQLite database, `secret.key`, the push key |
| `LIBRARY_DIR` | `<DATA_DIR>/library` | the [library](STORAGE.md#library): `prints/` and `timelapses/` (each can be a volume) |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary for RTSPS cameras / AVI playback |
| `LOG_LEVEL` | `info` | Server log level |
| `APP_VERSION` | Package version or `dev` | Version reported by the server. Release images supply this value. |
| `PUBLIC_URL` | — | address of the app (`https://host[:port]`), used for links in emails, the OIDC redirect URI and as the passkeys' host name |
| `APP_SECRET` | *(generated `data/secret.key`)* | key for encrypting printer access codes at rest (16+ chars) |
| `APP_SECRET_FILE` | — | path to a file holding `APP_SECRET` instead (Docker secrets, Infisical agent…); mutually exclusive with `APP_SECRET` |

## Secrets from files

The [Compose file](../docker-compose.yml) requires `APP_SECRET` during substitution. To use
a file, replace the `APP_SECRET` entry under `environment` with `APP_SECRET_FILE: /run/secrets/APP_SECRET`
and add a read-only bind mount such as `/path/to/APP_SECRET:/run/secrets/APP_SECRET:ro`
under `volumes`. The container user must be able to read the file.

The same file handling applies to `DATABASE_PASSWORD_FILE`, `SMTP_PASSWORD_FILE`,
`MQTT_PASSWORD_FILE` and `OIDC_CLIENT_SECRET_FILE`.

Instead of passing `APP_SECRET` in the environment, point `APP_SECRET_FILE` at a file that holds
it, e.g. a Docker secret or a file written by a secrets agent (Infisical, Vault…) and mounted
read-only: `APP_SECRET_FILE=/run/secrets/APP_SECRET`.

- The file is read as UTF-8 and used as is, except for **one** trailing newline (`\n` or `\r\n`),
  which is removed. Other whitespace is part of the secret.
- Setting both `APP_SECRET` and `APP_SECRET_FILE` is an error. A blank variable counts as unset.
- A missing, unreadable, empty or oversized (> 64 KB) file stops startup with an error naming
  the variable and the path (never the contents). The app does **not** fall back to
  `data/secret.key` in that case, since that would silently switch to another key.

> **Migrating from `APP_SECRET` to `APP_SECRET_FILE`:** the file must contain exactly the same
> value, or stored printer access codes can't be decrypted. Write it without extra characters
> (`printf '%s' "$APP_SECRET" > secret`); a single trailing newline is fine.

## HTTPS and access controls

When a proxy terminates HTTPS, set `COOKIE_SECURE=true` and restrict direct access to the backend. `TRUST_PROXY` controls client IP handling. [Proxy sign-in](ACCOUNTS.md#forward-authentication) has its own trust list.

| Variable | Default | Purpose |
|---|---|---|
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | — | serve HTTPS directly (enables secure cookies + HSTS) |
| `COOKIE_SECURE` | `false` | set `true` when HTTPS is terminated by a reverse proxy |
| `TRUST_PROXY` | `false` | behind a reverse proxy (correct client IPs): `true` for one proxy, the number of proxies in front of the app (e.g. `2` for a CDN plus a proxy), or their addresses / CIDR ranges (`172.18.0.0/16`). Only that many `X-Forwarded-For` entries are believed, so clients can't pick their IP |
| `SESSION_TTL_DAYS` / `SESSION_IDLE_HOURS` | `30` / `72` | absolute / idle session lifetime |
| `RATE_LIMIT_PER_MINUTE` | `600` | API requests per minute per IP |
| `ALLOW_PUBLIC_PRINTER_HOSTS` | `false` | allow printer addresses outside private/LAN ranges |
| `PRINTER_EXTRA_CA_FILE` | — | extra CA (PEM) for printers not signed by the Bambu CA |
| `AUDIT_RETENTION_DAYS` | `90` | how long the security log is kept |

## PostgreSQL

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | PostgreSQL database (`postgres://user@host:5432/db?sslmode=…`) instead of SQLite; see [Database](STORAGE.md#postgresql) |
| `DATABASE_PASSWORD` | — | its password; `DATABASE_PASSWORD_FILE` reads it from a file |
| `DATABASE_CA_FILE` | — | CA certificate (PEM) of the PostgreSQL server; implies `sslmode=verify-full` |
| `DATABASE_POOL_SIZE` | `10` | PostgreSQL connections at most |

## Email and push notifications

See [email setup](ACCOUNTS.md#email) and [browser notifications](INTEGRATIONS.md#browser-notifications).

| Variable | Default | Purpose |
|---|---|---|
| `VAPID_SUBJECT` | `https://github.com/mrquentin/bambu-controller` | contact sent to browser push services (`mailto:you@example.com` or an `https:` URL) |
| `SMTP_HOST` | — | SMTP server; turns on email (invitations, password resets). Needs `SMTP_FROM` and `PUBLIC_URL` |
| `SMTP_PORT` | `587` | `465` for implicit TLS |
| `SMTP_TLS` | `auto` | `auto` (implicit TLS on 465, required STARTTLS otherwise), `tls`, `starttls`, or `none` (relay on a trusted network only) |
| `SMTP_USER` / `SMTP_PASSWORD` | — | SMTP login; `SMTP_PASSWORD_FILE` reads the password from a file |
| `SMTP_FROM` | — | sender, e.g. `Bambu Controller <printers@example.com>` |

## Proxy sign-in

See [forward authentication](ACCOUNTS.md#forward-authentication).

| Variable | Default | Purpose |
|---|---|---|
| `AUTH_PROXY_HEADER` | — | sign in by a reverse proxy's header (e.g. `Remote-User`); needs `AUTH_PROXY_TRUSTED` |
| `AUTH_PROXY_TRUSTED` | — | proxy IP addresses / CIDR ranges allowed to set it, comma- or space-separated |
| `AUTH_PROXY_AUTO_CREATE` | `false` | create accounts for unknown user names |
| `AUTH_PROXY_DEFAULT_ROLE` | `viewer` | role of created accounts (`viewer`, `operator`, `admin`) |
| `AUTH_PROXY_EMAIL_HEADER` | — | header with the email of created accounts (e.g. `Remote-Email`) |
| `AUTH_PROXY_GROUPS_HEADER` | — | header with the user's groups (e.g. `Remote-Groups`); the role then follows them |
| `AUTH_PROXY_ADMIN_GROUPS` / `AUTH_PROXY_OPERATOR_GROUPS` / `AUTH_PROXY_VIEWER_GROUPS` | — | groups giving each role (comma-separated) |

## OpenID Connect

See [provider setup and group mapping](ACCOUNTS.md#openid-connect).

| Variable | Default | Purpose |
|---|---|---|
| `OIDC_ISSUER` | — | OIDC provider (issuer URL); turns on single sign-on. Needs `OIDC_CLIENT_ID` and `PUBLIC_URL` |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | — | client registered at the provider; `OIDC_CLIENT_SECRET_FILE` reads the secret from a file; no secret: public client (PKCE) |
| `OIDC_SCOPES` | `openid profile email` | scopes requested (add the one carrying groups if your provider needs it) |
| `OIDC_LABEL` | `SSO` | sign-in button text: *Sign in with …* |
| `OIDC_USERNAME_CLAIM` | `preferred_username` | claim naming accounts it creates |
| `OIDC_AUTO_CREATE` / `OIDC_DEFAULT_ROLE` | `false` / `viewer` | create accounts for new users, with this role |
| `OIDC_GROUPS_CLAIM` | — | claim with the user's groups (e.g. `groups`); the role then follows them |
| `OIDC_ADMIN_GROUPS` / `OIDC_OPERATOR_GROUPS` / `OIDC_VIEWER_GROUPS` | — | groups giving each role (comma-separated) |
| `OIDC_2FA` | `local` | `local`: the app's own second factor is asked after the provider; `provider`: trust the provider's MFA |

## MQTT bridge

See [Home Assistant discovery and topics](INTEGRATIONS.md#home-assistant-over-mqtt).

| Variable | Default | Purpose |
|---|---|---|
| `MQTT_URL` | — | MQTT broker (`mqtt://`, `mqtts://`, `ws://`, `wss://`); turns on the MQTT bridge |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | — | broker login; `MQTT_PASSWORD_FILE` reads the password from a file |
| `MQTT_TOPIC_PREFIX` | `bambu-controller` | root of the published topics |
| `MQTT_HA_DISCOVERY` / `MQTT_DISCOVERY_PREFIX` | `true` / `homeassistant` | Home Assistant discovery messages and their prefix |
| `MQTT_CLIENT_ID` | `bambu-controller` | MQTT client id |
| `MQTT_CA_FILE` | — | CA certificate (PEM) of an `mqtts`/`wss` broker with a private CA |
