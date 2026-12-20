FROM node:20-alpine AS builder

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

COPY package*.json ./

RUN npm config set proxy $HTTP_PROXY \
    && npm config set https-proxy $HTTPS_PROXY \
    && npm ci \
    && npm i -D daisyui@5 \
    && npm config delete proxy \
    && npm config delete https-proxy

COPY . .

# Copy non-CSS frontend source files to the production output.
# CSS source files are handled separately by the Tailwind build below.
RUN mkdir -p /app/dist \
    && cp -r /app/src/. /app/dist/ \
    && rm -rf /app/dist/css/input.css


# Generate the production CSS bundle.
RUN npm run build:css

# Bundle + content-hash the JS and CSS, rewrite the pages to the hashed files, and drop the unbundled
# sources from dist (see scripts/bundle.mjs). The dev image skips this and serves src/ directly.
RUN npm run build:js

# Build identity of this image, served as /build-info.json. The System Information page compares it with
# the backend's to detect a half-upgraded deployment (web and API from different releases). Declared
# here, after the expensive layers, so a new version/commit only rebuilds this last layer.
ARG APP_VERSION=
ARG BUILD_TIME=
ARG BUILD_GIT_BRANCH=
ARG BUILD_GIT_COMMIT=
ARG BUILD_GIT_TAG=
ARG BUILD_GIT_DIRTY=
ARG BUILD_I18N_CHECK=
RUN node -e "const e=process.env;require('fs').writeFileSync('/app/dist/build-info.json',JSON.stringify({version:e.APP_VERSION||'',build_time:e.BUILD_TIME||'',git_branch:e.BUILD_GIT_BRANCH||'',git_commit:e.BUILD_GIT_COMMIT||'',git_tag:e.BUILD_GIT_TAG||'',git_dirty:e.BUILD_GIT_DIRTY||'',i18n_check:e.BUILD_I18N_CHECK||''},null,2))"


FROM nginx:alpine

# Version and build time stamped by scripts/release-images.sh (empty for local builds); applied to
# config.json at container start by docker-entrypoint.d/40-runtime-config.sh.
ARG APP_VERSION=
ARG BUILD_TIME=
ARG BUILD_GIT_BRANCH=
ARG BUILD_GIT_COMMIT=
ARG BUILD_GIT_TAG=
ARG BUILD_GIT_DIRTY=
ARG BUILD_I18N_CHECK=
ENV APP_VERSION=${APP_VERSION} \
    BUILD_TIME=${BUILD_TIME} \
    BUILD_GIT_BRANCH=${BUILD_GIT_BRANCH} \
    BUILD_GIT_COMMIT=${BUILD_GIT_COMMIT} \
    BUILD_GIT_TAG=${BUILD_GIT_TAG} \
    BUILD_GIT_DIRTY=${BUILD_GIT_DIRTY} \
    BUILD_I18N_CHECK=${BUILD_I18N_CHECK}
LABEL org.opencontainers.image.title="uptime-guard-web" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.created="${BUILD_TIME}" \
      org.opencontainers.image.revision="${BUILD_GIT_COMMIT}"

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY security-headers.conf /etc/nginx/snippets/security-headers.conf

# Production nginx root.
RUN sed -i 's|__NGINX_ROOT__|/usr/share/nginx/html|g' \
    /etc/nginx/conf.d/default.conf

COPY --from=builder /app/dist /usr/share/nginx/html

# Applies the optional frame-ancestor allowlist before nginx starts; scripts in /docker-entrypoint.d/
# run in lexical order.
COPY docker-entrypoint.d/30-frame-ancestors.sh /docker-entrypoint.d/30-frame-ancestors.sh
# Applies API_BASE_URL / PRODUCTION_MODE from the container environment to config.json at start.
COPY docker-entrypoint.d/40-runtime-config.sh /docker-entrypoint.d/40-runtime-config.sh
RUN chmod +x /docker-entrypoint.d/30-frame-ancestors.sh /docker-entrypoint.d/40-runtime-config.sh

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]