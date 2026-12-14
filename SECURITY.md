# Security Policy

## Supported versions

Security fixes are applied to the latest maintained version. Users should upgrade to the latest release before requesting support for a vulnerability in an older version.

## Reporting a vulnerability

Please do not disclose suspected vulnerabilities in public issues, discussions, or pull requests.

Use GitHub's **Private vulnerability reporting** feature for this repository if it is enabled. If it is not available, contact the repository maintainer privately through GitHub and request a secure reporting channel. Include:

- The affected version or commit.
- A concise description of the vulnerability and its impact.
- Reproduction steps or a proof of concept that does not access other people's data.
- Any suggested mitigation.

Do not include real credentials, personal data, or production data in the report.

## Response

The maintainer will acknowledge a report as soon as reasonably possible, investigate its impact, and coordinate a fix and disclosure timeline with the reporter. Please allow time for a fix to be prepared before making details public.

## Deployment security

- Generate a unique, high-entropy `API_AUTH_TOKEN` for each deployment.
- Keep database passwords, notification tokens, registry credentials, and proxy credentials out of tracked files.
- Restrict CORS to the exact browser origins that should access the API; do not use `*`.
- Keep API and database ports private unless access is explicitly required and protected by a firewall and trusted reverse proxy.
- Use TLS when exposing the application beyond localhost or a trusted private network.
- Back up the database and test restore procedures.
