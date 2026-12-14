# Contributing to Uptime Guard

Thank you for considering a contribution.

## Before you start

- Search existing issues and pull requests before opening a new one.
- For a substantial change, open an issue first to discuss the proposed behavior and scope.
- Keep changes focused. Avoid unrelated refactoring in bug-fix pull requests.
- Do not include credentials, personal data, production data, private infrastructure details, or generated runtime state.

## Development environment

The project uses:

- Python 3.12 for the backend
- Node.js 22 and npm for the frontend
- Docker Engine with Docker Compose v2 for container builds
- PostgreSQL for backend integration tests

Use a Python virtual environment for backend dependencies:

```bash
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r backend/requirements-dev.txt
```

Install frontend dependencies:

```bash
cd web
npm ci
cd ..
```

Create local configuration from the documented examples. Keep real credentials in ignored local files or environment variables; never commit them.

## Checks

Run the checks relevant to your change before submitting a pull request:

```bash
make check-config-sync
make lint-i18n
make test-web
make test-backend
make test-deploy-scripts
```

Database script tests require PostgreSQL client tools and a test PostgreSQL instance:

```bash
make test-db-scripts
```

For container changes, validate the Compose configuration and build the affected images. Do not publish images from a contribution branch.

## Pull requests

A pull request should include:

- A concise description of the problem and the solution.
- The reason for any behavior or configuration change.
- Tests and checks performed, including anything not run.
- Screenshots for user-visible frontend changes, where useful.
- Documentation and translations updated when behavior or UI text changes.

Keep commits and diffs focused. Do not commit generated files, local configuration, logs, database files, backups, or build artifacts unless the project explicitly requires them.

## Security issues

Do not report exploitable vulnerabilities in public issues. Follow the private reporting instructions in [SECURITY.md](SECURITY.md).
