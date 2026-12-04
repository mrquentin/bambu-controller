# Bambu Controller – Unraid template

Unraid Community Applications template for **[Bambu Controller](https://github.com/mrquentin/bambu-controller)**:
a self-hosted web app to monitor and control Bambu Lab 3D printers in LAN Only Mode (no cloud, no account).

| | |
|---|---|
| Template | [`bambu-controller.xml`](bambu-controller.xml) |
| Image | `ghcr.io/mrquentin/bambu-controller:latest` (amd64 + arm64) |
| Network | `host` (needed for SSDP printer discovery on UDP 2021/1990) |
| Web UI | `http://[server]:8080/` |
| Support | [GitHub Issues](https://github.com/mrquentin/bambu-controller/issues) |

## Installation

**From Community Applications:** search for *Bambu Controller* in the **Apps** tab and click **Install**.

**Manually** (before the template is listed in CA, or to test changes):

1. *Docker* tab → **Add Container**.
2. In **Template**, paste
   `https://raw.githubusercontent.com/mrquentin/bambu-controller/main/unraid/bambu-controller.xml`
   — or add `https://github.com/mrquentin/bambu-controller` under *Docker → Template repositories*
   and pick *bambu-controller* from the list.
3. Set **APP_SECRET** (see below), or **APP_SECRET_FILE** if the secret comes from a file, and click **Apply**.

Before the first start, if `/mnt/user/appdata/bambu-controller` already exists with another owner:

```sh
chown -R 99:100 /mnt/user/appdata/bambu-controller
```

On each printer, enable **LAN Only Mode** (plus **Developer Mode** on recent firmware; on X1-series
printers also **LAN Mode Liveview**). Open the web UI, create the first account and add the printers —
they are discovered automatically.

## Configuration

| Name | Type | Target | Default | Shown | Description |
|---|---|---|---|---|---|
| Appdata | Path | `/data` | `/mnt/user/appdata/bambu-controller` | always | Database (accounts, printers, audit log). Must be writable by `99:100`. |
| APP_SECRET | Variable (masked) | `APP_SECRET` | — (**required** unless `APP_SECRET_FILE` is set) | always | Encrypts printer access codes at rest. 16+ chars, e.g. `openssl rand -base64 32`. **Keep a copy.** |
| APP_SECRET_FILE | Variable | `APP_SECRET_FILE` | — | advanced | Path *inside the container* to a file holding the secret instead (e.g. `/run/secrets/APP_SECRET`, written by Infisical or another secrets agent). Leave `APP_SECRET` blank when using it, and add a read-only Path mapping for the file. |
| Web UI port | Variable | `PORT` | `8080` | always | Listening port (host networking — change it here if 8080 is taken). |
| Secure cookies (HTTPS) | Variable | `COOKIE_SECURE` | `false` | advanced | `true` when served over HTTPS via a reverse proxy. Enables Secure cookies and HSTS. |
| Trust reverse proxy | Variable | `TRUST_PROXY` | `false` | advanced | `true` behind a reverse proxy so rate limiting / audit log see real client IPs. |
| Session idle timeout (hours) | Variable | `SESSION_IDLE_HOURS` | `72` | advanced | Sign out sessions unused for this long. |
| Session lifetime (days) | Variable | `SESSION_TTL_DAYS` | `30` | advanced | Maximum session lifetime. |
| Allow printers outside the LAN | Variable | `ALLOW_PUBLIC_PRINTER_HOSTS` | `false` | advanced | Allow non-private printer addresses (e.g. routed VPN). |
| Push notification contact | Variable | `VAPID_SUBJECT` | project URL | advanced | `mailto:` or `https:` contact for browser push services. |
| Public URL | Variable | `PUBLIC_URL` | — | advanced | Address users open the app at, e.g. `https://printers.example.com` (no path). Required with SMTP: links in emails are built from it. |
| SMTP server | Variable | `SMTP_HOST` | — | advanced | Turns on email (see below). |
| SMTP port | Variable | `SMTP_PORT` | `587` | advanced | `465` for implicit TLS. |
| SMTP TLS | Variable | `SMTP_TLS` | `auto` | advanced | `auto` (TLS on 465, required STARTTLS otherwise), `tls`, `starttls`, or `none` (unencrypted relay on a trusted network only). |
| SMTP user | Variable | `SMTP_USER` | — | advanced | SMTP login, if the server needs one. |
| SMTP password | Variable (masked) | `SMTP_PASSWORD` | — | advanced | SMTP password (an app password for Gmail / Outlook). |
| SMTP_PASSWORD_FILE | Variable | `SMTP_PASSWORD_FILE` | — | advanced | Path *inside the container* to a file holding the SMTP password instead; add a read-only Path mapping. |
| SMTP sender | Variable | `SMTP_FROM` | — | advanced | Sender, e.g. `Bambu Controller <printers@example.com>`. |
| Audit log retention (days) | Variable | `AUDIT_RETENTION_DAYS` | `90` | advanced | How long security events are kept. |
| Log level | Variable | `LOG_LEVEL` | `info` | advanced | `info`, `warn`, `error` or `debug`. |

**Switching from `APP_SECRET` to `APP_SECRET_FILE`:** the file must contain exactly the same
value, or stored printer access codes can't be decrypted. One trailing newline is ignored; any
other character (spaces included) counts. The container refuses to start if the file is missing,
empty or unreadable, rather than switching to a new key.

**Email (optional):** with **SMTP server**, **SMTP sender** and **Public URL** set (plus user and
password if the server needs a login), admins can email invitations and password reset links and
users get *Forgot password?* on the sign-in page. Incomplete settings stop the container at start
with a message naming the missing one (see the container log). Check it in the web UI:
Settings → Profile (add your address), then Settings → Administration → Email → *Send a test email*.

The template also applies container hardening through *Extra Parameters*:
`--user 99:100 --read-only --tmpfs /tmp:size=64m --cap-drop=ALL --security-opt no-new-privileges:true --pids-limit 256 --memory 1g`.

## Support

- Bugs and questions: <https://github.com/mrquentin/bambu-controller/issues>
- Project and full documentation: <https://github.com/mrquentin/bambu-controller#readme>
- Security issues: report privately to the maintainer, not in public issues.

## License

[MIT](../LICENSE) © 2026 MrQuentinet
