# Roadmap to 1.0 (temporary)

Working list of features considered before tagging 1.0. Delete this file once 1.0 ships
(or move what's left to GitHub issues).

Legend: ☐ todo · ◐ in progress · ☑ done

## 1. Foundations (hard to change after 1.0)

- ☑ **User roles and user management**: admin / operator / viewer roles, invitation and
  password reset links (v0.6.0); account menu, Settings sections, optional email with SMTP
  (sign in by email, "Forgot password?", emailed invitations) (branch `feat/settings-sections`).
  Later: limit accounts to some printers; optional open self-registration with a default role.
- ☑ **API tokens and a versioned REST API**: personal bearer tokens (Settings → API tokens)
  with a role capped by the owner's current role, optional expiry, last use, revocation (admins
  see and revoke all); the API is served under `/api/v1` with `shared/api.ts` as its contract,
  documented in [API.md](API.md) (branch `feat/api-tokens`). Later: an OpenAPI spec.
- ☑ **Backup / restore of settings**: export and import printers, users and history, with
  access codes re-encrypted under a passphrase (host moves, `APP_SECRET` rotation). Settings →
  Backup (admins): one JSON file encrypted under a passphrase (scrypt + AES-256-GCM), also
  holding push subscriptions and their key; strict checks before a one-transaction restore,
  safety copy of the database, everyone signed out (branch `feat/backup-restore`).
- ☑ **Stronger login**: TOTP two-factor authentication with recovery codes and admin reset,
  and reverse-proxy forward-auth (Authelia, Authentik) with trusted proxy addresses,
  optional account creation and roles from groups (#32).
- ☑ **Passkeys (WebAuthn)**: several passkeys per account (Settings → Passkeys), passwordless
  sign-in, and a second factor in place of or besides TOTP; verified with node:crypto only
  (branch `feat/passkeys-oidc-2fa-policy`).
- ☑ **OIDC sign-in**: "Sign in with…" against a configured provider (Authentik, Keycloak,
  Google…): code flow with PKCE, accounts linked by subject (Settings → Single sign-on),
  optional account creation and roles from a groups claim, the app's own second factor kept
  unless `OIDC_2FA=provider` (same branch).
- ☑ **Require 2FA by role**: Settings → Sign-in, nobody / administrators / operators and
  administrators; covered users without a second factor can only set one up (same branch).

## 2. Integrations

- ☑ **MQTT / Home Assistant bridge**: republish normalized printer state to the user's broker
  with HA auto-discovery. `MQTT_URL` and friends; retained state / availability per printer,
  job events for an HA event entity, entities removed with their printer; read-only
  (Settings → Integrations shows the status) (branch `feat/integrations`).
  Later: opt-in control from HA (pause / resume / stop, light) behind a dedicated setting.
- ☑ **Notification channels besides browser push**: ntfy, Gotify, Discord, Telegram, generic
  webhook (browser push needs HTTPS and outbound internet). Settings → Notification channels
  (admins): per-channel events, test, last delivery / error; secrets encrypted, kept in
  backups; signed webhooks (same branch).
- ☑ **Prometheus `/metrics`**: temperatures, progress, job counts, connection state; scraped with
  an API token (same branch).
- ☑ **Bring your own database**: PostgreSQL (`DATABASE_URL`) instead of the SQLite file, behind
  one async storage interface (`server/database/`) with both dialects' migrations, and
  `copy-database.ts` to move an install either way; the test suite runs on both
  (`npm run test:postgres`, PGlite) (branch `feat/external-database`).

## 3. Printing workflow

- ☐ **Print queue**: queue `.3mf` files across printers, start the next one when a printer is
  idle and the plate was confirmed clear.
- ☑ **Filament inventory**: spools (brand, material, color, weight left, price) assigned to
  AMS trays (RFID-tagged Bambu spools follow their tray), usage per slicer filament subtracted
  when a job ends, from the 3mf `slice_info` (the printed share for failed jobs). Trays are
  matched from the app's own start mapping, else the trays seen feeding, else material +
  nearest color (branch `feat/printing-workflow`). Import of the spools already in the AMS
  (remaining from the AMS's percentage), and newly loaded filament linked to its spool by
  tag or a unique material + color match, else flagged for the user (branch
  `feat/ams-spools`). Later: dual-nozzle (H2D) `ams_mapping2`.
- ☑ **Cost and energy per job**: Settings → Costs (currency, price per kg, kWh price, power
  draw per printer); costs written when a job ends, totals in the statistics (same branch).
- ☑ **3mf preview before printing**: plate thumbnails and picker, estimated time / filament /
  cost, AMS slot mapping suggested by material and color, model / nozzle mismatch warnings
  (same branch).
- ☑ **Timelapse gallery** across printers, each video linked to its history entry by listing
  `/timelapse` at the job's start and end (same branch).
- ☑ **Library**: print files and timelapses moved off the printer to folders on the server
  (`LIBRARY_DIR`: `prints/`, `timelapses/<printer>/`, each mountable), printed from there on
  any printer (sent to its storage first), timelapses still in the gallery and history
  (branch `feat/local-library`). A Library page in the dock (disk space, folders, rename,
  bulk delete, print on a chosen printer) and Shift / Ctrl multiple selection in the file
  lists, with a search box (branch `feat/library-page`).
- ☑ **Navigation dock**: a collapsible left-hand dock (toggle in the top bar) with Printers
  (and each printer), History, Filament, Timelapses and Settings (same branch).

## 4. Monitoring

- ☐ **Snapshot on failure / completion**, attached to the notification and the history entry.
- ☐ **Multi-printer dashboard** with camera thumbnails (print farms).
- ☐ **Offline alerts**: notify when a printer disappears mid-print.

## 5. Release hygiene

- ☐ Documented upgrade and rollback policy (migration backups already exist).
- ☐ Firmware / model compatibility matrix in the docs.
- ☐ Screenshots or a demo section in the README.
- ☐ Diagnostics: "download support bundle" with secrets redacted.
