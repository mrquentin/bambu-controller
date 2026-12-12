<img src="assets/icon.svg" width="64" height="64" alt="">

# Bambu Controller

A small self-hosted web app to monitor and control **Bambu Lab printers in LAN-only mode**:
no cloud, no account, just your printers.

- 🔐 Login with local accounts (scrypt-hashed passwords, HTTP-only session cookies)
- 👥 Roles (viewer / operator / admin), invitation links and password reset links; optional email
  (sign in with it, "Forgot password?", invitations sent by email)
- ➕ Add printers by SSDP discovery or manually (IP, serial, access code)
- 📋 Printer list with live status, progress and temperatures
- 📷 Live camera view: JPEG stream (A1 / P1) or RTSPS via ffmpeg (X1 / H2 / P2S)
- 🌡 Nozzle (incl. dual nozzle on H2D), bed and chamber temperatures
- 🌀 Part / aux / chamber fans · 💡 lights · ⚡ speed levels (silent → ludicrous)
- ⏯ Pause / resume / stop · 🕹 jog X/Y/Z, home, extrude / retract
- 🧵 AMS units and trays (color, type, remaining, humidity), load / unload
- ⚠ HMS health alerts with lookup links
- 📁 Storage browser over FTPS: upload, download, delete, start a print from a `.3mf`
- 🖼 Print preview: plate thumbnails and picker, slicer time / filament estimates, AMS slot
  mapping, a warning when the file was sliced for another model or nozzle, estimated cost
- 📊 Print history and statistics per printer and overall: every job with its outcome,
  duration (pauses excluded), layers, filament used and cost; success rate and total print time
- 🧶 Filament inventory: spools (brand, material, color, weight left, price) assigned to AMS
  trays, Bambu RFID spools followed from tray to tray, usage subtracted at the end of each job;
  import what the AMS holds in one click, and newly loaded filament is linked to its spool
- 💶 Job costs: filament (per spool or per kg) and energy (printer power draw × kWh price)
- 🎞 Timelapse gallery across printers, each video linked to the print it recorded
- 📚 Library: move print files and timelapses off the printer's storage to folders on the server
  (mountable volumes), print from them on any printer, and keep timelapses in the gallery;
  a Library page to manage them (folders, rename, disk space), and multiple selection
  (Shift / Ctrl + click) to move or delete files together
- ⊘ Skip objects of a running print: tap parts on the plate image or pick them from a list
- ⌨ G-code console and command log, firmware info, raw status JSON
- 🔔 Push notifications (browser / installed app) when a print finishes, fails, pauses or raises an HMS alert,
  and notification channels for everyone: ntfy, Gotify, Discord, Telegram or a generic webhook
- 🏠 MQTT bridge with Home Assistant discovery: every printer shows up as a device with its sensors
- 📈 Prometheus metrics at `/metrics`: temperatures, progress, connection state, job counts
- 🗄 SQLite out of the box, or your own PostgreSQL server (`DATABASE_URL`)
- 🔑 Versioned REST API (`/api/v1`) with personal API tokens for scripts and Home Assistant;
  see [docs/API.md](docs/API.md)
- 🌐 English and French interface, following the browser language (can be changed in Settings)

The protocol details were recovered by reverse engineering the LanBu Android app; see
[docs/PROTOCOL.md](docs/PROTOCOL.md).

## Printer setup

On the printer: **Settings → Network → LAN Only Mode** on (and **Developer Mode** on newer
firmware). Note the **access code**. On X1-series printers also enable **LAN Mode Liveview**
for the camera.

## Running

Requires **Node.js 24+** (TypeScript runs natively, with no build step for the server) and **ffmpeg**
for RTSPS cameras.

```bash
npm install
npm run build      # build the frontend into web/dist
npm start          # http://localhost:8080
```

On first visit you create the admin account.

### Users and roles

Each account has a role; each role can do everything the previous one can:

| Role | Can |
|---|---|
| **Viewer** | watch printers: status, camera, files, history; manage their own password, sessions, API tokens and notifications |
| **Operator** | also control printers: commands, start / pause / stop prints, uploads, deletions, G-code console |
| **Admin** | also add, edit and remove printers, manage users and read the security log |

Admins manage accounts in **Settings → Administration** (account menu, top right → *Settings*), which other roles don't see:

- **Invitations**: pick a role and an expiry (1 hour to 7 days), then share the link
  privately. Whoever opens it chooses their username and password. Each link works once
  and is shown only when it's created; pending links can be revoked.
