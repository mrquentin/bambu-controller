# REST API

Scripts and integrations (Home Assistant, cron jobs, dashboards) use the same HTTP API as the
web interface, under a versioned prefix: **`/api/v1`**.

## Authentication: API tokens

Create a token in **Settings → API tokens** (account menu, top right). Give it a name, a role
and an expiry (7 days to 1 year, or none). The token (`bc_` followed by 43 characters) is shown
**once**: copy it then. Only a hash is stored on the server.

Send it in the `Authorization` header:

```
Authorization: Bearer bc_…
```

- **Role.** A token acts as you, with at most the role picked when it was created (viewer,
  operator or admin; never more than your own). Every request gets the *lesser* of the token's
  role and your account's **current** role: if an admin demotes you, your tokens lose those
  rights too. If your account is deleted, its tokens go with it.
- **Session-only actions.** Tokens can't manage tokens, change your password or email, list or
  revoke sessions, manage users, invitations and reset links, or export and restore backups:
  those need a signed-in browser
  session. Such requests get `403`.
- **No CSRF header needed.** Requests with a valid token don't need the `X-Requested-With`
  header that browser sessions must send. Request bodies must still be JSON
  (`Content-Type: application/json`) or `multipart/form-data` (uploads).
- **Errors.** A missing, unknown, revoked or expired token gets `401` (with
  `WWW-Authenticate: Bearer`). When a token is sent, a session cookie in the same request is
  ignored. After 10 invalid tokens from one IP within 15 minutes, every bearer request from that
  IP gets `429` for 15 minutes. The general limit (`RATE_LIMIT_PER_MINUTE`, 600 requests per
  minute per IP) applies too.
- **Revoking.** Revoke a token in Settings → API tokens; it stops working immediately, and
  streams it opened (live state, camera) end within 15 seconds.
  Administrators see every account's tokens there and can revoke any of them. Creating and
  revoking tokens, and refused requests, are in the security log, with the token's name.
- Each token shows when and from which IP it was last used.

