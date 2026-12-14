"""Connection target resolution and the startup notice about external database access."""

from __future__ import annotations

import logging

import pytest

from app.core.env_provider import EnvProvider
from app.db.url import database_access_notice, resolve_database_target

BASE = {"PG_DB": "d", "PG_USER": "u", "PG_PASS": "REDACTED"}


def target(**extra: str):
    return resolve_database_target(EnvProvider({**BASE, **extra}))


def test_external_is_the_default_and_uses_pg_host_port():
    t = target(PG_HOST="db.example", PG_PORT="5433")
    assert (t.mode, t.host, t.port) == ("external", "db.example", 5433)


def test_container_mode_ignores_pg_host_and_port():
    t = target(DB_MODE="container", PG_HOST="ignored.example", PG_PORT="1")
    assert (t.mode, t.host, t.port) == ("container", "db", 5432)


def test_container_mode_does_not_need_pg_host():
    assert target(DB_MODE="Container ").host == "db"


@pytest.mark.parametrize(
    ("extra", "message"),
    [
        ({}, "PG_HOST, PG_PORT"),
        ({"PG_HOST": "h", "PG_PORT": "abc"}, "PG_PORT must be an integer"),
        ({"DB_MODE": "swarm"}, "DB_MODE must be one of"),
    ],
)
def test_misconfiguration_is_rejected(extra, message):
    with pytest.raises(RuntimeError, match=message):
        target(**extra)


def test_credentials_are_always_required():
    with pytest.raises(RuntimeError, match="PG_PASS"):
        resolve_database_target(EnvProvider({"DB_MODE": "container", "PG_DB": "d", "PG_USER": "u"}))


def notice(**env: str):
    t = target(DB_MODE="container", **env)
    return database_access_notice(t, EnvProvider(env))


def texts(msgs):
    return " ".join(m for _, m in msgs)


def test_no_notice_in_external_mode():
    t = target(PG_HOST="h", PG_PORT="1")
    assert database_access_notice(t, EnvProvider({})) == []


def test_loopback_publish_is_info_only_and_explains_remote_access():
    msgs = notice(DB_BIND_ADDRESS="127.0.0.1", DB_PUBLISH_PORT="15432")
    assert all(level == logging.INFO for level, _ in msgs)
    text = texts(msgs)
    assert "127.0.0.1:15432" in text
    assert "pgAdmin" in text
    assert "SSH" in text
    assert "database=d" in text
    assert "user=u" in text


def test_network_publish_warns():
    msgs = notice(DB_BIND_ADDRESS="0.0.0.0", DB_PUBLISH_PORT="15432")
    assert any(level == logging.WARNING and "network" in m for level, m in msgs)


@pytest.mark.parametrize("weak", ["admin", "short", "Change-Me"])
def test_network_publish_with_weak_password_warns_again(weak):
    t = resolve_database_target(
        EnvProvider({"DB_MODE": "container", "PG_DB": "d", "PG_USER": "u", "PG_PASS": weak})
    )
    msgs = database_access_notice(
        t, EnvProvider({"DB_BIND_ADDRESS": "0.0.0.0", "DB_PUBLISH_PORT": "15432"})
    )
    assert sum(level == logging.WARNING for level, _ in msgs) == 2


def test_strong_password_does_not_trigger_the_weak_warning():
    msgs = notice(DB_BIND_ADDRESS="0.0.0.0", DB_PUBLISH_PORT="15432")
    assert sum(level == logging.WARNING for level, _ in msgs) == 1


def test_not_published_when_no_port():
    text = texts(notice())
    assert "not published" in text


def test_default_bind_is_loopback():
    assert "127.0.0.1:15432" in texts(notice(DB_PUBLISH_PORT="15432"))


def test_password_never_appears_in_messages():
    assert "S3cure-pass!" not in texts(notice(DB_BIND_ADDRESS="0.0.0.0", DB_PUBLISH_PORT="15432"))