- **Password reset links**: an admin creates a one-time link (valid 24 hours) for a user who
  forgot their password. Using it signs that account out everywhere.
- Accounts can also be created directly with a password, and roles changed at any time
  (applies to open sessions immediately). There is always at least one admin.

Each user can create **API tokens** (Settings → API tokens) for scripts and integrations such
as Home Assistant, with a role up to their own and an optional expiry; admins can revoke any
token. See [docs/API.md](docs/API.md) for the endpoints, the compatibility policy and examples.

Each account can have an **email address** (Settings → Profile; admins can set it too). It
signs in like the username and must be unique.

#### Email (optional)

With SMTP configured (see below), users can reset a forgotten password themselves
(*Forgot password?* on the sign-in page, link valid 24 hours, at most one email every 5
minutes per account), and admins can send invitations and reset links by email. An
emailed invitation gives the new account that address. Settings → Administration →
**Email** shows the status and sends a test message to your own address.

```bash
SMTP_HOST=smtp.example.com
SMTP_PORT=587                     # 465 = implicit TLS; STARTTLS is required otherwise
SMTP_USER=printers@example.com
SMTP_PASSWORD=…                   # or SMTP_PASSWORD_FILE=/run/secrets/SMTP_PASSWORD
SMTP_FROM="Bambu Controller <printers@example.com>"
PUBLIC_URL=https://printers.example.com
```

`PUBLIC_URL` is required: links in emails are built from it, never from the address the
request came in on (which a client can forge to send reset links to their own site).
Without SMTP, "Forgot password?" tells users to ask an administrator.

Accounts that existed before roles were introduced are admins.

#### Two-factor authentication

Each user can turn on two-factor authentication in **Settings → Two-factor authentication**:
scan the QR code with an authenticator app (Aegis, 2FAS, Google Authenticator, 1Password…),
enter the code it shows, and save the 10 one-time recovery codes. Signing in then takes the
password, then a 6-digit code (or a recovery code) within 5 minutes.

- Codes are standard TOTP (RFC 6238: SHA-1, 6 digits, 30 s), accepted one step either side
  of the current one for clock drift. Each code works once, and wrong codes count towards the
  same lockout as wrong passwords; after 5 wrong codes the password has to be entered again.
- The key is encrypted at rest with `APP_SECRET` like printer access codes; recovery codes
  are stored as keyed hashes only.
- Turning it off, or replacing the recovery codes, needs the password and a code.
- An admin can **Reset 2FA** for another user who lost their phone and recovery codes
  (Settings → Users): it removes the authenticator app, passkeys and recovery codes, and that
  account then signs in with its password alone.
- A password reset (link or email) doesn't get past it: the user signs in afterwards with
  the new password *and* the second factor.

#### Passkeys

In **Settings → Passkeys**, users register passkeys: the device's fingerprint, face or PIN,
a password manager (iCloud Keychain, Google Password Manager, 1Password, Bitwarden…) or a
security key (YubiKey…). A passkey then:

- signs in **without a password** (*Sign in with a passkey* on the sign-in page), and
- counts as the **second factor** after the password, in place of (or besides) an
  authenticator app. The first passkey of an account without 2FA comes with recovery codes.

Passkeys need the app opened over **HTTPS** (or `http://localhost`) **by a host name**:
browsers refuse them on IP addresses. A passkey works on the host name it was registered on;
set `PUBLIC_URL` so it is always the same one. User verification (PIN or biometrics) is
required; attestation isn't (any authenticator works). Removing a passkey needs the password.

#### Requiring two-factor authentication

In **Settings → Sign-in**, an admin chooses who must use two-factor authentication (an
authenticator app or a passkey): **nobody** (default), **administrators**, or **operators
and administrators** (viewers then still decide for themselves). It applies at once: a
covered user without a second factor can only set one up (their session opens on that
screen, at the next request) until they do, and can't remove their last one. Settings →
Users flags them as *2FA missing*. An admin must have a second factor before requiring it
for admins. API tokens that already exist keep working, and forward-auth sign-ins are left
to the proxy.

#### Single sign-on with OpenID Connect (OIDC)

The sign-in page can offer *Sign in with …* through an OIDC provider (Authentik, Keycloak,
Authelia, Zitadel, Google…). Register the app at the provider as a confidential (or public,
PKCE-only) client with the redirect URI `<PUBLIC_URL>/api/auth/oidc/callback`, then:

