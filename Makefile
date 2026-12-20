COMPOSE := ./scripts/with-build-metadata.sh docker compose -f compose.yml
BACKEND_SERVICE := app
# the data-management worker runs the same image and must follow every backend restart
BACKEND_SERVICES := app dm-worker

# START: build-dev defaults to 1 (build + start containers); build-release defaults to 0 (build only)
build-dev: START ?= 1
build-release: START ?= 0

.PHONY: up build down restart logs \
        db-check db-revision db-upgrade db-downgrade \
        db-current db-history db-head \
        db-status db-use db-init db-verify db-backup db-restore db-seed-export db-seed-import \
        db-psql db-to-container db-to-external bundle-env bundle-zip test-db-scripts \
        sync-version promote-version image-build release-ghcr release-dockerhub release-prep release-ghcr-full release-dockerhub-full \
        publish-all release-tag \
        check-config-sync test-deploy-scripts build-dev build-release git-reset git-finish

up:
	$(COMPOSE) up -d

build:
	$(COMPOSE) build

down:
	$(COMPOSE) down

restart:
	$(COMPOSE) restart $(BACKEND_SERVICES)

logs:
	$(COMPOSE) logs -f $(BACKEND_SERVICES)

db-check:
	$(COMPOSE) exec $(BACKEND_SERVICE) alembic check

db-revision:
	$(COMPOSE) exec $(BACKEND_SERVICE) \
		alembic revision --autogenerate -m "$(MSG)"

db-upgrade:
	$(COMPOSE) exec $(BACKEND_SERVICE) alembic upgrade head

db-downgrade:
	$(COMPOSE) exec $(BACKEND_SERVICE) alembic downgrade -1

db-current:
	$(COMPOSE) exec $(BACKEND_SERVICE) alembic current

db-history:
	$(COMPOSE) exec $(BACKEND_SERVICE) alembic history

db-head:
	$(COMPOSE) exec $(BACKEND_SERVICE) alembic heads

# --- DB mode: standalone <-> bundled container (see docs/DB_MODES.md) ---------
# Examples:
#   make db-init [SEED=seed.json]               make db-restore FILE=database/backups/x.dump FORCE=1
#   make db-to-container                        make db-use MODE=container
db-status:
	deploy/db_ctl.sh status

db-use:
	deploy/db_ctl.sh use $(MODE)

db-init:
	deploy/db_ctl.sh init $(if $(SEED),--seed $(SEED) $(if $(SEED_MODE),--seed-mode $(SEED_MODE),),)

db-verify:
	deploy/db_ctl.sh verify

# Optional: NAME=<stem>  NOTE="text"  QUIESCE=1 (stop the backend meanwhile; records row counts)
db-backup:
	deploy/db_ctl.sh backup $(if $(NAME),--name $(NAME),) $(if $(NOTE),--note "$(NOTE)",) $(if $(QUIESCE),--quiesce,)

db-restore:
	deploy/db_ctl.sh restore $(FILE) $(if $(FORCE),--force,)

db-seed-export:
	deploy/db_ctl.sh seed-export $(FILE)

db-seed-import:
	deploy/db_ctl.sh seed-import $(FILE) $(if $(MODE),--mode $(MODE),)

db-psql:
	deploy/db_ctl.sh psql

db-to-container:
	deploy/db_ctl.sh to-container $(if $(FORCE),--force,)

db-to-external:
	deploy/db_ctl.sh to-external $(if $(FORCE),--force,)

# End-user bundle env example from bundle/.env.template (only UPTIME_GUARD_* come from tracked build-vars)
bundle-env:           ## render bundle/.env.example from bundle/.env.template
	bash scripts/render-bundle-env.sh

# Developer and end-user config must change together: compose.yml vs bundle/compose.yml, .env.template vs
# bundle/.env.template (differences are declared in deploy/compose-sync.json).
# `check-config-sync` runs before every build/release below; SKIP_CONFIG_CHECK=1 bypasses it.
# `build-release` additionally fails when bundle/.env.example is stale (scripts/render-bundle-env.sh --check).
check-config-sync:    ## verify compose files, env templates and examples are consistent
	./scripts/sync-config-examples.sh --check

