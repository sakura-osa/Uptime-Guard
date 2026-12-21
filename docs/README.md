# Documentation map

This project has two main audiences and several supporting reference sets. The documentation should be read by role, not by file discovery.

## 1. End-user deployment docs

These are for people who receive the bundle, edit `.env`, and run the project from pre-built images.

Primary reading order:

- [FINAL_USER_GUIDE.md](FINAL_USER_GUIDE.md) — end-user quick start and operational flow
- [../bundle/README.md](../bundle/README.md) — runtime bundle details and DB migration commands
- [../bundle/.env.example](../bundle/.env.example) — bundled runtime configuration template
- [../bundle/compose.yml](../bundle/compose.yml) — final-user compose behavior

Purpose:

- set `UPTIME_GUARD_IMAGE` / `UPTIME_GUARD_WEB_IMAGE`
- configure the runtime `.env`
- switch `DB_MODE`
- migrate data safely between external and bundled databases
- keep the end-user workflow completely separate from source-based development

## 2. Developer and operations docs

These are for people working on the repository itself, building locally, and operating the project in dev/prod pipelines.

Primary reading order:

- [DB_MODES.md](DB_MODES.md) — canonical DB mode explanation and migration model
- [IMAGE_RELEASE.md](IMAGE_RELEASE.md) — image publishing and registry workflow
- [Notification-Howto.md](Notification-Howto.md) — Apprise notification channels, templates, routing, and troubleshooting
- [Checkers-Howto.md](Checkers-Howto.md) — checker configuration and troubleshooting
- [Howto.md](Howto.md) — general operational how-to
- [PROXY_FEATURE_SUMMARY.md](PROXY_FEATURE_SUMMARY.md) — proxy feature overview

Purpose:

- source-based development and local build flow
- local or release pipeline database management
- image publishing and registry usage
- notification channel and routing configuration
- operational troubleshooting and feature setup

## 3. Historical and design notes

These records are useful for context but are not the primary runtime or user docs.

- [Status & Color System.md](Status%20&%20Color%20System.md) — includes §22 target info tooltip field meanings
- [Status & Color System — Improvement & Implementation Report.md](Status%20&%20Color%20System%20%E2%80%94%20Improvement%20&%20Implementation%20Report.md)
- [Status & Color System #U2014 Improvement & Implementation Report.md](Status%20&%20Color%20System%20%23U2014%20Improvement%20&%20Implementation%20Report.md)

These are historical design/implementation notes and should not be treated as the main runtime guide.

## 4. Canonical docs by responsibility

### Canonical product docs

- [FINAL_USER_GUIDE.md](FINAL_USER_GUIDE.md)
- [DB_MODES.md](DB_MODES.md)
- [IMAGE_RELEASE.md](IMAGE_RELEASE.md)
- [../bundle/README.md](../bundle/README.md)

### Canonical development docs

- [Notification-Howto.md](Notification-Howto.md)
- [Checkers-Howto.md](Checkers-Howto.md)
- [Howto.md](Howto.md)
- [PROXY_FEATURE_SUMMARY.md](PROXY_FEATURE_SUMMARY.md)

## 5. Recommended reading path

For a new contributor or operator, use this order:

1. Read [FINAL_USER_GUIDE.md](FINAL_USER_GUIDE.md) if you are deploying as a user.
2. Read [DB_MODES.md](DB_MODES.md) if you need to understand external vs bundled DB behavior.
3. Read [IMAGE_RELEASE.md](IMAGE_RELEASE.md) if you are preparing an image release.
4. Read [Notification-Howto.md](Notification-Howto.md) when configuring notification channels, templates, or routes.
5. Use [Checkers-Howto.md](Checkers-Howto.md) or [Howto.md](Howto.md) for other operational details.
6. Keep historical design docs as reference material only.

## 6. Product documentation rule

The project should keep one primary rule:

- end-user runtime documentation must live in the final-user path
- developer and ops documentation must live in the repo/dev path
- historical notes must remain clearly marked as historical reference

This prevents the project from mixing end-user deployment instructions with source-based development guidance.