```bash
PUBLIC_URL=https://printers.example.com                  # required: the redirect URI is built from it
OIDC_ISSUER=https://auth.example.com/application/o/printers/
OIDC_CLIENT_ID=bambu-controller
OIDC_CLIENT_SECRET=…                                     # or OIDC_CLIENT_SECRET_FILE; leave out for a public client
OIDC_LABEL=Authentik                                     # optional: button text (default: SSO)
OIDC_AUTO_CREATE=true                                    # optional: create accounts for new users (default: off)
OIDC_DEFAULT_ROLE=viewer                                 # optional: their role
OIDC_GROUPS_CLAIM=groups                                 # optional: role from groups, see below
OIDC_ADMIN_GROUPS=printer-admins
OIDC_OPERATOR_GROUPS=makers
OIDC_VIEWER_GROUPS=family
OIDC_2FA=local                                           # optional: local (default) or provider, see below
```

- The flow is the authorization code flow with PKCE (S256), a `state` bound to the browser by
  a cookie and a `nonce`; the ID token's signature (provider keys from discovery), issuer,
  audience and expiry are checked. Only `https` issuers are accepted (`http` on localhost).
- Provider accounts are matched by their stable subject (`sub`), **never by name or email**.
  A user links one to an existing account in **Settings → Single sign-on** (password
  required). With `OIDC_AUTO_CREATE=true`, a first sign-in creates an account without a
  password named after `OIDC_USERNAME_CLAIM` (default `preferred_username`); a name already
  used by an unlinked account is refused rather than taken over.
- With `OIDC_GROUPS_CLAIM`, the role follows the groups at every sign-in (highest match wins;
  from the ID token or the user info endpoint) and users in none of them are refused. A linked
  account they refuse also loses its sessions and API tokens, and its password and passkeys stop
  working, until the groups let it in again or an admin gives its access back (Settings → Users,
  *Restore access*). The last admin is never demoted or locked out.
- `OIDC_2FA=local`: after the provider, the app still asks for the account's own second factor
  (authenticator app or passkey) when it has one, and the admin's 2FA requirement applies.
  `OIDC_2FA=provider`: the provider's sign-in is trusted to include MFA; neither is asked.
- Password and passkey sign-in keep working. An account's last way to sign in can't be
  unlinked or removed.

#### Signing in through a reverse proxy (forward-auth)

If a reverse proxy already signs users in (Authelia, Authentik, oauth2-proxy…), the app can
trust the user name it passes in a header instead of asking for a password:

```bash
AUTH_PROXY_HEADER=Remote-User            # header with the user name
AUTH_PROXY_TRUSTED=172.18.0.0/16         # the proxy's address(es) or CIDR range(s): required
AUTH_PROXY_AUTO_CREATE=true              # optional: create unknown users (default: off)
AUTH_PROXY_DEFAULT_ROLE=viewer           # optional: their role (default: viewer)
AUTH_PROXY_EMAIL_HEADER=Remote-Email     # optional: address for created accounts
AUTH_PROXY_GROUPS_HEADER=Remote-Groups   # optional: role from groups, see below
AUTH_PROXY_ADMIN_GROUPS=printer-admins
AUTH_PROXY_OPERATOR_GROUPS=makers
AUTH_PROXY_VIEWER_GROUPS=family
```

- The header is used **only when the connection comes straight from an
  `AUTH_PROXY_TRUSTED` address** (the TCP peer, not `X-Forwarded-For`). From anywhere else it
  is ignored (and logged): the normal sign-in page applies. Make sure clients can't reach
  the app without going through the proxy, and that the proxy removes or overwrites the
  header on incoming requests (forward-auth setups normally overwrite it with the signed-in
  user).
- The header names an account by its username. Unknown names are refused unless
  `AUTH_PROXY_AUTO_CREATE=true`, which creates the account without a password (an admin can
  send it a reset link to add one). A refused request gets `403`: a session cookie sent along
  doesn't sign it in instead.
- With `AUTH_PROXY_GROUPS_HEADER`, users in none of the listed groups are refused, also with an
  API token. For the accounts the proxy created, the role follows the groups on every request
  (highest match wins; groups separated by `,` or `|`), and a refusal also removes the account's
  sessions and API tokens and stops its password and passkeys until the groups let it in again
  or an admin gives its access back (Settings → Users, *Restore access*). Accounts made another
  way (by an admin, or an invitation) keep the role an admin gave them, so an invited user can't
  pick a name that the proxy will later give an admin's groups. The last admin is never demoted
  or locked out.
