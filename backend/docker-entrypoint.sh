#!/bin/sh
set -eu

python -m app.db.migrate

exec "$@"
