# Notification How-To

This guide explains how to configure notification channels, templates, and notification routing in Uptime Guard using the current Apprise integration.

## 1. How notifications are structured

Uptime Guard separates notification configuration into three parts:

```text
Template
  Defines the title and message body using Uptime Guard variables.

Channel
  Defines a delivery destination through an Apprise service URL.

Notification
  Connects one or more channels to a template and gives that route a name.
```

The flow is:

```text
Monitor/check event
      |
      v
Notification name
      |
      v
Notification configuration
      |
      +---- Template
      |
      +---- Channel(s)
                 |
                 v
             Apprise
                 |
        +--------+--------+
        |        |        |
      Telegram  ntfy    Email ...
```

### Important distinctions

- A **channel** is a destination, such as Telegram, Discord, ntfy, or email.
- A **template** defines the title and body sent to the destination.
- A **notification** is a named routing configuration that associates a template with one or more channels.
- A notification's `name` is a routing identifier. It is not the name of a channel.
- The channel `type` field is descriptive. Apprise selects the actual service from the URL scheme.

If a requested notification name has no matching configuration, Uptime Guard attempts to use the `COMMON` notification configuration. Configure `COMMON` as the default route if you want events without a dedicated route to be delivered.

## 2. Create notification channels

A channel contains these fields:

| Field | Description |
|---|---|
| `name` | Display name shown in Uptime Guard. |
| `type` | Descriptive provider/type label. The URL scheme determines the Apprise service. |
| `url` | Apprise service URL. Treat it as a secret when it contains tokens or passwords. |
| `enabled` | Whether the channel is available for notification delivery. |

The examples below use placeholders. Replace them with your own credentials, chat IDs, webhook URLs, and server addresses. Do not include the angle brackets in the final URL.

### 2.1 Telegram

Telegram is a practical default for mobile and desktop notifications.

1. Create a bot with Telegram's `@BotFather`.
2. Copy the bot token.
3. Start a conversation with the bot, or add it to the target group.
4. Obtain the target chat ID.
5. Add the channel to Uptime Guard.

Example channel:

```json
{
  "name": "Telegram",
  "type": "telegram",
  "url": "tgram://<BOT_TOKEN>/<CHAT_ID>/",
  "enabled": true
}
```

Example URL:

```text
tgram://123456789:AAExampleBotToken/987654321/
```

For a Telegram group, use the group's chat ID. Telegram group IDs are often negative numbers.

For a forum supergroup topic, Apprise supports topic routing. Depending on the URL form, the topic can be specified as part of the chat ID or through the `topic` query parameter. See the Apprise Telegram documentation for the exact syntax supported by the installed Apprise version.

Telegram formatting:

- Apprise uses HTML formatting by default for Telegram.
- If the template body is written in Markdown, add `?format=markdown` to the URL.
- Telegram message text has a 4096-character limit. Keep alert templates concise.

Example Markdown URL:

```text
tgram://<BOT_TOKEN>/<CHAT_ID>/?format=markdown
```

Official reference: https://appriseit.com/services/telegram/

### 2.2 Discord

Create a webhook in the target Discord channel:

**Channel Settings → Integrations → Webhooks → New Webhook**

Example:

```json
{
  "name": "Discord",
  "type": "discord",
  "url": "discord://<WEBHOOK_ID>/<WEBHOOK_TOKEN>/",
  "enabled": true
}
```

Official reference: https://appriseit.com/services/discord/

### 2.3 Slack

Create an incoming webhook for the Slack workspace and channel, then use the URL format documented by Apprise.

Example:

```json
{
  "name": "Slack",
  "type": "slack",
  "url": "slack://<TOKEN_A>/<TOKEN_B>/<TOKEN_C>/",
  "enabled": true
}
```

The token components above are placeholders. Use the complete service URL generated for your Slack app.

Official reference: https://appriseit.com/services/slack/

### 2.4 ntfy

ntfy is a lightweight option, particularly if you operate your own ntfy server.

Public ntfy example:

```json
{
  "name": "ntfy",
  "type": "ntfy",
  "url": "ntfy://<TOPIC>",
  "enabled": true
}
```

Self-hosted ntfy example:

```json
{
  "name": "ntfy-home",
  "type": "ntfy",
  "url": "ntfy://<NTFY_HOST>/<TOPIC>",
  "enabled": true
}
```