- Sessions, sign-out and two-factor authentication are then the proxy's job: the account
  menu has no *Log out* for these requests. Password sign-in keeps working for direct access.
- Misconfiguration (header without `AUTH_PROXY_TRUSTED`, an invalid address, `0.0.0.0/0`,
  unknown role…) stops startup with a message.
- Example (Authelia with Traefik/Caddy/nginx forward-auth): the proxy forwards
  `Remote-User`, `Remote-Email` and `Remote-Groups`; Authentik's proxy outpost sends
  `X-authentik-username`, `X-authentik-email` and `X-authentik-groups`.

### Notifications

Settings → **Notifications** → *Enable on this device* turns on push notifications for that
browser or installed app, with per-event toggles (print finished, failed/cancelled, paused /
needs attention, HMS alerts, started) and a test button. Requirements:

- **HTTPS** (or `localhost`): browsers only allow push in a secure context. Use
  `TLS_CERT_FILE`/`TLS_KEY_FILE` or a reverse proxy with a valid certificate.
- **Outbound internet** from the server: notifications are delivered through the browser
  vendor's push service (Google FCM, Mozilla, Apple, Microsoft). Payloads are end-to-end
  encrypted; the push service only sees ciphertext. No third-party account is needed.
- **iPhone / iPad** (iOS 16.4+): add the app to the home screen first (Share → *Add to Home
  Screen*) and enable notifications from the installed app.

The server's VAPID key pair is generated on first use and stored encrypted in `data/vapid.key`.

#### Notification channels

Settings → **Notification channels** (admins) sends the same events to services that need no
browser and no HTTPS, for everyone: **ntfy** (ntfy.sh or self-hosted, optional access token),
**Gotify** (application token), **Discord** (channel webhook URL), **Telegram** (bot token and
chat ID) or a generic **webhook**. Each channel has its own event toggles, an on/off switch, a
test button and shows its last delivery or error.

- Tokens and webhook URLs are stored encrypted under `APP_SECRET` and never sent back to the
  browser (leave a secret blank when editing to keep it).
- Destinations are chosen by admins, so they may be on the LAN (a self-hosted ntfy or Gotify,
  Home Assistant's webhook trigger). Redirects are not followed.
- With `PUBLIC_URL` set, notifications link to the printer's page.
- The webhook POSTs JSON: `event` (`finished`, `failed`, `paused`, `hms`, `started`, `test`),
  `type` (the job event), `title`, `body`, `urgency`, `url`, `printer` (`id`, `name`), `job`
  (state, task, progress, layers, error…) and `at` (epoch ms). With a *signing secret*, the
  `X-Bambu-Signature-256` header holds `sha256=` + the hex HMAC-SHA256 of the raw body.

### Home Assistant (MQTT)

With `MQTT_URL` set, the app republishes every printer's state to your MQTT broker (e.g. the
Mosquitto add-on) and announces it with [MQTT discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery):
each printer becomes a device with sensors (print status, progress, remaining time, end time,
job, layers, nozzle / bed / chamber temperatures, fans, speed, health alerts, Wi-Fi signal),
binary sensors (printing, problem, chamber light, connected) and an event entity for job
events (`print_started`, `print_finished`, `print_failed`, `print_paused`, `print_resumed`,
`hms_alert`) to trigger automations on.

```sh
MQTT_URL=mqtt://homeassistant.local:1883
MQTT_USERNAME=bambu
MQTT_PASSWORD=...            # or MQTT_PASSWORD_FILE
```

