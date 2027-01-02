"""create baseline schema and required bootstrap data

Revision ID: 36ffff93fbdd
Revises:
Create Date: 2026-09-30

This is the real Alembic baseline for the pre-Alembic database schema.

The baseline intentionally represents the schema as it existed when Alembic
was first introduced. Changes that were added after this baseline remain in
their existing revisions and are NOT folded into this migration:

- f8d9024be3ad: entity status/stat tables
- fb9d0138807b: stat table comments
- 446c66a8c3af: entity.check_enabled comment
- 139f9d1d4808: stat cleanup indexes
- 7b5d8c1e2f41: maintenance/paused stat counters
- 8c4e7a1d2f90: durable change events
- b7e3f1a9c246: latency_min_ms
- d3f8a1c92e57: nullable history.response_time_ms
- a1c7f4e9b3d2: entity proxy fields

Bootstrap data is included here so a brand-new database is usable after
``alembic upgrade head``. Existing databases must be stamped at the
appropriate revision; stamping does not execute this seed.
"""

import json
from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "36ffff93fbdd"
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "uptime_monitor"

# Settings seeded into a NEW database: the application's code defaults
# (app/core/settings_defaults.py) when the product was first released. Kept as a literal because a
# migration is a frozen snapshot and must not import application code. Later default changes belong
# in explicit data migrations; tests/test_baseline_seed.py compares this with the code defaults.
SEED_SETTINGS = {'checkers.alert_intervals': [0, 5, 10, 15, 30, 60, 120],
 'checkers.content_checker.http_ignore_ssl': 'true',
 'checkers.db.engine.pool_size': '15',
 'checkers.log.console.level': 'INFO',
 'checkers.log.file.level': 'DEBUG',
 'checkers.log.level': 'INFO',
 'checkers.log.module_levels': {'app': 'INFO',
                                'app.api': 'INFO',
                                'app.checks': 'INFO',
                                'app.core': 'INFO',
                                'app.core.scheduler': 'INFO',
                                'app.core.settings_provider': 'INFO',
                                'app.db': 'INFO',
                                'app.services': 'INFO',
                                'app.services.ingest': 'ERROR',
                                'app.services.watcher': 'INFO',
                                'app.tasks': 'INFO',
                                'app.utils': 'INFO',
                                'sqlalchemy.engine': 'WARNING',
                                'uvicorn': 'WARNING',
                                'uvicorn.access': 'WARNING',
                                'uvicorn.error': 'INFO'},
 'checkers.alert_reopen_interval': '5',
 'checkers.max_alert_count': '7',
 'checkers.min_consecutive_failures': '1',
 'checkers.max_concurrency': '20',
 'checkers.notifications.enabled': 'true',
 'checkers.notifications.rate_limit_per_minute': '0',
 'checkers.proxies': [],
 'checkers.docker_hosts': [
     {
         "id": "local",
         "name": "Local socket",
         "enabled": True,
         "endpoint": "/var/run/docker.sock",
         "connection_type": "socket"
     }
 ],
 'checkers.retry_count': '3',
 'checkers.retry_delay': '3',
 'checkers.timeout': '10',
 'checkers.tls.default_critical_days': '7',
 'checkers.tls.default_warn_days': '14',
 'checkers.tls.enabled': 'true',
 'scheduler.interval': '120',
 'scheduler.max_blocks': '144',
 'scheduler.minutely_interval_threshold_seconds': '3600',
 'scheduler.timespan_hours': '6',
 'time_windows.dnd.enabled': 'true',
 'time_windows.dnd.schedules': ['23:00-06:00'],
 'time_windows.maintenance.enabled': 'true',
 'time_windows.maintenance.schedules': ['23:50-05:20'],
 'ui.blocks_compress_enabled': 'false',
 'ui.compact_show_statusbar': 'false',
 'ui.status_bar_merge_same_status': 'false',
 'ui.dark_theme': 'dim',
 'ui.default_max_blocks': '36',
 'ui.default_theme': 'system',
 'ui.default_view_mode': 'relaxed',
 'ui.drag_click_guard_ms': '300',
 'ui.enable_aggregate_mode': 'true',
 'ui.enable_compact_mode': 'true',
 'ui.enable_multi_mode': 'true',
 'ui.enable_relaxed_mode': 'true',
 'ui.filter_mode': 'last',
 'ui.group_default_expanded': 'false',
 'ui.latency.default_expanded': 'false',
 'ui.latency.show_label': 'false',
 'ui.latency.show_sparkline': 'true',
 'ui.update_check.clock_period': 'day',
 'ui.update_check.clock_time': '10:30',
 'ui.update_check.interval_unit': 'hours',
 'ui.update_check.interval_value': 6,
 'ui.update_check.cron': '0 2 * * *',
 'ui.update_check.mode': 'cron',
 'ui.update_check.toast_enabled': True,
 'ui.update_check_state.last_attempt_at': 0,
 'ui.update_check_state.last_error': '',
 'ui.update_check_state.latest.fetched_at': 0,
 'ui.update_check_state.latest.html_url': '',
 'ui.update_check_state.latest.name': '',
 'ui.update_check_state.latest.tag': '',
 'ui.light_theme': 'fantasy',
 'ui.report_targetbar_tab': 'last',
 'ui.show_group_icon': 'false',
 'ui.show_target_icon': 'false',
 'ui.status_bar_density.footprint_px': '18',
 'ui.status_bar_density.max_blocks': '72',
 'ui.status_bar_density.min_blocks': '12'}