# End-user bundle: refresh .env.example, then zip without local state
bundle-zip: check-config-sync bundle-env
	cd bundle && zip -qr ../uptime-guard-bundle.zip . -x '.env.template' '.env' 'backups/*' 'data/*' 'logs/*' 'state/*' && cd .. && echo "wrote uptime-guard-bundle.zip"

# Optional image publishing layer. Release-image builds collect Git/i18n metadata automatically.
# Registry settings (REGISTRY_*, IMAGE_TAG, ...) come from the environment first, then deploy/build-vars.json / build-vars.local.json.
# Version source of truth: root VERSION (see scripts/sync-version.sh). Examples:
#   make sync-version                 # VERSION -> deploy/build-vars.json
#   make promote-version VERSION=1.2.3
#   make release-ghcr                 # stamps APP_VERSION from VERSION
#   make release-ghcr IMAGE_TAG=1.2.3
#   SYNC=1 make release-ghcr          # sync VERSION into build-vars, then publish
#   REGISTRY_PROVIDER=ghcr IMAGE_TAG=1.2.3 make release-ghcr
sync-version:         ## write root VERSION into deploy/build-vars.json (templates / image refs)
	./scripts/sync-version.sh

promote-version:      ## safely set VERSION and synchronize generated build metadata (VERSION=1.2.3)
	@test -n "$(VERSION)" || { echo "Usage: make promote-version VERSION=1.2.3" >&2; exit 2; }
	./scripts/promote-version.sh "$(VERSION)"
	@echo
	@echo "Next: update CHANGELOG.md and prepare the release metadata:"
	@echo "  make release-prep"
	@echo "  git add VERSION deploy/build-vars.json bundle/.env.example CHANGELOG.md"
	@echo "  git commit -m \"Release v$(VERSION)\""
	@echo
	@echo "Then publish all registries and create the release tag:"
	@echo "  make publish-all"
	@echo "Or publish one registry, then create the tag/release:"
	@echo "  make release-ghcr-full && make release-tag"
	@echo "  make release-dockerhub-full && make release-tag"
	@echo "release-tag may commit the generated bundle image-reference update from a single-registry publish."

image-build: check-config-sync
	$(if $(SYNC),./scripts/sync-version.sh &&) ./scripts/release-images.sh $(TARGET)

release-ghcr: check-config-sync
	$(if $(SYNC),./scripts/sync-version.sh &&) REGISTRY_PROVIDER=ghcr ./scripts/release-images.sh $(if $(TARGET),$(TARGET),all)

release-dockerhub: check-config-sync
	$(if $(SYNC),./scripts/sync-version.sh &&) REGISTRY_PROVIDER=dockerhub ./scripts/release-images.sh $(if $(TARGET),$(TARGET),all)

# --- Full release pipeline (ordered) ------------------------------------------
# See docs/IMAGE_RELEASE.md §3 for what is required vs optional.

release-prep: ## gates + version + bundle env example. Run before publish.
	$(MAKE) lint-i18n
	$(MAKE) check-config-sync
	$(MAKE) sync-version
	$(MAKE) bundle-env
	@echo ">>> release-prep done (lint-i18n, check-config-sync, sync-version, bundle-env)"

# One-shot GHCR publish after prep. Override IMAGE_TAG if needed.
#   make release-ghcr-full
#   make release-ghcr-full IMAGE_TAG=1.2.3
release-ghcr-full: release-prep
	IMAGE_TAG=$(if $(IMAGE_TAG),$(IMAGE_TAG),$$(tr -d '[:space:]' < VERSION)) 	  $(MAKE) release-ghcr

release-dockerhub-full: release-prep
	IMAGE_TAG=$(if $(IMAGE_TAG),$(IMAGE_TAG),$$(tr -d '[:space:]' < VERSION)) 	  $(MAKE) release-dockerhub

# Create the GitHub Release and version tag after publishing images. The Releases API creates the tag
# without a git tag push, so the tag-push image workflow does not publish the same images again.
release-tag: check-config-sync ## create GitHub Release/tag after image publishing
	./scripts/release-tag.sh $(if $(VERSION),$(VERSION),) $(if $(filter 1 yes true,$(DRY_RUN)),--dry-run,)