| Topic | Retained | Payload |
|---|---|---|
| `bambu-controller/status` | yes | `online` / `offline` (the app; last will) |
| `bambu-controller/<serial>/availability` | yes | `online` / `offline` (the printer's connection) |
| `bambu-controller/<serial>/state` | yes | JSON state, at most every 2 s and only when it changes |
| `bambu-controller/<serial>/event` | no | JSON job event with `event_type` |

The bridge is **read-only**: it subscribes to nothing that can control a printer (control
stays behind the app's accounts, roles and API tokens). Deleting a printer removes its
entities; Settings → **Integrations** (admins) shows the connection status.

### Prometheus metrics

`GET /metrics` (also `/api/v1/metrics`) serves the Prometheus text format to any signed-in
user or API token; create a *viewer* token for the scraper (Settings → API tokens):

```yaml
scrape_configs:
  - job_name: bambu
    scheme: https
    authorization:
      credentials_file: /etc/prometheus/bambu-token
    static_configs:
      - targets: ['printers.example.com']
```

Series carry `printer` (name) and `serial` labels: `bambu_printer_connected`,
`bambu_printer_state{state}`, `bambu_printer_printing`, `bambu_printer_print_progress_ratio`,
`bambu_printer_print_remaining_seconds`, `bambu_printer_print_layer` / `_layers`,
`bambu_printer_{nozzle,bed}_(target_)temperature_celsius`, `bambu_printer_chamber_temperature_celsius`,
`bambu_printer_fan_speed_ratio{fan}`, `bambu_printer_speed_level`, `bambu_printer_light_on`,
`bambu_printer_hms_alerts`, `bambu_printer_print_error`, `bambu_printer_wifi_signal_dbm`,
`bambu_printer_last_report_timestamp_seconds`, and from the print history the counters
`bambu_jobs_total{status}` (finished, failed, interrupted) and `bambu_print_time_seconds_total`.

### Database: SQLite or PostgreSQL

By default everything is stored in one SQLite file, `data/bambu-controller.db`: nothing to set
up. To keep the data in your own **PostgreSQL** server instead (one you already back up and
monitor), set `DATABASE_URL`:

```env
DATABASE_URL=postgres://bambu@db.lan:5432/bambu?sslmode=verify-full
DATABASE_PASSWORD_FILE=/run/secrets/bambu_db_password
```

- PostgreSQL 13 or newer. Give the app its own **empty** database and a user that owns it
  (`CREATE DATABASE bambu OWNER bambu;`): the app creates its tables on first start and
  upgrades them on later releases, like it does with SQLite.
- The password goes in `DATABASE_PASSWORD` or `DATABASE_PASSWORD_FILE`, never in the URL.
  `sslmode` is `disable` (default), `require`, `verify-ca` or `verify-full`, as in `psql`;
  `DATABASE_CA_FILE` adds a private CA (and implies `verify-full`).
- If the server isn't up yet when the app starts (containers starting together), the app
  retries for a minute. A wrong password or database name stops it at once.
- `DATA_DIR` is still used, for `secret.key` (when `APP_SECRET` isn't set) and the push key
  (`vapid.key`): keep it on a volume.
- Run one instance of the app per database: printers are connected by the instance itself.
- The automatic safety copies (`.bak-v*` before a migration, `.bak-restore` before a restore)
  are SQLite files: with PostgreSQL, back it up yourself (`pg_dump`) before upgrading.

**Moving an existing install** from SQLite to PostgreSQL: stop the app, then with the same
environment (`DATA_DIR`, `APP_SECRET`, plus the new `DATABASE_*` variables) run

```bash
docker run --rm --env-file .env -v ./data:/data ghcr.io/mrquentin/bambu-controller \
  node server/copy-database.ts            # or: npm run db:copy
```

It brings both databases to the current schema, refuses a target that already has data,
and copies everything (users, sessions, printers, history, settings, the security log…) in
one transaction. Start the app with `DATABASE_URL` set; the SQLite file is left untouched.
`--to sqlite` copies the other way.

### Backup and restore

Settings → **Backup** (admins) downloads one file with the printers (access codes included),
users (password hashes, roles, email addresses), API tokens, print history, filament spools, cost settings, notification channels and the devices subscribed to
notifications (with the server's push key, so they keep working). It doesn't include sessions,
pending invitation / reset links, the security log, or environment settings (`APP_SECRET`,
SMTP, …).

- The file is JSON. Its contents are encrypted (AES-256-GCM) with a key derived from a
  passphrase you choose when you download it (scrypt, 12 characters minimum). Without the
  passphrase the file is useless, and it can't be recovered. It does **not** depend on
  `APP_SECRET`.
- **Restore** (same section): pick the file and enter its passphrase. The server checks it all
  first: a wrong passphrase, a damaged or edited file, or a backup from a newer version (newer
  database schema) is refused without changing anything. Then, in one transaction, it
  **replaces** all printers, users, history and notification devices with the backup's,
  encrypts access codes again under the current `APP_SECRET` and reconnects the printers.
- Everyone is signed out, including you. Sign in with an account from the backup.
- Before restoring, the current database is copied to `data/bambu-controller.db.bak-restore`
  (only the latest copy is kept). To undo a restore, stop the app and put that file back as
  `bambu-controller.db`. With PostgreSQL there is no such copy: take a `pg_dump` first.
- Export and restore are recorded in the security log. The log itself stays with the server.

**Moving to a new host:** download a backup, start the app on the new host, create the
first account (any name, it is replaced), then restore the backup there.

**Rotating `APP_SECRET`** (or moving from `data/secret.key` to `APP_SECRET`):

1. Settings → Backup → download a backup.
2. Stop the app and set the new `APP_SECRET` (or `APP_SECRET_FILE`).
3. Move the old database out of the way: rename `data/bambu-controller.db` (and its `-wal` /
   `-shm` files, if any), or point `DATABASE_URL` at a new empty PostgreSQL database, and
   delete `data/vapid.key`. Access codes in the old database can't be read with the new secret.
4. Start the app, create the first account, then restore the backup and sign in again.
5. Once everything works, delete the old database files and the backup file (or keep the
   backup somewhere safe).

### Docker

Images are published to the GitHub Container Registry for `linux/amd64` and `linux/arm64`:

```bash
echo "APP_SECRET=$(openssl rand -base64 32)" > .env   # encrypts printer access codes
docker compose up -d                                  # pulls ghcr.io/mrquentin/bambu-controller
```

Verify an image was built by this repository's release pipeline:

```bash
gh attestation verify oci://ghcr.io/mrquentin/bambu-controller:latest --repo mrquentin/bambu-controller
```

The compose file uses host networking so SSDP discovery can see the printers, and runs the
container hardened (read-only root filesystem, no capabilities, non-root user). Data (SQLite DB)
lives in `./data`; keep `.env` (the encryption key) outside of your backups of `./data`. To use
PostgreSQL instead, see [Database](#database-sqlite-or-postgresql) (the compose file has a
commented example).

#### Library (files kept on the server)

Select files in a printer's Files tab (click, Ctrl / ⌘ + click to add, Shift + click for a
range, Ctrl / ⌘ + A for all) and click **To library**, or use the button on a video in the
Timelapses gallery, to move print files (`.3mf` / `.gcode`) and timelapses off the printer: it is copied to the server, checked, then
deleted from the printer. Print files land in `prints/`, timelapses in
`timelapses/<printer name>/` (with the X1 series' thumbnail as `<video>.jpg`), both under
`LIBRARY_DIR` (default `<DATA_DIR>/library`). A moved timelapse stays linked to its print
(History plays it) and shows in the gallery next to the ones still on the printer, even while
the printer is offline. Files → **Library** browses, plays, downloads and deletes them, and
prints a project on this printer: it is sent to the printer's storage first (its root folder,
as the slicer does). Operators can also upload print files straight into `prints/`.

The **Library** page (in the dock) manages them: disk space, folders, rename, upload, delete
(several at once), and print on the printer of your choice.

Each folder can be its own volume, e.g. a NAS share:

```yaml
    volumes:
      - ./data:/data
      - /mnt/nas/3d/prints:/data/library/prints
      - /mnt/nas/3d/timelapses:/data/library/timelapses
```

The container runs as user `node` (uid 1000): the mounted folders must be writable by it
(`chown 1000:1000`, or matching share permissions).

### Unraid

A Docker template is provided in [`unraid/bambu-controller.xml`](unraid/bambu-controller.xml) (details in [`unraid/README.md`](unraid/README.md)).
In Unraid: **Docker → Add Container → Template:** paste the template URL
`https://raw.githubusercontent.com/mrquentin/bambu-controller/main/unraid/bambu-controller.xml`
(or add `https://github.com/mrquentin/bambu-controller` under *Docker → Template repositories*).

- Set **APP_SECRET** (e.g. `openssl rand -base64 32`) and keep a copy.
- The container runs hardened as `nobody:users` (99:100) with host networking (for discovery).
  If the appdata folder was created with another owner, fix it once:
  `chown -R 99:100 /mnt/user/appdata/bambu-controller` (the container log says so if needed).


```bash
npm run dev            # API on :8080 (auto-restart) + Vite on :5173
npm run fake-printer   # simulated P1S on 127.0.0.1 (serial 01P00A000000001, code 12345678);
                       # queues demo prints by itself (FAKE_AUTO_PRINT=0 to disable)
                       # type z + Enter to stop/resume its reports (stale-data test)
npm test               # unit + API tests
npm run test:e2e       # Playwright end-to-end tests: builds the app, starts it and the
                       # fake printer (`npx playwright install chromium` once; the fake printer needs
                       # ports 8883/6000/990 free)
npm run check          # type-check server and frontend
```

### Contributing & releases

`main` is protected: every change goes through a pull request that must pass CI (tests, type
checks, build, dependency review, secret scan, image scan, CodeQL). PRs are squash-merged and
the **PR title must follow [Conventional Commits](https://www.conventionalcommits.org)** — it
becomes the commit on `main` and decides the next version:

| PR title | Release |
|---|---|
| `fix: …`, `perf: …`, `refactor: …`, `deps: …` | patch (`0.2.0 → 0.2.1`) |
| `feat: …` | minor (`0.2.1 → 0.3.0`) |
| `feat!: …` or `BREAKING CHANGE:` in the body | major |
| `docs:`, `test:`, `ci:`, `chore:`, `style:` | no release |

On merge, the release pipeline re-runs CI, lets semantic-release tag `vX.Y.Z` and publish the
GitHub Release, then builds, scans, pushes and attests the image. Repository policies
(rulesets, merge settings, Actions restrictions) are kept in
[`scripts/apply-repo-policies.sh`](scripts/apply-repo-policies.sh).

### Configuration (environment variables)

| Variable | Default | |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | listen address |
| `DATA_DIR` | `./data` | data directory: the SQLite database, `secret.key`, the push key |
| `DATABASE_URL` | — | PostgreSQL database (`postgres://user@host:5432/db?sslmode=…`) instead of SQLite; see [Database](#database-sqlite-or-postgresql) |
| `DATABASE_PASSWORD` | — | its password; `DATABASE_PASSWORD_FILE` reads it from a file |
| `DATABASE_CA_FILE` | — | CA certificate (PEM) of the PostgreSQL server; implies `sslmode=verify-full` |
| `DATABASE_POOL_SIZE` | `10` | PostgreSQL connections at most |
| `APP_SECRET` | *(generated `data/secret.key`)* | key for encrypting printer access codes at rest (16+ chars) |
| `APP_SECRET_FILE` | — | path to a file holding `APP_SECRET` instead (Docker secrets, Infisical agent…); mutually exclusive with `APP_SECRET` |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | — | serve HTTPS directly (enables secure cookies + HSTS) |
| `COOKIE_SECURE` | `false` | set `true` when HTTPS is terminated by a reverse proxy |
| `TRUST_PROXY` | `false` | behind a reverse proxy (correct client IPs): `true` for one proxy, the number of proxies in front of the app (e.g. `2` for a CDN plus a proxy), or their addresses / CIDR ranges (`172.18.0.0/16`). Only that many `X-Forwarded-For` entries are believed, so clients can't pick their IP |
| `SESSION_TTL_DAYS` / `SESSION_IDLE_HOURS` | `30` / `72` | absolute / idle session lifetime |
| `RATE_LIMIT_PER_MINUTE` | `600` | API requests per minute per IP |
| `ALLOW_PUBLIC_PRINTER_HOSTS` | `false` | allow printer addresses outside private/LAN ranges |
| `PRINTER_EXTRA_CA_FILE` | — | extra CA (PEM) for printers not signed by the Bambu CA |
| `AUDIT_RETENTION_DAYS` | `90` | how long the security log is kept |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary for RTSPS cameras / AVI playback |
| `LIBRARY_DIR` | `<DATA_DIR>/library` | the [library](#library-files-kept-on-the-server): `prints/` and `timelapses/` (each can be a volume) |
| `VAPID_SUBJECT` | `https://github.com/mrquentin/bambu-controller` | contact sent to browser push services (`mailto:you@example.com` or an `https:` URL) |
| `SMTP_HOST` | — | SMTP server; turns on email (invitations, password resets). Needs `SMTP_FROM` and `PUBLIC_URL` |
| `SMTP_PORT` | `587` | `465` for implicit TLS |
| `SMTP_TLS` | `auto` | `auto` (implicit TLS on 465, required STARTTLS otherwise), `tls`, `starttls`, or `none` (relay on a trusted network only) |
| `SMTP_USER` / `SMTP_PASSWORD` | — | SMTP login; `SMTP_PASSWORD_FILE` reads the password from a file |
| `SMTP_FROM` | — | sender, e.g. `Bambu Controller <printers@example.com>` |
| `PUBLIC_URL` | — | address of the app (`https://host[:port]`), used for links in emails, the OIDC redirect URI and as the passkeys' host name |
| `AUTH_PROXY_HEADER` | — | sign in by a reverse proxy's header (e.g. `Remote-User`); needs `AUTH_PROXY_TRUSTED` |
| `AUTH_PROXY_TRUSTED` | — | proxy IP addresses / CIDR ranges allowed to set it, comma- or space-separated |
| `AUTH_PROXY_AUTO_CREATE` | `false` | create accounts for unknown user names |
| `AUTH_PROXY_DEFAULT_ROLE` | `viewer` | role of created accounts (`viewer`, `operator`, `admin`) |
| `AUTH_PROXY_EMAIL_HEADER` | — | header with the email of created accounts (e.g. `Remote-Email`) |
| `AUTH_PROXY_GROUPS_HEADER` | — | header with the user's groups (e.g. `Remote-Groups`); the role then follows them |
| `AUTH_PROXY_ADMIN_GROUPS` / `AUTH_PROXY_OPERATOR_GROUPS` / `AUTH_PROXY_VIEWER_GROUPS` | — | groups giving each role (comma-separated) |
| `OIDC_ISSUER` | — | OIDC provider (issuer URL); turns on single sign-on. Needs `OIDC_CLIENT_ID` and `PUBLIC_URL` |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | — | client registered at the provider; `OIDC_CLIENT_SECRET_FILE` reads the secret from a file; no secret: public client (PKCE) |
| `OIDC_SCOPES` | `openid profile email` | scopes requested (add the one carrying groups if your provider needs it) |
| `OIDC_LABEL` | `SSO` | sign-in button text: *Sign in with …* |
| `OIDC_USERNAME_CLAIM` | `preferred_username` | claim naming accounts it creates |
| `OIDC_AUTO_CREATE` / `OIDC_DEFAULT_ROLE` | `false` / `viewer` | create accounts for new users, with this role |
| `OIDC_GROUPS_CLAIM` | — | claim with the user's groups (e.g. `groups`); the role then follows them |
| `OIDC_ADMIN_GROUPS` / `OIDC_OPERATOR_GROUPS` / `OIDC_VIEWER_GROUPS` | — | groups giving each role (comma-separated) |
| `MQTT_URL` | — | MQTT broker (`mqtt://`, `mqtts://`, `ws://`, `wss://`); turns on the MQTT bridge |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | — | broker login; `MQTT_PASSWORD_FILE` reads the password from a file |
| `MQTT_TOPIC_PREFIX` | `bambu-controller` | root of the published topics |
| `MQTT_HA_DISCOVERY` / `MQTT_DISCOVERY_PREFIX` | `true` / `homeassistant` | Home Assistant discovery messages and their prefix |
| `MQTT_CLIENT_ID` | `bambu-controller` | MQTT client id |
| `MQTT_CA_FILE` | — | CA certificate (PEM) of an `mqtts`/`wss` broker with a private CA |
| `OIDC_2FA` | `local` | `local`: the app's own second factor is asked after the provider; `provider`: trust the provider's MFA |

#### Secrets from files (`APP_SECRET_FILE`)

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

## Security

The app was hardened and reviewed; see [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md)
for findings, fixes, accepted risks, monitoring and the incident-response runbook. Highlights:

- Printer connections verify the printer's certificate against Bambu Lab's CA and its serial
  number (can be disabled per printer for models with a different CA).
- Access codes are encrypted at rest (AES-256-GCM) and never sent to the browser.
- Built-in HTTPS and SMTP prefer the hybrid post-quantum key exchange `X25519MLKEM768`
  (falling back to X25519/P-256 for older clients). Behind a reverse proxy, enable it there.
- Strict CSP and security headers, CSRF protection, rate limiting, account lockout, password
  policy, optional two-factor authentication (TOTP or passkeys, can be required per role),
  passkeys, OIDC single sign-on, idle session timeout, session revocation and a security
  audit log (Settings).
- API tokens are stored hashed, capped by their owner's current role, can't manage accounts or
  other tokens, and can expire or be revoked at any time.
- Printer addresses are restricted to the local network; uploads are limited to `.3mf`/`.gcode`.
- Every user has full control over every printer. Don't expose the app to the internet
  without HTTPS (and ideally two-factor authentication, or a reverse proxy with SSO/MFA in
  front: see forward-auth above).

Report security issues privately to the maintainer rather than in public issues.

## License

[MIT](LICENSE) © 2026 MrQuentinet