def _split_statements(sql: str) -> list[str]:
    """Split a SQL script into single statements (quote/comment/$$-aware).

    The async driver (asyncpg) prepares every statement and rejects "multiple
    commands in one prepared statement", so each statement must be sent on its own.
    """
    out: list[str] = []
    buf: list[str] = []
    i, n = 0, len(sql)
    while i < n:
        c = sql[i]
        two = sql[i : i + 2]
        if two == "--":  # line comment
            j = sql.find("\n", i)
            j = n if j == -1 else j
            buf.append(sql[i:j])
            i = j
        elif two == "/*":  # block comment
            j = sql.find("*/", i + 2)
            j = n if j == -1 else j + 2
            buf.append(sql[i:j])
            i = j
        elif c in ("'", '"'):  # quoted string / identifier ('' and "" are escapes)
            j = i + 1
            while j < n:
                if sql[j] == c:
                    if sql[j + 1 : j + 2] == c:
                        j += 2
                        continue
                    break
                j += 1
            buf.append(sql[i : j + 1])
            i = j + 1
        elif c == "$":  # dollar quoting: $tag$ ... $tag$
            j = i + 1
            while j < n and (sql[j].isalnum() or sql[j] == "_"):
                j += 1
            if j < n and sql[j] == "$":
                tag = sql[i : j + 1]
                end = sql.find(tag, j + 1)
                end = n if end == -1 else end + len(tag)
                buf.append(sql[i:end])
                i = end
            else:
                buf.append(c)
                i += 1
        elif c == ";":
            stmt = "".join(buf).strip()
            if stmt:
                out.append(stmt)
            buf = []
            i += 1
        else:
            buf.append(c)
            i += 1
    tail = "".join(buf).strip()
    if tail:
        out.append(tail)
    return [x for x in out if not all(l.strip().startswith("--") or not l.strip() for l in x.splitlines())]


def _execute(sql: str) -> None:
    for statement in _split_statements(sql):
        op.execute(statement)


