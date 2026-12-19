# Storage, backups and migration

[Back to the README](../README.md) · [Configuration](CONFIGURATION.md)

By default, `DATA_DIR` is `./data` for Node.js and `/data` in the container.
The supplied Compose file mounts `./data` there. Keep the directory writable across restarts.

| What you want to keep | Where it lives | How to preserve it |
|---|---|---|
| Accounts, printers, history and settings | `bambu-controller.db` or [PostgreSQL](#postgresql) | [Encrypted export](#backup-and-restore) or a database backup |
| Print files and timelapses | [Library](#library) and printer storage | Copy the folders and any files still on printers separately |
| Encryption key | `APP_SECRET`, `APP_SECRET_FILE` or generated `DATA_DIR/secret.key` | Keep the original key separately for raw database recovery |
| Browser push key | `DATA_DIR/vapid.key` | Included in encrypted exports. Preserve the file with raw backups. |

## Library

**To library** moves files off a printer. The server copies and checks each file before
deleting the original from printer storage.

- In **Files**, select one or more files. Use Ctrl or ⌘ + click to add, Shift + click for a range,
  or Ctrl or ⌘ + A for all. You can also move a video from **Timelapses**.
- Print files (`.3mf` and `.gcode`) go in `prints/`. Timelapses go in `timelapses/<printer name>/`,
  alongside any X1 thumbnail (`<video>.jpg`). Moved videos remain available from History and
  the gallery when the printer is offline.
- Open **Library** to check disk space, manage folders, upload projects or select a printer.
  Printing from the library first copies the project to the root of the selected printer's storage.

Both folders live under `LIBRARY_DIR`, which defaults to `<DATA_DIR>/library`.
To store them on a NAS, adapt the service's `volumes` in [Compose](../docker-compose.yml).

```yaml
    volumes:
      - ./data:/data
      - /mnt/nas/3d/prints:/data/library/prints
      - /mnt/nas/3d/timelapses:/data/library/timelapses
```

The container runs as user `node` (uid 1000): the mounted folders must be writable by it
(`chown 1000:1000`, or matching share permissions).

## Backup and restore

1. As an admin, open **Settings → Backup** and download an encrypted JSON file.
   Choose a passphrase of 12 to 256 characters and store it safely. There is no passphrase reset.
   The export uses scrypt and AES-256-GCM and can be opened under a different `APP_SECRET`.
2. Back up the library and your deployment configuration separately. The export includes
   printers and access codes, accounts, passkeys, linked OIDC identities, API tokens, jobs,
   spools, cost settings, notification channels, push subscriptions and the push key.
   It excludes sessions, pending invitations and reset links, the audit log and environment settings.
3. **Before restoring**, save the current database. SQLite keeps one automatic copy at
   `DATA_DIR/bambu-controller.db.bak-restore`. For PostgreSQL, take a `pg_dump` yourself.
4. In **Settings → Backup**, select the export (up to 64 MiB) and enter the passphrase. The server checks
   the passphrase, file integrity and schema compatibility before writing. **Restore replaces
   the destination data and signs everyone out.** The server retains its own security log
   and records exports and restores there.
5. Sign in with an account from the export. Check the printer connections and library.
   **With a different encryption key, existing 2FA recovery codes are skipped.** Users
   should generate fresh codes. Passkeys also require the original hostname.

### Move to a new host

Export first. Stop the old instance before connecting the new one to your printers.
Transfer the library and configure the new host. Start with an empty database, create
a temporary admin and restore the export. The restored accounts replace the temporary admin.

### Rotate APP_SECRET

If only the storage location of the same key changes, see [secret files](CONFIGURATION.md#secrets-from-files).

1. Download an encrypted export. Verify you can sign in with a second factor independent
   of recovery codes if your account requires one.
2. Stop the app. Keep the original database and `vapid.key` for rollback. Store the original key separately.
   Move the SQLite file and any `-wal` and `-shm` companions aside, or provision an empty
   PostgreSQL database. Move the old `vapid.key` out of the active data directory.
3. Set the new `APP_SECRET` or `APP_SECRET_FILE`. Start the app, create a temporary admin,
   restore the export and follow the checks in [Backup and restore](#backup-and-restore).

## PostgreSQL

Set `DATABASE_URL` to use PostgreSQL. For an existing installation, [copy the data](#copy-between-databases) before starting the app with this setting.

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

### Copy between databases

Back up the source, then stop the app. Keep the same `DATA_DIR` and encryption key.
Configure the PostgreSQL connection in the service environment for either direction.
The destination must be empty.

```sh
docker compose stop bambu-controller
docker compose run --rm bambu-controller node server/copy-database.ts
```

For a Node installation with the settings in `.env`, run
`node --env-file=.env server/copy-database.ts`. With exported variables, use `npm run db:copy`.

The command migrates both schemas, then copies the rows in one transaction, including
sessions and audit records. It retains the source database. After a successful copy to
PostgreSQL, start the app with `DATABASE_URL` set.

To copy back, append `--to sqlite` to the Node command (or `npm run db:copy -- --to sqlite`).
Move any previous SQLite database and its sidecar files aside first. After the copy succeeds,
remove the PostgreSQL settings before restarting. For Compose, run `docker compose up -d`
to apply the new environment.
