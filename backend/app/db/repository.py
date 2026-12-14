from datetime import datetime, timedelta, timezone

from sqlalchemy import or_, select
from sqlalchemy.orm import selectinload

from app.core.logger import get_logger
from app.db.models import Entity, Group, History

log = get_logger(__name__)


def get_entity_tree_query():
    return (
        select(Group)
        .options(selectinload(Group.entities))
        .where(Group.is_enabled.is_(True))
        .order_by(Group.id.asc())
    )


# Query all active (non-archived) entities


def list_enabled_entities_query():
    return select(Entity).where(Entity.enabled.is_(True)).order_by(Entity.id.asc())


# Query historical status by entity_id (url is not unique)
def build_chart_query(entity_id: int):
    return (
        select(
            Entity.name,
            Entity.description,
            Entity.url,
            Entity.check_type,
            Entity.id,
            Entity.last_change_method,
            Entity.max_age_minutes,
            Entity.interval,
            History.status,
            History.check_time,
            History.message,
        )
        .join(History, Entity.id == History.entity_id)
        .where(Entity.id == entity_id)
        .order_by(History.check_time.desc())
    )


def build_chart_query_by_url(url: str):
    """Deprecated: url is not unique. Prefer build_chart_query(entity_id)."""
    return (
        select(
            Entity.name,
            Entity.description,
            Entity.url,
            Entity.check_type,
            Entity.id,
            Entity.last_change_method,
            Entity.max_age_minutes,
            Entity.interval,
            History.status,
            History.check_time,
            History.message,
        )
        .join(History, Entity.id == History.entity_id)
        .where(Entity.url == url)
        .order_by(History.check_time.desc())
    )


def load_history_by_timespan_query(entity_id: int, hours: int):

    if hours <= 0:
        raise ValueError("hours must be greater than zero")

    start_time = datetime.now(timezone.utc) - timedelta(hours=hours)

    return (
        _history_base_query()
        .where(Entity.id == entity_id, History.check_time >= start_time)
        .order_by(History.check_time.asc())
    )


def load_history_by_timespan_of_entities(entity_ids: list[int], hours: int):

    if hours <= 0:
        raise ValueError("hours must be greater than zero")

    start_time = datetime.now(timezone.utc) - timedelta(hours=hours)

    if not entity_ids or not isinstance(entity_ids, list):
        log.error("no entity ids")

    return (
        _history_base_query()
        .where(Entity.id.in_(entity_ids), History.check_time >= start_time)
        .order_by(History.check_time.asc())
    )


def load_history_by_time_query(entity_id: int, start_time, end_time):
    return (
        _history_base_query()
        .where(
            Entity.id == entity_id,
            History.check_time >= start_time,
            History.check_time <= end_time,
        )
        .order_by(History.check_time.desc())
    )


def _history_base_query():
    return select(
        Entity.name,
        Entity.description,
        Entity.url,
        Entity.check_type,
        Entity.id,
        Entity.last_change_method,
        Entity.last_change_key,
        Entity.last_change_time,
        Entity.criteria_type,
        Entity.group_id,
        Entity.max_age_minutes,
        Entity.interval,
        History.status,
        History.check_time,
        History.response_time_ms,
        History.message,
        History.change_method,
        History.change_key,
    ).join(Entity.history)


def load_history_by_id_query(entity_id):
    return (
        select(
            Entity.name,
            Entity.description,
            Entity.url,
            Entity.check_type,
            Entity.id,
            Entity.last_change_method,
            Entity.max_age_minutes,
            Entity.interval,
            History.status,
            History.check_time,
            History.message,
        )
        .join(History, Entity.id == History.entity_id)
        .where(Entity.id == entity_id)
        .order_by(History.check_time.desc())
    )


# Used by watcher


def get_watch_targets_by_ids(entity_ids: list[int]):
    """
    Entities that should be *probed*.

    - entity.enabled must be true (not archived)
    - entity.check_enabled must be true (pause = not in this set)
    - group.is_enabled must be true when grouped (group archive)
    - group.check_enabled is NOT a hard filter: entity can override after cascade
    """
    return (
        select(
            Entity.id,
            Entity.url,
            Entity.name,
            Entity.description,
            Entity.max_age_minutes,
            Entity.check_type,
            Entity.last_change_time,
            Entity.last_change_method,
            Entity.last_change_key,
            Entity.criteria_type,
            Entity.criteria,
            Entity.group_id,
            Entity.icon_url,
            Entity.tags,
            Entity.enabled,
            Entity.check_enabled,
            Entity.notify_enabled,
            Entity.dnd_exempt,
            Entity.interval,
            Entity.proxy_mode,
            Entity.proxy_id,
            Group.is_enabled,
            Group.check_enabled,
            Group.notify_enabled,
            Group.dnd_exempt,
        )
        .outerjoin(Group, Entity.group_id == Group.id)
        .where(
            Entity.id.in_(entity_ids),
            Entity.enabled.is_(True),
            Entity.check_enabled.is_(True),
            or_(
                Entity.group_id.is_(None),
                Group.is_enabled.is_(True),
            ),
        )
        .order_by(Entity.id.asc())
    )


