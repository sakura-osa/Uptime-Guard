"""System information report: probes, issues and the secrecy / resilience guarantees."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from app.core import system_info as si
from app.core.env_provider import EnvProvider

TARGET = SimpleNamespace(
    mode="container",
    host="db",
    port=5432,
    database="stats",
    user="admin",
    password="Sup3r-Secret-Pw",
)
ENGINE = SimpleNamespace(
    url=SimpleNamespace(drivername="postgresql+asyncpg"),
    pool=SimpleNamespace(size=lambda: 10, checkedout=lambda: 1, overflow=lambda: 0),
)


class FakeResult:
    def __init__(self, value=None, row=None):
        self._value, self._row = value, row

    def scalar(self):
        return self._value

    def mappings(self):
        return self

    def one(self):
        return self._row

    def first(self):
        return self._row


class FakeSession:
    """Answers by matching a fragment of the SQL; a fragment mapped to an Exception raises it."""

    def __init__(self, answers, delay=0.0, connect_error=None):
        self.answers, self.delay, self.connect_error = answers, delay, connect_error

    async def __aenter__(self):
        if self.connect_error:
            raise self.connect_error
        return self

    async def __aexit__(self, *exc):
        return False

    @asynccontextmanager
    async def begin_nested(self):
        yield

    async def execute(self, statement):
        await asyncio.sleep(self.delay)
        sql = str(statement)
        for fragment, answer in self.answers.items():
            if fragment in sql:
                if isinstance(answer, Exception):
                    raise answer
                return answer
        return FakeResult(None)


def healthy_answers(**overrides):
    answers = {
        "current_database() AS database": FakeResult(
            row={
                "database": "stats",
                "db_user": "admin",
                "server_version": "16.4",
                "timezone": "Asia/Shanghai",
            }
        ),
        "alembic_version": FakeResult(value=si.alembic_heads()[0] if si.alembic_heads() else "x"),
        "pg_database_size": FakeResult(value=123456),
        "data_directory": FakeResult(value="/var/lib/postgresql/data"),
        "max(check_time)": FakeResult(value=datetime.now(UTC) - timedelta(seconds=30)),
        "FROM uptime_monitor.entity": FakeResult(
            row={"total": 5, "active": 4, "checking": 3, "notifying": 2}
        ),
        'uptime_monitor."group"': FakeResult(row={"total": 2, "active": 2}),
    }
    answers.update(overrides)
    return answers


def factory(**kw):
    return lambda: FakeSession(healthy_answers(**kw.pop("answers", {})), **kw)


def collect(session_factory, env=None, target=TARGET, **kw):
    return asyncio.run(
        si.collect_system_info(
            session_factory=session_factory,
            engine=ENGINE,
            target=target,
            env=EnvProvider(env or {}),
            **kw,
        )
    )


# ---------------------------------------------------------------- pure helpers
def test_redact_url_removes_credentials_only():
    assert si.redact_url("http://user:REDACTED@proxy.local:7890") == "http://***@proxy.local:7890"
    assert si.redact_url("http://proxy.local:7890") == "http://proxy.local:7890"
    assert si.redact_url("") is None and si.redact_url(None) is None


@pytest.mark.parametrize(
    "current,table,heads,known,expected",
    [
        ("a", True, ("a",), True, "up_to_date"),
        ("old", True, ("a",), True, "behind"),
        ("future", True, ("a",), False, "ahead"),
        (None, False, ("a",), False, "not_initialised"),
        ("a", True, (), True, "unknown"),
    ],
)
def test_migration_state(current, table, heads, known, expected):
    assert si.migration_state(current, table, heads, known) == expected


def test_alembic_head_of_this_build_is_resolvable_and_known():
    heads = si.alembic_heads()
    assert len(heads) == 1
    assert si._revision_known(heads[0]) is True
    assert si._revision_known("not-a-revision") is False


# ---------------------------------------------------------------- probe resilience
def test_missing_privilege_for_data_directory_does_not_mark_the_database_down():
    report = collect(factory(answers={"data_directory": PermissionError("must be superuser")}))
    db = report["overview"]["database"]
    assert db["connected"] is True
    assert db["migration"]["state"] == "up_to_date"
    assert report["developer"]["database"]["data_directory_container"] is None


def test_unreachable_database_still_renders_and_is_an_error():
    report = collect(lambda: FakeSession({}, connect_error=ConnectionRefusedError()))
    assert report["overview"]["database"]["connected"] is False
    assert report["overview"]["database"]["error"] == "ConnectionRefusedError"
    assert report["status"]["level"] == "error"
    assert report["status"]["issues"][0]["code"] == "db_unreachable"


def test_a_blackholed_database_is_cut_off_by_the_timeout():
    result = asyncio.run(
        si.probe_database(lambda: FakeSession(healthy_answers(), delay=1.0), timeout=0.05)
    )
    assert result["error"] == "TimeoutError"


# ---------------------------------------------------------------- content
def test_report_is_healthy_and_complete_for_a_normal_install():
    report = collect(
        factory(),
        env={
            "APP_VERSION": "1.0.1",
            "DB_DATA_DIR": "./data/postgres",
            "DB_BACKUP_DIR": "./backups",
            "API_PORT": "8087",
            "WEB_PORT": "8088",
            "DB_BIND_ADDRESS": "127.0.0.1",
            "DB_PUBLISH_PORT": "15432",
        },
    )
    ov = report["overview"]
    assert report["schema_version"] == 2 and report["status"]["level"] in {"ok", "warning"}
    assert ov["monitoring"]["targets_total"] == 5 and ov["monitoring"]["targets_checking"] == 3
    assert ov["monitoring"]["groups_total"] == 2
    assert (
        ov["monitoring"]["last_check_age_seconds"] is not None
        and ov["monitoring"]["last_check_age_seconds"] < 120
    )
    assert ov["database"]["size_bytes"] == 123456 and ov["database"]["server_version"] == "16.4"
    assert ov["storage"]["backup_dir_host"] == "./backups"
    assert ov["network"]["database_published"] == {
        "bind": "127.0.0.1",
        "port": "15432",
        "network_reachable": False,
    }
    assert report["developer"]["runtime"]["python"] and "fastapi" in report["developer"]["packages"]


def test_database_published_to_the_network_is_flagged():
    report = collect(factory(), env={"DB_BIND_ADDRESS": "0.0.0.0", "DB_PUBLISH_PORT": "15432"})
    assert report["overview"]["network"]["database_published"]["network_reachable"] is True


def test_no_secret_ever_leaves_the_report():
    env = {
        "PG_PASS": "Sup3r-Secret-Pw",
        "HTTP_PROXY": "http://bob:hunter2@proxy:3128",
        "GITHUB_TOKEN": "ghp_supersecret",
    }
    text = json.dumps(collect(factory(), env=env))
    for secret in ("Sup3r-Secret-Pw", "hunter2", "ghp_supersecret", "postgresql+asyncpg://"):
        assert secret not in text
    assert "***@proxy:3128" in text


def test_minimal_detail_drops_the_developer_section_and_host_paths():
    report = collect(
        factory(), env={"SYSTEM_INFO_DETAIL": "minimal", "DB_BACKUP_DIR": "/srv/backups"}
    )
    assert report["developer"] is None
    assert report["overview"]["storage"]["backup_dir_host"] is None
    assert report["overview"]["database"]["host"] is None


# ---------------------------------------------------------------- issues
def issue_codes(report):
    return {i["code"] for i in report["status"]["issues"]}


def test_stale_environment_version_is_a_warning(tmp_path, monkeypatch):
    path = tmp_path / "build-info.json"
    path.write_text(json.dumps({"version": "1.2.0"}))
    from app.core import build_info

    build_info._read_file.cache_clear()
    report = collect(factory(), env={"BUILD_INFO_FILE": str(path), "APP_VERSION": "1.0.1"})
    assert "version_override" in issue_codes(report)
    assert report["status"]["level"] == "warning"
    build_info._read_file.cache_clear()


def test_database_behind_this_build_is_an_error():
    report = collect(factory(answers={"alembic_version": FakeResult(value="36ffff93fbdd")}))
    assert report["overview"]["database"]["migration"]["state"] == "behind"
    assert "migration_behind" in issue_codes(report) and report["status"]["level"] == "error"


def test_database_migrated_by_a_newer_app_is_a_warning():
    report = collect(factory(answers={"alembic_version": FakeResult(value="ffffffffffff")}))
    assert report["overview"]["database"]["migration"]["state"] == "ahead"
    assert "migration_ahead" in issue_codes(report)


def test_stalled_checks_are_reported():
    old = datetime.now(UTC) - timedelta(hours=2)
    report = collect(factory(answers={"max(check_time)": FakeResult(value=old)}))
    assert "no_recent_checks" in issue_codes(report)


def test_overall_level_ordering():
    assert si.overall_level([]) == "ok"
    assert si.overall_level([{"level": "info"}]) == "ok"
    assert si.overall_level([{"level": "info"}, {"level": "warning"}]) == "warning"
    assert si.overall_level([{"level": "warning"}, {"level": "error"}]) == "error"


def test_pool_overflow_is_never_negative():
    engine = SimpleNamespace(
        pool=SimpleNamespace(size=lambda: 10, checkedout=lambda: 0, overflow=lambda: -10)
    )
    assert si._pool_state(engine) == {"size": 10, "checkedout": 0, "overflow": 0}


def test_log_directory_is_reported_as_an_absolute_path():
    assert si._log_setting("LOG_DIR").startswith("/")