Treat a token like a password: keep it in a secrets store (Home Assistant's `secrets.yaml`),
pick the lowest role that works (a dashboard only needs **viewer**) and an expiry. Use HTTPS
when the requests leave a trusted network.

## Versioning and compatibility

- `/api/v1/…` is the stable API. [`shared/api.ts`](../shared/api.ts) (response shapes),
  [`shared/forms.ts`](../shared/forms.ts) and [`shared/commands.ts`](../shared/commands.ts)
  (request bodies) are its contract.
- Within v1, changes are backward compatible: new endpoints, new response fields and new
  optional request fields may appear; existing fields are not removed, renamed or changed in
  type or meaning. Clients should ignore fields they don't know.
- A breaking change would get a new prefix (`/api/v2`), with `/api/v1` kept working for at least
  one release after it and the change announced in the release notes.
- `/api/…` (no version) serves the same endpoints for the web interface and follows it: don't
  rely on it from scripts.
- Errors are JSON: `{ "error": "message" }`, with the usual status codes (400 invalid input, 401
  not authenticated, 403 not allowed, 404 not found, 409 conflict, 429 rate limited).
- Times are Unix epoch milliseconds.

## Endpoints

The least role needed is shown for each endpoint. "Session" means a browser session only (not
available to tokens).

### Status

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/api/v1/health` | none | `{ ok, version }` |
| GET | `/api/v1/auth/state` | none | The authenticated user (`user.role` is the effective role) |
| GET | `/api/v1/models` | viewer | Supported printer models |
| GET | `/metrics` (also `/api/v1/metrics`) | viewer | Prometheus metrics (text format 0.0.4); see [Prometheus setup](INTEGRATIONS.md#prometheus-metrics) |

### Printers

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/api/v1/printers` | viewer | Every printer with its status (`PrinterSummary[]`): state, progress, remaining time, layers, temperatures, HMS count |
| GET | `/api/v1/printers/:id` | viewer | Full status (`PrinterDetail`), including the raw printer report |
| GET | `/api/v1/printers/:id/events` | viewer | Server-sent events: a `PrinterDetail` on every update |
| POST | `/api/v1/printers/:id/command` | operator | Send a command (`PrinterCommand`), e.g. `{ "action": "pause" }`; see below |
| GET | `/api/v1/printers/:id/camera/snapshot` | viewer | Current camera image (JPEG) |
| GET | `/api/v1/printers/:id/camera/stream` | viewer | Camera as an MJPEG stream |
| GET | `/api/v1/printers/:id/job/objects` | viewer | Objects of the running print (for skipping) |
| POST | `/api/v1/printers/discover` | admin | SSDP discovery on the LAN |
| POST | `/api/v1/printers` | admin | Add a printer |
| PUT | `/api/v1/printers/:id` | admin | Edit a printer |
| DELETE | `/api/v1/printers/:id` | admin | Remove a printer |

Commands (`action`, then its fields): `refresh`, `pause`, `resume`, `stop`,
`speed` (`level` 1–4), `light` (`node`, `on`), `nozzleTemp` (`temp`, optional `extruder`),
`bedTemp` (`temp`), `chamberTemp` (`temp`), `fan` (`fan` 1–3, `percent`), `home`,
`jog` (`axis`, `distance`), `extrude` (`distance`), `gcode` (`gcode`), `unloadFilament`,
`loadFilament` (`tray`), `skipObjects` (`ids`). Limits are in
[`shared/commands.ts`](../shared/commands.ts).

### Files on the printer

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/api/v1/printers/:id/files?path=/` | viewer | List a folder |
| GET | `/api/v1/printers/:id/files/download?path=…` | viewer | Download a file |
| POST | `/api/v1/printers/:id/files/upload` | operator | Upload a `.3mf` / `.gcode` (`multipart/form-data`) |
| DELETE | `/api/v1/printers/:id/files?path=…` | operator | Delete a file |
| POST | `/api/v1/printers/:id/files/move` | operator | Move a print file or a `/timelapse` video to the library (`{ path }` → `{ path }` in the library), or up to 500 at once on one printer connection (`{ paths }` → `LibraryMoveManyResult`: what moved where, and what failed with its status) |
| GET | `/api/v1/printers/:id/files/move/progress` | viewer | The move in progress on this printer: files done of total, the current file's bytes and size (`LibraryMoveProgress`; `total: 0` when idle) |
| POST | `/api/v1/printers/:id/print` | operator | Start a print from a `.3mf` on the printer, or from the library with `source: "library"` (sent to the printer's root first) (`PrintRequest`) |
| GET | `/api/v1/printers/:id/files/project?path=…` | viewer | Print preview of a sliced `.3mf`: plates, estimates, filaments, the printer's trays (`ProjectPreview`); `&source=library` for a library file |
| GET | `/api/v1/printers/:id/files/project/thumbnail?path=…&plate=N` | viewer | A plate's thumbnail (PNG); `&source=library` for a library file |
| GET | `/api/v1/printers/:id/timelapses` | viewer | Timelapse videos with the job each was recorded for (`Timelapse[]`); `?refresh=1` skips the 30 s cache |
| GET | `/api/v1/printers/:id/timelapses/thumbnail?path=` | viewer | A timelapse's JPEG thumbnail (X1 series, `/timelapse/thumbnail/*.jpg` only), cached in memory |

### Library (files kept on the server)

Paths are absolute, under `/prints` or `/timelapses` (see [library storage](STORAGE.md#library)).

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/api/v1/library?path=/prints` | viewer | List a folder (`RemoteFile[]`); `/` lists the two folders |
| GET | `/api/v1/library/usage` | viewer | Files and bytes per folder, and the free / total space of its disk (`LibraryUsage`) |
| POST | `/api/v1/library/folders` | operator | New folder (`{ path: parent, name }` → `{ path }`) |
| POST | `/api/v1/library/rename` | operator | Rename a file or folder in place (`{ path, name }` → `{ path }`); files keep their extension, timelapses keep their thumbnail and history link |
| GET | `/api/v1/library/timelapses` | viewer | Every timelapse in the library, with its job and printer (`LibraryTimelapse[]`) |
| GET | `/api/v1/library/download?path=…` | viewer | Download a file |
| GET | `/api/v1/library/stream?path=…` | viewer | Play a video or image (byte ranges; AVI / MKV transcoded to MP4) |
| GET | `/api/v1/library/thumbnail?path=…` | viewer | A timelapse's JPEG thumbnail (`<video>.jpg`) |
| POST | `/api/v1/library/upload?path=/prints` | operator | Add a `.3mf` / `.gcode` under `/prints` (`multipart/form-data`) |
| DELETE | `/api/v1/library?path=…` | operator | Delete a file (a timelapse's thumbnail and history link with it), or an empty folder |

### Filament and costs

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/api/v1/spools` | viewer | Every spool, active first (`Spool[]`) |
| POST | `/api/v1/spools` | operator | Add a spool (`SpoolRequest`) |
| PUT | `/api/v1/spools/:id` | operator | Edit a spool; `archived: true` also takes it out of its printer |
| PUT | `/api/v1/spools/:id/location` | operator | Put it in a printer's tray (`SpoolLocation`), or `{ printerId: null, tray: null }` to unload it |
| DELETE | `/api/v1/spools/:id` | operator | Delete a spool (past jobs keep their usage) |
| GET | `/api/v1/filament/trays` | viewer | Every printer's trays with the spool in each (`PrinterTrays[]`) |
| POST | `/api/v1/filament/import` | operator | Add the filament loaded in these trays to the inventory, one spool each (`TrayImportRequest`); trays that are empty or already have a spool are skipped |
| GET | `/api/v1/costs` | viewer | Currency, prices and printer power draw (`CostsInfo`) |
| PUT | `/api/v1/costs` | admin | Change them (`CostsRequest`); applies to jobs that end afterwards |

When filament is loaded in a tray, the app looks for its spool: by RFID tag, else the spool
already assigned there if it matches, else the only unplaced spool of the same material and
color. Without a match the tray stays without a spool until someone picks or imports one.

Trays are numbered like the printer does: AMS unit × 4 + slot (0–15), an AMS HT unit's id
(128+), 254 for the external spool. Jobs record what they used per slicer filament
(`PrintJob.filaments`) when they end: the full amount for a finished job, the printed share
otherwise.

### History

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/api/v1/history?limit=&offset=` | viewer | Print jobs, newest first (`JobPage`) |
| GET | `/api/v1/history/stats` | viewer | Statistics, overall and per printer (`HistoryStats`) |
| GET | `/api/v1/printers/:id/history` | viewer | One printer's jobs |
| GET | `/api/v1/printers/:id/history/stats` | viewer | One printer's statistics |
| DELETE | `/api/v1/history/:jobId` | operator | Delete a job from the history |

### Administration

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/api/v1/users` | admin | Accounts |
| GET | `/api/v1/account-links` | admin | Pending invitations and reset links |
| GET | `/api/v1/audit` | admin | Security log (last 300 events) |
| GET | `/api/v1/mail` | admin | Email (SMTP) status |
| GET | `/api/v1/auth/policy` | admin | Two-factor requirement and OIDC setup (`LoginPolicyInfo`) |
| GET | `/api/v1/integrations` | admin | MQTT bridge and metrics status (`IntegrationsStatus`) |
| GET | `/api/v1/notification-channels` | admin | Notification channels (`NotificationChannel[]`, secrets left out) |
| POST | `/api/v1/notification-channels` | admin | Add a channel (`NotificationChannelRequest`) |
| PUT | `/api/v1/notification-channels/:id` | admin | Edit a channel; a blank secret setting keeps the stored one |
| DELETE | `/api/v1/notification-channels/:id` | admin | Remove a channel |
| POST | `/api/v1/notification-channels/:id/test` | admin | Send a test notification (502 with the service's reason on failure) |

Account and token management (`/api/v1/auth/password`, `/auth/email`, `/auth/sessions…`,
`/auth/2fa…`, `/auth/passkeys…`, `/auth/oidc…`, `/tokens…`, changes to `/users…`,
`/account-links…` and `/auth/policy`, `/mail/test`) is session only.

## Examples

### curl

In Bash, replace the example origin with your server address. Use the printer ID returned by
the list request in place of `1`. The pause command affects a running job.

```bash
read -rs -p "API token: " TOKEN
echo
BASE=https://printers.example.com/api/v1

# Every printer with its state and progress
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/printers"

# Save a camera snapshot
curl -fsS -H "Authorization: Bearer $TOKEN" -o snapshot.jpg "$BASE/printers/1/camera/snapshot"
```

Run this separately with an operator token when you intend to pause printer 1.

```bash
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"action":"pause"}' "$BASE/printers/1/command"
```

### Home Assistant (REST sensor)

Replace `https://printers.example.com` with your server origin in both examples.
Save a viewer token in `secrets.yaml` for the sensors.

```yaml
bambu_controller_auth: "Bearer bc_…"
```

In `configuration.yaml`, one request feeds several sensors (index `0` is the first printer of
`/api/v1/printers`):

```yaml
rest:
  - resource: https://printers.example.com/api/v1/printers
    headers:
      Authorization: !secret bambu_controller_auth
    scan_interval: 30
    sensor:
      - name: "Printer state"
        value_template: "{{ value_json[0].gcodeState | default('offline', true) }}"
      - name: "Printer progress"
        value_template: "{{ value_json[0].percent }}"
        unit_of_measurement: "%"
      - name: "Printer time remaining"
        value_template: "{{ value_json[0].remainingMinutes }}"
        unit_of_measurement: "min"
        device_class: duration
      - name: "Printer nozzle"
        value_template: "{{ value_json[0].nozzle }}"
        unit_of_measurement: "°C"
        device_class: temperature
      - name: "Printer bed"
        value_template: "{{ value_json[0].bed }}"
        unit_of_measurement: "°C"
        device_class: temperature
    binary_sensor:
      - name: "Printer online"
        value_template: "{{ value_json[0].connection.status == 'online' }}"
        device_class: connectivity
```

To control the printer from Home Assistant, use an **operator** token with a `rest_command`. Store it separately in `secrets.yaml` as `bambu_controller_operator_auth` with the same `Bearer ` prefix.

```yaml
rest_command:
  printer_pause:
    url: https://printers.example.com/api/v1/printers/1/command
    method: post
    headers:
      Authorization: !secret bambu_controller_operator_auth
    content_type: application/json
    payload: '{"action":"pause"}'
```