def upgrade() -> None:
    _execute(f"CREATE SCHEMA IF NOT EXISTS {SCHEMA}")
    _execute(f"COMMENT ON SCHEMA {SCHEMA} IS 'Uptime Monitor'")

    # ------------------------------------------------------------------
    # Core schema that already existed before Alembic was introduced.
    # ------------------------------------------------------------------
    _execute(
        f"""
        CREATE TABLE {SCHEMA}."group" (
            id BIGSERIAL NOT NULL,
            name TEXT NOT NULL,
            is_enabled BOOLEAN DEFAULT true NOT NULL,
            check_enabled BOOLEAN DEFAULT true NOT NULL,
            notify_enabled BOOLEAN DEFAULT true NOT NULL,
            dnd_exempt BOOLEAN DEFAULT false NOT NULL,
            description TEXT,
            icon_url TEXT,
            icon BYTEA,
            tags TEXT,
            CONSTRAINT group_pkey PRIMARY KEY (id)
        )
        """
    )
    _execute(
        f"""
        COMMENT ON TABLE {SCHEMA}."group" IS 'Entity group';
        COMMENT ON COLUMN {SCHEMA}."group".is_enabled IS 'Active on dashboard; false = archived';
        COMMENT ON COLUMN {SCHEMA}."group".check_enabled IS 'Group check gate';
        COMMENT ON COLUMN {SCHEMA}."group".notify_enabled IS 'Group notify gate';
        COMMENT ON COLUMN {SCHEMA}."group".dnd_exempt IS 'Group-level DND exemption (entities inherit unless entity overrides false-only? entity OR group)';
        """
    )

    _execute(
        f"""
        CREATE TABLE {SCHEMA}.entity (
            id BIGSERIAL NOT NULL,
            url TEXT NOT NULL,
            interval DOUBLE PRECISION,
            enabled BOOLEAN DEFAULT true NOT NULL,
            check_enabled BOOLEAN DEFAULT true NOT NULL,
            notify_enabled BOOLEAN DEFAULT true NOT NULL,
            dnd_exempt BOOLEAN DEFAULT false NOT NULL,
            max_age_minutes INTEGER DEFAULT 0 NOT NULL,
            check_type TEXT DEFAULT 'HTTP'::text NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            name TEXT,
            description TEXT,
            last_change_time TIMESTAMP WITH TIME ZONE,
            last_change_method TEXT,
            last_change_key TEXT,
            icon_url TEXT,
            icon BYTEA,
            group_id BIGINT DEFAULT 1000 NOT NULL,
            tags TEXT,
            criteria TEXT,
            criteria_type TEXT,
            CONSTRAINT entity_pkey PRIMARY KEY (id),
            CONSTRAINT fk_entity_group
                FOREIGN KEY (group_id)
                REFERENCES {SCHEMA}."group" (id)
                ON DELETE RESTRICT
        )
        """
    )
    _execute(
        f"""
        COMMENT ON TABLE {SCHEMA}.entity IS 'Monitor configuration';
        COMMENT ON COLUMN {SCHEMA}.entity.name IS 'Display name';
        COMMENT ON COLUMN {SCHEMA}.entity.description IS 'Description';
        COMMENT ON COLUMN {SCHEMA}.entity.url IS 'Monitor target URL';
        COMMENT ON COLUMN {SCHEMA}.entity.enabled IS 'Active on dashboard; false = archived (soft hide)';
        COMMENT ON COLUMN {SCHEMA}.entity.check_enabled IS 'Include in watcher probes when enabled and group allows';
        COMMENT ON COLUMN {SCHEMA}.entity.notify_enabled IS 'Allow notifications when global/group/entity gates pass';
        COMMENT ON COLUMN {SCHEMA}.entity.dnd_exempt IS 'Exempt from global DND silence; may still notify when in_dnd';
        COMMENT ON COLUMN {SCHEMA}.entity.max_age_minutes IS 'Max data age minutes; 0=disabled (HTTP_TIMESTAMP / last_change_time expiry)';
        COMMENT ON COLUMN {SCHEMA}.entity.check_type IS 'HTTP / HTTP_TIMESTAMP';
        COMMENT ON COLUMN {SCHEMA}.entity.icon_url IS 'icon url';
        """
    )
    _execute(
        f"""
        CREATE INDEX idx_entity_url ON {SCHEMA}.entity (url);
        CREATE INDEX idx_entity_check_type ON {SCHEMA}.entity (check_type);
        CREATE INDEX idx_entity_enabled ON {SCHEMA}.entity (enabled);
        CREATE INDEX idx_entity_check_enabled ON {SCHEMA}.entity (check_enabled);
        """
    )

    _execute(
        f"""
        CREATE TABLE {SCHEMA}.history (
            id BIGSERIAL NOT NULL,
            entity_id BIGINT NOT NULL,
            check_time TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            status SMALLINT NOT NULL,
            response_time_ms INTEGER DEFAULT 0 NOT NULL,
            message TEXT,
            change_method TEXT,
            change_key TEXT,
            CONSTRAINT history_pkey PRIMARY KEY (id),
            CONSTRAINT fk_history_entity
                FOREIGN KEY (entity_id)
                REFERENCES {SCHEMA}.entity (id)
                ON DELETE CASCADE
        )
        """
    )
    _execute(
        f"""
        COMMENT ON TABLE {SCHEMA}.history IS 'Monitor history';
        COMMENT ON COLUMN {SCHEMA}.history.status IS '    NORMAL = 1
    ABNORMAL = 0
    MAINTENANCE = 2  # maintenance';
        COMMENT ON COLUMN {SCHEMA}.history.response_time_ms IS 'Response time in milliseconds';
        COMMENT ON COLUMN {SCHEMA}.history.message IS 'Error message';
        CREATE INDEX idx_history_check_time ON {SCHEMA}.history (check_time DESC);
        CREATE INDEX idx_history_entity_time ON {SCHEMA}.history (entity_id, check_time DESC);
        CREATE INDEX idx_history_status ON {SCHEMA}.history (status);
        """
    )

    # ------------------------------------------------------------------
    # Notification/configuration tables that pre-date the later stat
    # migrations.
    # ------------------------------------------------------------------
    _execute(
        f"""
        CREATE TABLE {SCHEMA}.notification_template (
            id BIGSERIAL NOT NULL,
            name VARCHAR(128) NOT NULL,
            description TEXT,
            enabled BOOLEAN DEFAULT true NOT NULL,
            content JSONB DEFAULT '{{}}'::jsonb NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            PRIMARY KEY (id),
            UNIQUE (name)
        );

        CREATE TABLE {SCHEMA}.notification_channel (
            id BIGSERIAL NOT NULL,
            name VARCHAR(128) NOT NULL,
            type VARCHAR(64) NOT NULL,
            url TEXT NOT NULL,
            enabled BOOLEAN DEFAULT true NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            PRIMARY KEY (id),
            UNIQUE (name)
        );

        CREATE TABLE {SCHEMA}.notification (
            id BIGSERIAL NOT NULL,
            name VARCHAR(128) NOT NULL,
            enabled BOOLEAN DEFAULT true NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            PRIMARY KEY (id),
            UNIQUE (name)
        );

        CREATE TABLE {SCHEMA}.notification_template_link (
            notification_id BIGINT NOT NULL,
            template_id BIGINT NOT NULL,
            position INTEGER DEFAULT 0 NOT NULL,
            PRIMARY KEY (notification_id, template_id),
            FOREIGN KEY (notification_id)
                REFERENCES {SCHEMA}.notification (id)
                ON DELETE CASCADE,
            FOREIGN KEY (template_id)
                REFERENCES {SCHEMA}.notification_template (id)
                ON DELETE RESTRICT
        );

        CREATE TABLE {SCHEMA}.notification_channel_link (
            notification_id BIGINT NOT NULL,
            channel_id BIGINT NOT NULL,
            position INTEGER DEFAULT 0 NOT NULL,
            PRIMARY KEY (notification_id, channel_id),
            FOREIGN KEY (notification_id)
                REFERENCES {SCHEMA}.notification (id)
                ON DELETE CASCADE,
            FOREIGN KEY (channel_id)
                REFERENCES {SCHEMA}.notification_channel (id)
                ON DELETE RESTRICT
        );
        """
    )

    _execute(
        f"""
        CREATE TABLE {SCHEMA}.system_settings (
            key VARCHAR(256) NOT NULL,
            value JSONB NOT NULL,
            category VARCHAR(64) DEFAULT 'system' NOT NULL,
            description TEXT,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            updated_by VARCHAR(128),
            PRIMARY KEY (key)
        );

        COMMENT ON TABLE {SCHEMA}.system_settings IS 'L1/L2 settings KV';

        CREATE TABLE {SCHEMA}.time_windows (
            id BIGSERIAL NOT NULL,
            kind VARCHAR(32) NOT NULL,
            enabled BOOLEAN DEFAULT true NOT NULL,
            start_time TIME WITHOUT TIME ZONE NOT NULL,
            end_time TIME WITHOUT TIME ZONE NOT NULL,
            days_of_week JSONB,
            label VARCHAR(128),
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            PRIMARY KEY (id)
        );

        COMMENT ON TABLE {SCHEMA}.time_windows IS 'Maintenance and DND windows';
        CREATE INDEX idx_time_windows_kind ON {SCHEMA}.time_windows (kind);

        CREATE TABLE {SCHEMA}.config_meta (
            id INTEGER NOT NULL,
            generation INTEGER DEFAULT 1 NOT NULL,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            PRIMARY KEY (id)
        );

        COMMENT ON TABLE {SCHEMA}.config_meta IS 'Settings generation for hot reload';

        CREATE TABLE {SCHEMA}.app_config (
            id INTEGER NOT NULL,
            config JSONB DEFAULT '{{}}'::jsonb NOT NULL,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            PRIMARY KEY (id),
            CONSTRAINT app_config_id_check CHECK (id = 1)
        );

        CREATE TABLE {SCHEMA}.tags (
            id BIGSERIAL NOT NULL,
            is_enabled BOOLEAN DEFAULT true NOT NULL,
            label TEXT,
            owner_id BIGINT,
            CONSTRAINT tags_pkey PRIMARY KEY (id)
        );

        COMMENT ON COLUMN {SCHEMA}.tags.owner_id IS 'group_id or entity_id. ';
        """
    )

    # ------------------------------------------------------------------
    # updated_at trigger function + triggers (present in the production schema).
    # ------------------------------------------------------------------
    _execute(
        f"""
        CREATE FUNCTION {SCHEMA}.set_updated_at() RETURNS trigger
            LANGUAGE plpgsql
            AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

        CREATE TRIGGER trg_app_config_updated_at BEFORE UPDATE ON {SCHEMA}.app_config
            FOR EACH ROW EXECUTE FUNCTION {SCHEMA}.set_updated_at();
        CREATE TRIGGER trg_notification_channel_updated_at BEFORE UPDATE ON {SCHEMA}.notification_channel
            FOR EACH ROW EXECUTE FUNCTION {SCHEMA}.set_updated_at();
        CREATE TRIGGER trg_notification_template_updated_at BEFORE UPDATE ON {SCHEMA}.notification_template
            FOR EACH ROW EXECUTE FUNCTION {SCHEMA}.set_updated_at();
        CREATE TRIGGER trg_notification_updated_at BEFORE UPDATE ON {SCHEMA}.notification
            FOR EACH ROW EXECUTE FUNCTION {SCHEMA}.set_updated_at();
        """
    )

    # ------------------------------------------------------------------
    # Required bootstrap rows. Values equal the application's code defaults
    # (app/core/settings_defaults.py) at the time the product was first released, so a new
    # installation starts with the defaults and not with anybody's personal configuration. Future application
    # default changes belong in explicit data migrations.
    # ------------------------------------------------------------------
    _execute(
        f"""
        INSERT INTO {SCHEMA}."group"
            (id, name, is_enabled, check_enabled, notify_enabled, dnd_exempt)
        VALUES
            (1000, 'Non-Grouped', true, true, true, false)
        ON CONFLICT (id) DO NOTHING;

        INSERT INTO {SCHEMA}.app_config (id, config)
        VALUES (1, '{{}}'::jsonb)
        ON CONFLICT (id) DO NOTHING;

        INSERT INTO {SCHEMA}.config_meta (id, generation)
        VALUES (1, 1)
        ON CONFLICT (id) DO NOTHING;
        """
    )

    # Parameterised on purpose: the JSON text contains ':' which SQLAlchemy would read as bind
    # parameters in a raw SQL string.
    op.get_bind().execute(
        sa.text(
            f"INSERT INTO {SCHEMA}.system_settings (key, value, category, updated_by) "
            "VALUES (:key, CAST(:value AS jsonb), :category, 'alembic_baseline') "
            "ON CONFLICT (key) DO NOTHING"
        ),
        [
            {
                "key": key,
                "value": json.dumps(value),
                "category": key.split(".", 1)[0] if "." in key else "system",
            }
            for key, value in SEED_SETTINGS.items()
        ],
    )

    _execute(
        f"""
        INSERT INTO {SCHEMA}.time_windows
            (kind, enabled, start_time, end_time, days_of_week, label)
        VALUES
            ('maintenance', true, TIME '23:50', TIME '05:20', NULL, NULL),
            ('dnd', true, TIME '23:00', TIME '06:00', NULL, NULL);
        """
    )

    # Keep the sequence above the explicitly seeded group id.
    _execute(
        f"""
        SELECT setval(
            pg_get_serial_sequence('{SCHEMA}."group"', 'id'),
            GREATEST(
                COALESCE((SELECT MAX(id) FROM {SCHEMA}."group"), 1),
                1
            ),
            true
        );
        """
    )


def downgrade() -> None:
    # Baseline downgrade is intentionally destructive, as a baseline is the
    # root schema migration and must be used only against disposable databases.
    _execute(f'DROP SCHEMA IF EXISTS {SCHEMA} CASCADE')