# Complete release: publish GHCR + Docker Hub, then push main (if needed) and create the GitHub Release/tag.
publish-all: check-config-sync ## publish both registries, then create the GitHub Release/tag
	./scripts/publish-all.sh $(if $(VERSION),$(VERSION),) $(if $(filter 1 yes true,$(DRY_RUN)),--dry-run,)

git-reset:
	git restore --source=HEAD --staged --worktree -- .
	git reset --hard HEAD                             
	git clean -fd
	git pull
	
git-finish:
# 	make git-reset
	source deploy/git-dev-helper.sh   
	git-dev-finish
# Local builds. production_mode follows the build mode (build-dev: Development, build-release: Production).
#   make build-dev                  development build, starts containers (START=0: build only)
#   make build-release              release build, no-cache, does NOT start containers (START=1: clean with down -v, then start)
build-dev: check-config-sync
	@echo ">>> make build-dev START=$(START) (START=0: build only)"
	START=$(START) UP=$(START) ./scripts/with-build-metadata.sh bash release.sh dev local
build-release: check-config-sync
	@echo ">>> make build-release START=$(START) (START=1: clean + start)"
	START=$(START) UP=$(START) ./scripts/with-build-metadata.sh bash release.sh release

# --- Frontend i18n / lint -----------------------------------------------------
.PHONY: check-i18n check-i18n-strict check-i18n-ci lint-web

check-i18n:
	cd web && node scripts/check-i18n.mjs

check-i18n-strict:
	cd web && node scripts/check-i18n.mjs --strict

check-i18n-ci:
	cd web && node scripts/check-i18n.mjs --strict --scan-src

lint-web:
	cd web && npm run lint

# --- i18n lint / tests / hooks --------------------------------------------------
.PHONY: lint-i18n lint-i18n-strict i18n-prune test-web test-backend install-hooks build-meta

lint-i18n:            ## coverage + hard-coded strings + plurals + zh script + t() scope (errors fail)
	cd web && npm run lint:i18n

lint-i18n-strict:     ## same, but unused keys are errors too
	cd web && npm run lint:i18n:strict

i18n-prune:           ## dry run: list dead catalogue keys (add WRITE=1 to delete them)
	cd web && node scripts/prune-i18n.mjs $(if $(WRITE),--write,)

build-meta:           ## print the build metadata that would be stamped into images (System Information page)
	@bash -c 'source scripts/common/build-meta.sh; collect_build_metadata "$(CURDIR)"; env | grep "^BUILD_" | sort'

test-backend:         ## backend tests (install backend/requirements-dev.txt first)
	cd backend && PG_DB=t PG_USER=t PG_PASS=REDACTED PG_HOST=REDACTED PG_PORT=5432 python -m pytest -q tests

test-db-scripts:      ## backup/restore script regression tests (needs psql/pg_dump + a PostgreSQL server; see the script header)
	bash scripts/tests/db/test_db_migrate.sh
	bash scripts/tests/db/test_dbctl.sh

test-deploy-scripts:  ## build/release scripts and configuration-sync check (no Docker needed: a fake docker is used)
	bash scripts/tests/deploy/test_deploy_scripts.sh

test-web:             ## runtime + linter tests (jsdom)
	cd web && npm test

install-hooks:        ## enable .githooks/pre-commit (runs the i18n lint on web/ changes)
	git config core.hooksPath .githooks
	@echo "git hooks enabled (.githooks)"

.PHONY: i18n-extract i18n-sync i18n-sort i18n-add

i18n-extract:
	cd web && node scripts/extract-i18n.mjs

i18n-sync:
	cd web && node scripts/sync-i18n.mjs

i18n-sort:
	cd web && node scripts/sort-i18n.mjs --by-en

i18n-add:
	cd web && node scripts/add-locale.mjs $(CODE) $(if $(LABEL),--label "$(LABEL)",) $(if $(NATIVE),--native "$(NATIVE)",) $(if $(DIR),--dir $(DIR),)