Use the secure URL scheme and the authentication options documented by Apprise when your ntfy server requires HTTPS or authentication. A topic should be difficult to guess if the server permits unauthenticated publishing.

Official reference: https://appriseit.com/services/ntfy/

### 2.5 Gotify

Gotify is another self-hosted push notification option.

```json
{
  "name": "Gotify",
  "type": "gotify",
  "url": "gotify://<GOTIFY_HOST>/<APP_TOKEN>",
  "enabled": true
}
```

Use `gotifys://` when connecting through HTTPS, according to the Apprise URL syntax supported by your deployment.

Official reference: https://appriseit.com/services/gotify/

### 2.6 Pushover

```json
{
  "name": "Pushover",
  "type": "pushover",
  "url": "pover://<USER_KEY>@<APP_TOKEN>",
  "enabled": true
}
```

Obtain the user key and application/API token from Pushover.

Official reference: https://appriseit.com/services/pushover/

### 2.7 Email

Email is useful as a secondary or audit-friendly notification destination.

Example:

```json
{
  "name": "Email",
  "type": "email",
  "url": "mailto://<USERNAME>:<PASSWORD>@<SMTP_HOST>?to=<RECIPIENT_EMAIL>",
  "enabled": true
}
```

Use an app password or service-specific SMTP credential where possible. Avoid using a primary account password. For TLS/STARTTLS and additional recipients, follow the Apprise email URL syntax for your mail provider.

Official reference: https://appriseit.com/services/email/

### 2.8 Bark

Bark is an option for iOS push notifications.

```json
{
  "name": "Bark",
  "type": "bark",
  "url": "bark://api.day.app/<DEVICE_KEY>",
  "enabled": true
}
```

Official reference: https://appriseit.com/services/bark/

### 2.9 More Apprise services

Apprise supports many additional services. The URL scheme and required URL components vary by provider. Use the official service directory or URL builder rather than guessing a URL:

- Service directory: https://appriseit.com/services/
- URL builder: https://appriseit.com/url-builder/
- Universal URL syntax: https://appriseit.com/getting-started/universal-syntax/

## 3. Create templates

A template defines a notification title and body. Uptime Guard uses `${variable_name}` placeholders.

Example template structure:

```json
{
  "name": "Default Alert",
  "title": "[${app_name}] ${title}",
  "body": "**Status:** ${level}\n**Time:** ${time}\n**Monitor:** ${entity_name}\n**Message:** ${message}\n**URL:** ${watch_url}"
}
```

Use the template fields supported by the context available to the notification. Do not assume every checker provides the same checker-specific values.

### 3.1 Common template variables

The richer notification context can include:

| Variable | Meaning |
|---|---|
| `${app_name}` | Application name. |
| `${version}` | Application version. |
| `${build_time}` | Application build time. |
| `${production_mode}` | Whether the application is running in production mode. |
| `${time}` | Event/notification time. |
| `${entity_id}` | ID of the affected entity. |
| `${entity_name}` | Name of the affected entity. |
| `${watch_url}` | URL associated with the monitor, when available. |
| `${event}` | Event identifier or event context. |
| `${message}` | Event message. |
| `${level}` | Notification level/severity. |
| `${title}` | Event title. |
| `${watch_title}` | Monitor title. |
| `${latest}` | Latest result/value, when available. |
| `${previous}` | Previous result/value, when available. |

The rich context can also expose fields from `CheckResult.data` directly. Those fields depend on the checker and event. Confirm the actual data keys before using them in a template.

The lightweight notification context is smaller. It can include:

| Variable | Meaning |
|---|---|
| `${app_name}` | Application name. |
| `${version}` | Application version. |
| `${build_time}` | Application build time. |
| `${production_mode}` | Production-mode flag. |
| `${time}` | Notification time. |
| `${title}` | Notification title. |
| `${level}` | Notification level/severity. |
| `${content}` | Notification content. |

If a variable is not present in the selected context, it may remain unresolved. A missing value should not be treated as a meaningful string.

### 3.2 General alert template

Use this as a starting point for a general-purpose notification:

```json
{
  "name": "General Alert",
  "title": "[${app_name}] ${title}",
  "body": "Level: ${level}\nTime: ${time}\nMonitor: ${entity_name}\nMessage: ${message}\nURL: ${watch_url}"
}
```

