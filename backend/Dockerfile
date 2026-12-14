FROM python:3.13-slim

WORKDIR /app

# Build-time only: docker (buildkit) auto-injects these predefined proxy
# ARGs as env vars into every RUN step of this stage, without needing an
# ENV instruction. Deliberately NOT re-exported via ENV below — an ENV
# here would persist into the final image and make every container get
# a single global outbound proxy at runtime, for every request the app
# makes. Runtime proxying is per-target now (Settings > Checkers >
# Proxies + Entity.proxy_mode / resolve_proxy()), not a container-wide
# setting, so these three must stay build-args-only.
ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY

COPY requirements.txt .

ENV PIP_DEFAULT_TIMEOUT=100 \
    PIP_RETRIES=10

RUN pip install --upgrade pip \
    && pip install --no-cache-dir \
         --retries 10 \
         --timeout 100 \
         -r requirements.txt \
    && rm -rf /var/lib/apt/lists/*
    
# PostgreSQL client tools (pg_dump / pg_restore / psql) for the data-management worker, which runs from this same
# image. The client must be at least as new as the database server, so it comes from the PostgreSQL project's
# own repository (Debian's package is often older); override with --build-arg PG_CLIENT_MAJOR=<n>.
ARG PG_CLIENT_MAJOR=18
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo "$VERSION_CODENAME")-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends "postgresql-client-${PG_CLIENT_MAJOR}" iputils-ping \
    && apt-get purge -y --auto-remove curl \
    && rm -rf /var/lib/apt/lists/*

# alembic
COPY alembic.ini .
COPY alembic ./alembic
COPY app ./app
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# Backup / restore / migrate tool: run by the dm-worker AND by bundle/dbctl.sh (the `dbtool` service), so both always
# use the version that belongs to this image and its PostgreSQL client.
COPY tools/db-migrate.sh /opt/tools/db-migrate.sh

# Fail the BUILD (not the first container start) if this image cannot run the data-management worker: the module
# must be present and the PostgreSQL tools must work. An image without them would crash-loop the dm-worker service.
RUN python -c "import app.data_mgmt.worker" \
    && pg_dump --version && pg_restore --version && psql --version \
    && flock --version >/dev/null && sha256sum --version >/dev/null \
    && test -s /opt/tools/db-migrate.sh && sh -n /opt/tools/db-migrate.sh

# Build identity, stamped by scripts/release-images.sh / scripts/with-build-metadata.sh (all empty for a
# plain `docker build`). It is written to /app/build-info.json instead of being exported as ENV on
# purpose: a file inside the image cannot be shadowed by a stale APP_VERSION in the operator's .env,
# so the System Information page always knows which image is really running (app/core/build_info.py).
# Late in the file so changing these does not invalidate the dependency layers.
ARG APP_VERSION=
ARG BUILD_TIME=
ARG BUILD_GIT_BRANCH=
ARG BUILD_GIT_COMMIT=
ARG BUILD_GIT_TAG=
ARG BUILD_GIT_DIRTY=
ARG BUILD_I18N_CHECK=
RUN python -c "import json,os;e=os.environ.get;json.dump({'version':e('APP_VERSION',''),'build_time':e('BUILD_TIME',''),'git_branch':e('BUILD_GIT_BRANCH',''),'git_commit':e('BUILD_GIT_COMMIT',''),'git_tag':e('BUILD_GIT_TAG',''),'git_dirty':e('BUILD_GIT_DIRTY',''),'i18n_check':e('BUILD_I18N_CHECK','')},open('/app/build-info.json','w'),indent=2)"
LABEL org.opencontainers.image.title="uptime-guard-app" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.created="${BUILD_TIME}" \
      org.opencontainers.image.revision="${BUILD_GIT_COMMIT}"
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]

CMD ["uvicorn","app.main:app","--host","0.0.0.0","--port","8000","--no-access-log","--log-level","info"]