def get_watch_targets_by_group_ids(group_ids: list[int]):
    """
    Watchable entities belonging to any of the given groups.

    Same probe gates as get_watch_targets_by_ids, filtered by group_id.
    """
    return (
        select(
            Entity.id,
            Entity.url,
            Entity.name,
            Entity.description,
            Entity.max_age_minutes,
            Entity.check_type,
            Entity.last_change_time,
            Entity.last_change_method,
            Entity.last_change_key,
            Entity.criteria_type,
            Entity.criteria,
            Entity.group_id,
            Entity.icon_url,
            Entity.tags,
            Entity.enabled,
            Entity.check_enabled,
            Entity.notify_enabled,
            Entity.dnd_exempt,
            Entity.interval,
            Entity.proxy_mode,
            Entity.proxy_id,
            Group.is_enabled,
            Group.check_enabled,
            Group.notify_enabled,
            Group.dnd_exempt,
        )
        .outerjoin(Group, Entity.group_id == Group.id)
        .where(
            Entity.group_id.in_(group_ids),
            Entity.enabled.is_(True),
            Entity.check_enabled.is_(True),
            Group.is_enabled.is_(True),
        )
        .order_by(Entity.id.asc())
    )


def get_watch_targets_query():
    """
    Entities that should be *probed*.

    - entity.enabled must be true (not archived)
    - entity.check_enabled must be true (pause = not in this set)
    - group.is_enabled must be true when grouped (group archive)
    - group.check_enabled is NOT a hard filter: entity can override after cascade
    """
    return (
        select(
            Entity.id,
            Entity.url,
            Entity.name,
            Entity.description,
            Entity.max_age_minutes,
            Entity.check_type,
            Entity.last_change_time,
            Entity.last_change_method,
            Entity.last_change_key,
            Entity.criteria_type,
            Entity.criteria,
            Entity.group_id,
            Entity.icon_url,
            Entity.tags,
            Entity.enabled,
            Entity.check_enabled,
            Entity.notify_enabled,
            Entity.dnd_exempt,
            Entity.interval,
            Entity.proxy_mode,
            Entity.proxy_id,
            Group.is_enabled,
            Group.check_enabled,
            Group.notify_enabled,
            Group.dnd_exempt,
        )
        .outerjoin(Group, Entity.group_id == Group.id)
        .where(
            Entity.enabled.is_(True),
            Entity.check_enabled.is_(True),
            or_(
                Entity.group_id.is_(None),
                Group.is_enabled.is_(True),
            ),
        )
        .order_by(Entity.id.asc())
    )


def get_paused_targets_query():
    """
    Active entities with check_enabled=false — not probed, but watcher
    still writes PAUSED history (same idea as maintenance records).
    """
    return (
        select(
            Entity.id,
            Entity.url,
            Entity.name,
            Entity.description,
            Entity.max_age_minutes,
            Entity.check_type,
            Entity.last_change_time,
            Entity.last_change_method,
            Entity.last_change_key,
            Entity.criteria_type,
            Entity.criteria,
            Entity.group_id,
            Entity.icon_url,
            Entity.tags,
            Entity.enabled,
            Entity.check_enabled,
            Entity.notify_enabled,
            Entity.dnd_exempt,
            Entity.interval,
            Entity.proxy_mode,
            Entity.proxy_id,
            Group.is_enabled,
            Group.check_enabled,
            Group.notify_enabled,
            Group.dnd_exempt,
        )
        .outerjoin(Group, Entity.group_id == Group.id)
        .where(
            Entity.enabled.is_(True),
            Entity.check_enabled.is_(False),
            or_(
                Entity.group_id.is_(None),
                Group.is_enabled.is_(True),
            ),
        )
        .order_by(Entity.id.asc())
    )


# Query History by URL — deprecated (url not unique); prefer get_history_by_entity_id_query
def get_history_by_url_query(url):
    return (
        select(History)
        .join(Entity, Entity.id == History.entity_id)
        .where(Entity.url == url)
        .order_by(History.check_time.desc())
    )


def get_history_by_entity_id_query(entity_id: int):
    return select(History).where(History.entity_id == entity_id).order_by(History.check_time.desc())


def get_latest_history_query():
    return (
        select(
            Entity.id,
            Entity.name,
            Entity.url,
            History.status,
            History.check_time,
            History.message,
        )
        .join(History, Entity.id == History.entity_id)
        .where(Entity.enabled.is_(True))
        .order_by(Entity.id, History.check_time.desc())
    )


def get_latest_history_by_entity_query():
    return (
        select(Entity, History)
        .join(History, Entity.id == History.entity_id)
        .distinct(Entity.id)
        .order_by(Entity.id, History.check_time.desc())
    )


def get_entities_by_group_query(group_id: int):
    return select(Entity).where(Entity.group_id == group_id).order_by(Entity.id.asc())


def get_recent_history_query(entity_id: int, limit: int = 100):
    return (
        select(History)
        .where(History.entity_id == entity_id)
        .order_by(History.check_time.desc())
        .limit(limit)
    )
