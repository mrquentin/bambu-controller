# Bambu Controller – Unraid template

Unraid Community Applications template for **[Bambu Controller](https://github.com/mrquentin/bambu-controller)**:
a self-hosted web app to monitor and control Bambu Lab 3D printers in LAN Only Mode (no Bambu cloud account required).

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
use discovery or [enter the printer details manually](../README.md#printer-setup).

## Configuration

See [storage and migration](../docs/STORAGE.md) before moving an existing database or changing the encryption key.

| Name | Type | Target | Default | Shown | Description |
|---|---|---|---|---|---|
| Appdata | Path | `/data` | `/mnt/user/appdata/bambu-controller` | always | Database (accounts, printers, audit log), and the library unless mapped below. Must be writable by `99:100`. |
| Library: print files | Path | `/data/library/prints` | — (appdata) | always | Optional share for print files moved off the printers or uploaded to the library, e.g. `/mnt/user/3d/prints`. Must be writable by `99:100`. |
| Library: timelapses | Path | `/data/library/timelapses` | — (appdata) | always | Optional share for timelapses moved off the printers (one folder per printer), e.g. `/mnt/user/3d/timelapses`. Must be writable by `99:100`. |
| APP_SECRET | Variable (masked) | `APP_SECRET` | — (**required** unless `APP_SECRET_FILE` is set) | always | Encrypts printer access codes at rest. 16+ chars, e.g. `openssl rand -base64 32`. **Keep a copy.** |
| APP_SECRET_FILE | Variable | `APP_SECRET_FILE` | — | advanced | Path *inside the container* to a file holding the secret instead (e.g. `/run/secrets/APP_SECRET`, written by Infisical or another secrets agent). Leave `APP_SECRET` blank when using it, and add a read-only Path mapping for the file. |
| Web UI port | Variable | `PORT` | `8080` | always | Listening port (host networking — change it here if 8080 is taken). |
| Secure cookies (HTTPS) | Variable | `COOKIE_SECURE` | `false` | advanced | `true` when served over HTTPS via a reverse proxy. Enables Secure cookies and HSTS. |
| Trust reverse proxy | Variable | `TRUST_PROXY` | `false` | advanced | `true` behind one reverse proxy so rate limiting / audit log see real client IPs (or the number of proxies, or their addresses / CIDR ranges). |
| Session idle timeout (hours) | Variable | `SESSION_IDLE_HOURS` | `72` | advanced | Sign out sessions unused for this long. |
| Session lifetime (days) | Variable | `SESSION_TTL_DAYS` | `30` | advanced | Maximum session lifetime. |
| Allow printers outside the LAN | Variable | `ALLOW_PUBLIC_PRINTER_HOSTS` | `false` | advanced | Allow non-private printer addresses (e.g. routed VPN). |
| Push notification contact | Variable | `VAPID_SUBJECT` | project URL | advanced | `mailto:` or `https:` contact for browser push services. |
| Public URL | Variable | `PUBLIC_URL` | — | advanced | Address users open the app at, e.g. `https://printers.example.com` (no path). Required with SMTP (links in emails) and OIDC (redirect URI); passkeys are bound to its host name. |
| SMTP server | Variable | `SMTP_HOST` | — | advanced | Turns on email (see below). |
| SMTP port | Variable | `SMTP_PORT` | `587` | advanced | `465` for implicit TLS. |
| SMTP TLS | Variable | `SMTP_TLS` | `auto` | advanced | `auto` (TLS on 465, required STARTTLS otherwise), `tls`, `starttls`, or `none` (unencrypted relay on a trusted network only). |
| SMTP user | Variable | `SMTP_USER` | — | advanced | SMTP login, if the server needs one. |
| SMTP password | Variable (masked) | `SMTP_PASSWORD` | — | advanced | SMTP password (an app password for Gmail / Outlook). |
| SMTP_PASSWORD_FILE | Variable | `SMTP_PASSWORD_FILE` | — | advanced | Path *inside the container* to a file holding the SMTP password instead; add a read-only Path mapping. |
| SMTP sender | Variable | `SMTP_FROM` | — | advanced | Sender, e.g. `Bambu Controller <printers@example.com>`. |
| OIDC issuer | Variable | `OIDC_ISSUER` | — | advanced | Turns on single sign-on (see below): the provider's issuer URL. |
| OIDC client ID | Variable | `OIDC_CLIENT_ID` | — | advanced | Client registered at the provider. Required with the issuer. |
| OIDC client secret | Variable (masked) | `OIDC_CLIENT_SECRET` | — | advanced | Its secret; leave empty for a public client (PKCE only). |
| OIDC_CLIENT_SECRET_FILE | Variable | `OIDC_CLIENT_SECRET_FILE` | — | advanced | Path *inside the container* to a file holding the secret instead; add a read-only Path mapping. |
| OIDC button label | Variable | `OIDC_LABEL` | `SSO` | advanced | Sign-in button text: *Sign in with …* |
| OIDC scopes | Variable | `OIDC_SCOPES` | `openid profile email` | advanced | Scopes requested; add the one carrying groups if needed. |
| OIDC username claim | Variable | `OIDC_USERNAME_CLAIM` | `preferred_username` | advanced | Claim naming the accounts it creates. |
| OIDC create accounts | Variable | `OIDC_AUTO_CREATE` | `false` | advanced | Create accounts for new users; off: they link an existing account first. |
| OIDC default role | Variable | `OIDC_DEFAULT_ROLE` | `viewer` | advanced | Role of created accounts, unless groups decide. |
| OIDC groups claim | Variable | `OIDC_GROUPS_CLAIM` | — | advanced | Claim with the user's groups (e.g. `groups`): the role then follows them. |
| OIDC admin / operator / viewer groups | Variable | `OIDC_ADMIN_GROUPS` / `OIDC_OPERATOR_GROUPS` / `OIDC_VIEWER_GROUPS` | — | advanced | Groups giving each role (comma-separated). |
| OIDC second factor | Variable | `OIDC_2FA` | `local` | advanced | `local`: the app's own second factor is still asked after the provider; `provider`: trust the provider's MFA. |
| Proxy auth header | Variable | `AUTH_PROXY_HEADER` | — | advanced | Sign in by a reverse proxy's header (see below), e.g. `Remote-User`. Empty: off. |
| Proxy auth trusted addresses | Variable | `AUTH_PROXY_TRUSTED` | — | advanced | The proxy's IP address(es) / CIDR range(s) allowed to set it. Required with the header. |
| Proxy auth create accounts | Variable | `AUTH_PROXY_AUTO_CREATE` | `false` | advanced | Create accounts (without password) for unknown user names. |
| Proxy auth default role | Variable | `AUTH_PROXY_DEFAULT_ROLE` | `viewer` | advanced | Role of created accounts, unless groups decide. |
| Proxy auth email header | Variable | `AUTH_PROXY_EMAIL_HEADER` | — | advanced | Header with the email of created accounts, e.g. `Remote-Email`. |
| Proxy auth groups header | Variable | `AUTH_PROXY_GROUPS_HEADER` | — | advanced | Header with the user's groups, e.g. `Remote-Groups`: the role then follows them. |
| Proxy auth admin / operator / viewer groups | Variable | `AUTH_PROXY_ADMIN_GROUPS` / `AUTH_PROXY_OPERATOR_GROUPS` / `AUTH_PROXY_VIEWER_GROUPS` | — | advanced | Groups giving each role (comma-separated). |
| Audit log retention (days) | Variable | `AUDIT_RETENTION_DAYS` | `90` | advanced | How long security events are kept. |
| Log level | Variable | `LOG_LEVEL` | `info` | advanced | `info`, `warn`, `error` or `debug`. |

**Switching from `APP_SECRET` to `APP_SECRET_FILE`:** the file must contain exactly the same
value, or stored printer access codes can't be decrypted. One trailing newline is ignored; any
other character (spaces included) counts. The container refuses to start if the file is missing,
empty or unreadable, rather than switching to a new key.

**Library (optional):** Files → *To library* (and the Timelapses gallery) moves print files and
timelapses off a printer's SD card / storage to the server; Files → *Library* prints them on any
printer. Without mappings they go to `appdata/library/`. To keep them on shares instead, set
**Library: print files** and **Library: timelapses**, and make the shares writable by the
container:

```sh
mkdir -p /mnt/user/3d/prints /mnt/user/3d/timelapses
chown -R 99:100 /mnt/user/3d/prints /mnt/user/3d/timelapses
```

**Email (optional):** with **SMTP server**, **SMTP sender** and **Public URL** set (plus user and
password if the server needs a login), admins can email invitations and password reset links and
users get *Forgot password?* on the sign-in page. Incomplete settings stop the container at start
with a message naming the missing one (see the container log). Check it in the web UI:
Settings → Profile (add your address), then Settings → Administration → Email → *Send a test email*.

**Single sign-on (optional):** at your provider (Authentik, Keycloak, Authelia…), create an OIDC
client with the redirect URI `<Public URL>/api/auth/oidc/callback`, then fill in **OIDC issuer**,
**OIDC client ID**, **OIDC client secret** and **Public URL**. The sign-in page gets a
*Sign in with …* button. Without **OIDC create accounts**, users link their provider account to
their existing one in Settings → Single sign-on. Admins see the setup in Settings → Sign-in.

**Sign-in through a reverse proxy (optional):** if your proxy already signs users in (Authelia,
Authentik, oauth2-proxy… with SWAG, Nginx Proxy Manager or Traefik forward-auth), set
**Proxy auth header** to the header it passes (e.g. `Remote-User`) and **Proxy auth trusted
addresses** to the proxy container's IP or its Docker network range (e.g. `172.18.0.0/16`). The
header is only trusted from those addresses, so keep the WebUI port unreachable except through
the proxy, or limit the trusted range to the proxy itself. Two-factor authentication is then
the proxy's job.

**Passkeys and two-factor authentication** need no container setting: users add them in
Settings → Two-factor authentication / Passkeys, and an admin can require 2FA for admins, or
operators and admins, in Settings → Sign-in. Passkeys only work when the UI is reached **over
HTTPS by a host name** (through a reverse proxy such as SWAG or Nginx Proxy Manager, with
**Public URL** set to that address), not at `http://[server]:8080`.

The template also applies container hardening through *Extra Parameters*:
`--user 99:100 --read-only --tmpfs /tmp:size=64m --cap-drop=ALL --security-opt no-new-privileges:true --pids-limit 256 --memory 1g`.

## Support

- Bugs and questions: <https://github.com/mrquentin/bambu-controller/issues>
- Project and full documentation: <https://github.com/mrquentin/bambu-controller#readme>
- Security issues: report privately to the maintainer, not in public issues.

## License

[MIT](../LICENSE) © 2026 MrQuentinet
