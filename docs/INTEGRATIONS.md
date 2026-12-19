# Notifications and integrations

[Back to the README](../README.md) · [Configuration](CONFIGURATION.md)

| Goal | Setup |
|---|---|
| Get alerts on one device | [Browser notifications](#browser-notifications) |
| Send alerts to a shared destination | [Notification channels](#notification-channels) |
| Discover printers and automate from events | [Home Assistant over MQTT](#home-assistant-over-mqtt) |
| Poll sensors or send commands | [REST API examples](API.md#examples) |
| Collect time series | [Prometheus metrics](#prometheus-metrics) |

## Browser notifications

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

## Notification channels

Admins can send events directly from the server, even when browser push is unavailable.
In **Settings → Notification channels**, add a destination and choose the events to send.

| Destination | Connection details |
|---|---|
| ntfy | ntfy.sh or a self-hosted server, topic and optional access token |
| Gotify | Server and application token |
| Discord | Channel webhook URL |
| Telegram | Bot token and chat ID |
| Webhook | Endpoint URL and optional signing secret |

Send a test message and check the last delivery or error. Each channel can be disabled independently.

- Tokens and webhook URLs are stored encrypted under `APP_SECRET` and never sent back to the
  browser (leave a secret blank when editing to keep it).
- Destinations are chosen by admins, so they may be on the LAN (a self-hosted ntfy or Gotify,
  Home Assistant's webhook trigger). Redirects are not followed.
- With `PUBLIC_URL` set, notifications link to the printer's page.
- The webhook POSTs JSON: `event` (`finished`, `failed`, `paused`, `hms`, `started`, `test`),
  `type` (the job event), `title`, `body`, `urgency`, `url`, `printer` (`id`, `name`), `job`
  (state, task, progress, layers, error…) and `at` (epoch ms). With a *signing secret*, the
  `X-Bambu-Signature-256` header holds `sha256=` + the hex HMAC-SHA256 of the raw body.

## Home Assistant over MQTT

Set the broker details in the [server environment](CONFIGURATION.md), then restart the app.
With `MQTT_URL` set, the app republishes every printer's state to your MQTT broker (e.g. the
Mosquitto add-on) and announces it with [MQTT discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery):
each printer becomes a device with sensors (print status, progress, remaining time, end time,
job, layers, nozzle / bed / chamber temperatures, fans, speed, health alerts, Wi-Fi signal),
binary sensors (printing, problem, chamber light, connected) and an event entity for job
events (`print_started`, `print_finished`, `print_failed`, `print_paused`, `print_resumed`,
`hms_alert`) to trigger automations on.

```dotenv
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

## Prometheus metrics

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

Put the raw viewer token in `bambu-token` without a `Bearer` prefix. Replace the target with your server hostname.

Series carry `printer` (name) and `serial` labels: `bambu_printer_connected`,
`bambu_printer_state{state}`, `bambu_printer_printing`, `bambu_printer_print_progress_ratio`,
`bambu_printer_print_remaining_seconds`, `bambu_printer_print_layer` / `_layers`,
`bambu_printer_{nozzle,bed}_(target_)temperature_celsius`, `bambu_printer_chamber_temperature_celsius`,
`bambu_printer_fan_speed_ratio{fan}`, `bambu_printer_speed_level`, `bambu_printer_light_on`,
`bambu_printer_hms_alerts`, `bambu_printer_print_error`, `bambu_printer_wifi_signal_dbm`,
`bambu_printer_last_report_timestamp_seconds`, and from the print history the counters
`bambu_jobs_total{status}` (finished, failed, interrupted) and `bambu_print_time_seconds_total`.
