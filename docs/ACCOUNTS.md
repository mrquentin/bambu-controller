# Accounts and sign-in

[Back to the README](../README.md) · [Configuration](CONFIGURATION.md)

Start with a local admin account. [Invite users](#users-and-roles), configure [email](#email)
for self-service resets, then choose whether to [require a second factor](#requiring-two-factor-authentication).
Users can enroll an [authenticator app](#two-factor-authentication) or [passkey](#passkeys).

For shared sign-in, use [OpenID Connect](#openid-connect) when the app should handle the
provider callback. Use [forward authentication](#forward-authentication) when a trusted
reverse proxy already authenticates requests.

## Users and roles

A role applies across all printers. Each role includes the permissions above it in the table.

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
token. See [API.md](API.md) for the endpoints, the compatibility policy and examples.

Each account can have an **email address** (Settings → Profile; admins can set it too). It
signs in like the username and must be unique.

## Email

Set the [SMTP variables](CONFIGURATION.md#email-and-push-notifications), restart the app,
then open **Settings → Administration → Email**. Check the status and send a test
message to your own address.

Users can now select **Forgot password?** on the sign-in page. Reset links expire after
24 hours. Each account can receive one reset email every five minutes. Admins can also
email invitations and reset links. New accounts inherit the invitation address.

```dotenv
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

## Two-factor authentication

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

## Passkeys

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

## Requiring two-factor authentication

In **Settings → Sign-in**, an admin chooses who must use two-factor authentication (an
authenticator app or a passkey): **nobody** (default), **administrators**, or **operators
and administrators** (viewers then still decide for themselves). It applies at once: a
covered user without a second factor can only set one up (their session opens on that
screen, at the next request) until they do, and can't remove their last one. Settings →
Users flags them as *2FA missing*. An admin must have a second factor before requiring it
for admins. API tokens that already exist keep working, and forward-auth sign-ins are left
to the proxy.

## OpenID Connect

The sign-in page can offer *Sign in with …* through an OIDC provider (Authentik, Keycloak,
Authelia, Zitadel, Google…). Register the app at the provider as a confidential (or public,
PKCE-only) client with the redirect URI `<PUBLIC_URL>/api/auth/oidc/callback`, then:

```dotenv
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
- With `OIDC_GROUPS_CLAIM`, each sign-in assigns the highest role matching the groups in
  the ID token or user info response. If no group matches, the app denies access and
  revokes the linked account's sessions and API tokens. Passwords and passkeys stop
  working until a successful group check or **Settings → Users → Restore access**.
  The last admin is never demoted or locked out.
- `OIDC_2FA=local`: after the provider, the app still asks for the account's own second factor
  (authenticator app or passkey) when it has one, and the admin's 2FA requirement applies.
  `OIDC_2FA=provider`: the provider's sign-in is trusted to include MFA; neither is asked.
- Password and passkey sign-in keep working. An account's last way to sign in can't be
  unlinked or removed.

## Forward authentication

If a reverse proxy already signs users in (Authelia, Authentik, oauth2-proxy…), the app can
trust the user name it passes in a header instead of asking for a password:

```dotenv
AUTH_PROXY_HEADER=Remote-User            # header with the user name
AUTH_PROXY_TRUSTED=172.18.0.5         # the proxy's address(es) or CIDR range(s): required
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