### 3.3 Monitor down template

```json
{
  "name": "Monitor Down",
  "title": "🔴 [${app_name}] Monitor DOWN: ${entity_name}",
  "body": "Monitor: ${entity_name}\nStatus: DOWN\nTime: ${time}\nDetails: ${message}\nURL: ${watch_url}"
}
```

### 3.4 Monitor recovered template

```json
{
  "name": "Monitor Recovered",
  "title": "🟢 [${app_name}] Monitor RECOVERED: ${entity_name}",
  "body": "Monitor: ${entity_name}\nStatus: RECOVERED\nTime: ${time}\nDetails: ${message}\nURL: ${watch_url}"
}
```

### 3.5 Change-detected template

```json
{
  "name": "Change Detected",
  "title": "🟠 [${app_name}] Change detected: ${entity_name}",
  "body": "Monitor: ${entity_name}\nTime: ${time}\nLatest: ${latest}\nPrevious: ${previous}\nDetails: ${message}\nURL: ${watch_url}"
}
```

The down, recovered, and change-detected examples are template patterns, not a guarantee that every installation exposes those exact event names or all listed values. Confirm the event routing names used by the relevant checker and the keys present in its result context before assigning dedicated notification routes.

### 3.6 Lightweight template

For a notification that uses the lightweight context, keep to its smaller variable set:

```json
{
  "name": "Lightweight",
  "title": "[${app_name}] ${title}",
  "body": "Time: ${time}\nLevel: ${level}\n${content}"
}
```

### 3.7 Formatting notes

- Use `${variable_name}` exactly. This is Uptime Guard's template syntax.
- Do not substitute `{{variable_name}}` unless the template engine is explicitly changed to support it.
- Use `\n` for line breaks in JSON strings.
- Telegram defaults to HTML. Avoid inserting untrusted values into HTML markup without escaping them.
- If you use Markdown in Telegram, set the Telegram URL's `format=markdown` option.
- Keep messages short enough for the destination service's limits.

## 4. Create notification routes

A notification connects a template to one or more enabled channels.

Example: create a `COMMON` notification using the general alert template and send it to Telegram, ntfy, and Email.

```json
{
  "name": "COMMON",
  "template_ids": [1],
  "channel_ids": [1, 2, 3],
  "enabled": true
}
```

In this example:

- `name` is the notification routing name.
- `template_ids` references the template record.
- `channel_ids` references the channel records.
- `enabled` controls whether this notification route is active.

The IDs above are examples only. Use the actual IDs returned by your Uptime Guard installation.

### 4.1 Recommended initial setup

For a first installation:

1. Create a Telegram channel.
2. Create an Email or ntfy channel as a secondary destination.
3. Create one general-purpose template.
4. Create a `COMMON` notification that references the template and the channels.
5. Enable the channels and notification.
6. Trigger a test event or use a test-notification facility if your installed version provides one.

This gives you a basic notification route without requiring a separate template and route for every event.

### 4.2 Dedicated routes

Create dedicated notification routes only when different events need different templates or destinations.

For example, you may want:

- A `COMMON` route for general notifications.
- A dedicated route for monitor-down events that sends to Telegram and Email.
- A change-detected route that sends only to a low-noise channel.

The notification name must match the routing name requested by the code that emits the event. Check the relevant checker or notification call site before creating a dedicated route. Do not assume names such as `HTTP`, `PING`, `TCP`, or `CHANGE_DETECTED` are valid unless they are used by your installed version.

## 5. Test a channel independently

Before troubleshooting Uptime Guard configuration, test the Apprise URL itself. If the Apprise CLI is installed, run:

```bash
apprise -vv \
    -t "Uptime Guard - Test Notification" \
    -b "Your notification channel is working." \
    "tgram://<BOT_TOKEN>/<CHAT_ID>/"
```

Replace the URL with the channel URL being tested.

The `-vv` option enables verbose output. Do not paste verbose logs into public issues without checking for tokens, passwords, webhook credentials, and private URLs.

A successful standalone test confirms that the Apprise URL and provider credentials work outside Uptime Guard. It does not confirm that the Uptime Guard template, route, or event mapping is correct.

## 6. Troubleshooting

### No notification is received

Check these items in order:

