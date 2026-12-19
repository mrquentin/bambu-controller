<img src="assets/icon.svg" width="64" height="64" alt="">

# Bambu Controller

Monitor and control Bambu Lab printers on your local network from a self-hosted web app.
The controller connects directly to printers in **LAN Only Mode**. You create a local
admin account on first use. No Bambu cloud account is required.

- **Monitor** live cameras, temperatures, progress, AMS trays and HMS alerts.
- **Print** from printer storage or a shared library. Preview plates, check model and
  nozzle warnings, map filament, estimate cost and skip individual objects mid-print.
- **Control** lights, fans, speed, heating, movement and extrusion. Pause, resume or
  stop jobs and inspect the G-code console, command log, firmware and raw status.
- **Track** print history, success rates, timelapses, spool usage and energy costs.
  Import AMS spools and follow RFID-tagged filament across trays.

The interface supports English and French. To try it without hardware, use the
[simulated printer](CONTRIBUTING.md#try-a-simulated-printer).

## Running

Choose [Docker Compose](#docker), [Node.js](#nodejs) or the [Unraid template](unraid/README.md).
Keep the server on a trusted network while you create the first admin account.

### Docker

From a checkout of this repository, generate a key for a **new installation**.

```sh
openssl rand -base64 32
```

Save the output as `APP_SECRET=<generated value>` in `.env` next to
[docker-compose.yml](docker-compose.yml). Keep a separate copy of this key.
For an existing installation, reuse its key. [Changing the key requires a migration](docs/STORAGE.md#rotate-app_secret).

On Linux, ensure `./data` is writable by the container user (UID 1000).
For a new data directory, run `sudo install -d -o 1000 -g 1000 -m 700 data`.

```sh
docker compose up -d
docker compose logs --tail=50 bambu-controller
```

Compose uses host networking for discovery and mounts `./data` at `/data`.
If host networking is unavailable, remove `network_mode: host`, add
`ports: ["8080:8080"]` to the service and add printers manually.

The image supports Linux amd64 and arm64 and includes ffmpeg. To verify its provenance, run
`gh attestation verify oci://ghcr.io/mrquentin/bambu-controller:latest --repo mrquentin/bambu-controller`.
To build locally, run `docker compose up -d --build`.

### Node.js

Use **Node.js 24+**. Install ffmpeg for RTSPS cameras (X1, H2 and P2S) and AVI playback.

```sh
npm ci
npm run build
npm start
```

The server runs TypeScript directly and serves the frontend from `web/dist`.
It generates `data/secret.key` if no key is supplied. To use a local `.env` file,
replace `npm start` with `node --env-file=.env server/index.ts`.

## Printer setup

1. Open [localhost:8080](http://localhost:8080) or `http://<server>:8080` and create
   the first admin. To check the server independently, open [the health endpoint](http://localhost:8080/api/v1/health).
2. On the printer, enable **Settings → Network → LAN Only Mode** and, on newer firmware,
   **Developer Mode**. For X1 cameras, enable **LAN Mode Liveview**.
3. Note the access code and serial number. Add the printer using discovery or enter
   its IP address, serial number and access code manually.
4. Check for live temperatures and camera frames. If discovery is empty, try the IP
   directly. If only one feature fails, check its [network ports](docs/PROTOCOL.md#services).
   A1 and P1 cameras use JPEG, while RTSPS cameras require ffmpeg on the server.

## Documentation

| Task | Guide |
|---|---|
| Set environment variables, HTTPS or secret files | [Configuration](docs/CONFIGURATION.md) |
| Invite users, assign roles, require 2FA or set up a proxy | [Accounts and sign-in](docs/ACCOUNTS.md) |
| Move files to a NAS, back up or switch to PostgreSQL | [Storage and migration](docs/STORAGE.md) |
| Send alerts, connect Home Assistant or scrape metrics | [Integrations](docs/INTEGRATIONS.md) |
| Create tokens and automate printer commands | [REST API](docs/API.md) |
| Understand discovery, commands and cameras | [LAN protocol notes](docs/PROTOCOL.md) |
| Run tests or submit changes | [Contributing](CONTRIBUTING.md) · [Roadmap](docs/ROADMAP.md) |

## Settings guides

### Email (optional)

Set `SMTP_HOST`, `SMTP_FROM` and `PUBLIC_URL` to enable invitations and password resets.
[Configure SMTP and send a test email](docs/ACCOUNTS.md#email).

### Single sign-on with OpenID Connect (OIDC)

Register `<PUBLIC_URL>/api/auth/oidc/callback` with your provider.
[Configure OIDC, account linking and group roles](docs/ACCOUNTS.md#openid-connect).

### Notifications

Open **Settings → Notifications → Enable on this device** over HTTPS or localhost.
[Check browser and iOS requirements](docs/INTEGRATIONS.md#browser-notifications).

### Notification channels

Admins can send events to ntfy, Gotify, Discord, Telegram or a webhook.
[Set up channels and verify webhook signatures](docs/INTEGRATIONS.md#notification-channels).

### Home Assistant (MQTT)

Set `MQTT_URL` to publish printer state and events. Check **Settings → Integrations**
for the connection status. [See MQTT discovery and topics](docs/INTEGRATIONS.md#home-assistant-over-mqtt).

### Backup and restore

Download an encrypted export from **Settings → Backup**. Copy library files separately.
[Review what restore replaces](docs/STORAGE.md#backup-and-restore).

## Security

Viewers can monitor every printer. Operators and admins can control every printer.
Use HTTPS for remote access and consider [requiring two-factor authentication](docs/ACCOUNTS.md#requiring-two-factor-authentication).
The server verifies printer certificates against the Bambu CA and serial number by default
and encrypts stored access codes.

[Report vulnerabilities privately](SECURITY.md). The [security review](docs/SECURITY_REVIEW.md)
records findings, monitoring guidance and incident response procedures.

## License

[MIT](LICENSE) © 2026 MrQuentinet