1. Confirm the channel is enabled.
2. Confirm the channel URL is valid and uses the correct Apprise scheme.
3. Test the URL independently with the Apprise CLI.
4. Confirm the notification route is enabled.
5. Confirm the notification references the intended template and channel IDs.
6. Confirm the event requests the expected notification name.
7. If no dedicated route exists, confirm that a `COMMON` route is configured and enabled.
8. Review Uptime Guard logs for Apprise delivery errors.

### Telegram bot does not send messages

- Send the bot a message first if required for chat discovery.
- Verify the bot token.
- Verify the chat ID, including a negative group ID where applicable.
- Confirm the bot has permission to post in the group.
- For a topic, verify the topic ID and URL syntax.
- Check whether the template uses HTML or Markdown formatting.

### The message contains `${...}` literally

The placeholder was not resolved. Check:

- The variable name spelling.
- Whether the variable is available in the selected notification context.
- Whether the event uses the rich or lightweight context.
- Whether the checker includes the expected key in `CheckResult.data`.

### The message contains `None` or an empty value

The corresponding context value may be missing or null. Use variables that are guaranteed for the selected event, or adjust the template/context handling so optional values have a sensible fallback.

### A channel URL is accepted but delivery fails

A URL may be syntactically accepted by the configuration API but still fail at delivery time because of invalid credentials, unavailable endpoints, provider restrictions, or unsupported URL options. Check the Apprise logs and test the URL independently.

### Only some channels receive the notification

Check each channel independently. Also verify that the notification references all intended channel IDs and that each channel is enabled. A single overall delivery result may not identify which destination failed.

## 7. Security and operational recommendations

- Treat Apprise URLs as credentials. Telegram bot tokens, Discord webhook tokens, SMTP passwords, Gotify tokens, and similar values must not be exposed in screenshots, logs, exports, or public issue reports.
- Use app-specific credentials or restricted tokens where available.
- Prefer HTTPS endpoints for self-hosted notification services.
- Restrict access to notification configuration APIs and backups.
- Use a separate test channel or destination when validating changes.
- Keep a secondary delivery channel for critical alerts.
- Avoid sending every low-priority event to every destination; use dedicated routes where the event routing supports them.

## 8. Implementation notes and limitations

The current integration has several behaviors worth understanding:

1. **Apprise URL determines the provider.** The channel `type` field is descriptive; changing it does not convert one Apprise URL scheme into another.
2. **Template selection:** the current notification manager selects the first enabled template from a notification's configured template IDs. Although the configuration shape permits multiple template IDs, it does not currently provide event-based selection among them. Until that behavior is implemented, configure one enabled template per notification.
3. **Apprise tags:** the notifier passes a tag argument to Apprise, but the loader currently adds URLs without assigning matching Apprise tags. If tag-filtered delivery is used, destinations may not be selected as intended. The implementation should either assign tags when adding each URL or avoid passing a tag filter.
4. **URL validation:** Apprise's `add()` operation can return `False` for an invalid service URL without raising an exception. The loader should check this return value and report failed registrations rather than counting every configured channel as successfully loaded.
5. **Delivery reporting:** a single overall success/failure result does not provide reliable per-channel diagnostics. Per-channel results would make partial delivery failures easier to identify.
6. **Template validation:** unknown placeholders can remain unresolved, and null values can render as the string `None`. Template validation and null fallbacks would make configuration errors easier to catch.
7. **Testing workflow:** a dedicated Test Channel and Test Notification action would make it easier to validate credentials and template rendering without waiting for a real monitor event.

These are implementation observations, not configuration steps. If you are using a later release that has addressed any of these items, follow the behavior of that release.

## 9. Official references

- Apprise service directory: https://appriseit.com/services/
- Apprise URL builder: https://appriseit.com/url-builder/
- Apprise universal URL syntax: https://appriseit.com/getting-started/universal-syntax/
- Apprise Python library: https://appriseit.com/library/
- Telegram: https://appriseit.com/services/telegram/
- Discord: https://appriseit.com/services/discord/
- Slack: https://appriseit.com/services/slack/
- ntfy: https://appriseit.com/services/ntfy/
- Gotify: https://appriseit.com/services/gotify/
- Pushover: https://appriseit.com/services/pushover/
- Email: https://appriseit.com/services/email/
- Bark: https://appriseit.com/services/bark/
