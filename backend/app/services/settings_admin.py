"""Admin write path for system_settings + config_generation."""

from __future__ import annotations

from typing import Any

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.core.settings_defaults import (
    deep_merge,
    flatten_settings,
    merge_namespace,
    prepare_checkers_patch,
    prepare_time_windows_patch,
)
from app.core.settings_provider import get_settings_provider
from app.db.models import ConfigMeta, Entity, SystemSetting

log = get_logger(__name__)


class StaleGenerationError(ValueError):
    """The settings changed since the client loaded them (optimistic concurrency, design 5.3)."""

    def __init__(self, expected: int, current: int) -> None:
        super().__init__(f"settings generation is {current}, the request was based on {expected}")
        self.expected = expected
        self.current = current


async def lock_generation(session: AsyncSession) -> ConfigMeta:
    """Lock the one generation row (SELECT ... FOR UPDATE) until the transaction ends, creating it when missing.

    Every settings writer goes through this, so two concurrent PATCHes are serialized and the +1 can not be lost.
    """
    meta = (
        await session.execute(select(ConfigMeta).where(ConfigMeta.id == 1).with_for_update())
    ).scalar_one_or_none()
    if meta is None:
        meta = ConfigMeta(id=1, generation=0)
        session.add(meta)
        await session.flush()
    return meta


async def bump_generation(session: AsyncSession) -> int:
    meta = await lock_generation(session)
    meta.generation = int(meta.generation or 0) + 1
    await session.flush()
    return int(meta.generation)


async def get_settings_tree(session: AsyncSession) -> dict[str, Any]:
    sp = get_settings_provider()
    await sp.reload_from_db(session)
    return sp.get_snapshot()


async def patch_settings_namespace(
    session: AsyncSession,
    namespace: str,
    data: dict[str, Any],
    *,
    updated_by: str | None = None,
    expected_generation: int | None = None,
) -> dict[str, Any]:
    """
    Merge ``data`` into namespace (scheduler|checkers|ui|time_windows)
    and persist flat keys.

    ``expected_generation``: when given, the PATCH is refused with StaleGenerationError unless the settings are
    still at that generation (checked under the generation row lock, so it is race-free).

    The database rows under this namespace are reconciled against the
    merged settings tree:

    - existing keys are updated
    - missing keys are inserted
    - stale keys are deleted
    - duplicate rows for the same key are collapsed
    """
    if namespace not in ("scheduler", "checkers", "ui", "time_windows"):
        raise ValueError(f"unsupported namespace: {namespace}")

    # List-valued settings edited as a whole in the admin UI. recovery_notify
    # check types are validated against the backend CheckType enum, so a typo (or
    # a type that does not exist) is rejected here instead of being saved and
    # silently never matching a checker; module_levels is canonicalised.
    if namespace == "checkers" and isinstance(data, dict):
        data = prepare_checkers_patch(data)

    # Serialize settings writers and check optimistic concurrency BEFORE reading the current tree.
    meta = await lock_generation(session)
    if expected_generation is not None and int(meta.generation or 0) != int(expected_generation):
        raise StaleGenerationError(int(expected_generation), int(meta.generation or 0))

    # ------------------------------------------------------------------
    # 1. Build the final namespace tree
    # ------------------------------------------------------------------
    current = await get_settings_tree(session)

    if namespace == "time_windows" and isinstance(data, dict):
        # Validate rules / derive schedules before merge. Raises ScheduleRuleError.
        data = prepare_time_windows_patch(data, current.get("time_windows") or {})

    merged_ns = merge_namespace(
        namespace,
        current.get(namespace) or {},
        data,
    )
    if namespace == "time_windows":
        # `rules` is the only stored copy: a legacy `schedules` key must not survive the merge (it is deleted from the
        # database as a stale key below).
        for kind_block in merged_ns.values():
            if isinstance(kind_block, dict):
                kind_block.pop("schedules", None)

    # A regular settings PATCH must never orphan entities that reference a proxy.
    # Deleting referenced proxies is only allowed through the dedicated atomic
    # replacement endpoint, which updates entities and settings in one transaction.
    if namespace == "checkers":
        old_proxies = current.get("checkers", {}).get("proxies") or []
        new_proxies = merged_ns.get("proxies") or []
        old_ids = {str(p.get("id")) for p in old_proxies if isinstance(p, dict) and p.get("id") is not None}
        new_ids = {str(p.get("id")) for p in new_proxies if isinstance(p, dict) and p.get("id") is not None}
        removed_ids = old_ids - new_ids
        if removed_ids:
            refs = await session.execute(
                select(Entity.proxy_id, Entity.id, Entity.name, Entity.url)
                .where(Entity.proxy_id.in_(removed_ids))
                .limit(1)
            )
            reference = refs.first()
            if reference:
                raise ValueError(
                    "Cannot delete a proxy that is still referenced by entities. "
                    "Use the proxy replacement workflow to replace it or disable proxy use."
                )

    current[namespace] = merged_ns

    # ------------------------------------------------------------------
    # 2. Flatten final namespace
    # ------------------------------------------------------------------
    flat = flatten_settings({namespace: merged_ns})
    desired_keys = set(flat)

    # ------------------------------------------------------------------
    # 3. Load ALL existing rows under this namespace
    #
    # Do NOT convert directly to dict because duplicate DB rows would
    # be silently discarded.
    # ------------------------------------------------------------------
    prefix = namespace + "."

    result = await session.execute(
        select(SystemSetting).where(SystemSetting.key.startswith(prefix))
    )
    existing_rows = result.scalars().all()

    # ------------------------------------------------------------------
    # 4. Reconcile DB rows with desired state
    #
    # existing_by_key:
    #     key -> [row1, row2, ...]
    #
    # This deliberately keeps duplicates visible so they can be removed.
    # ------------------------------------------------------------------
    existing_by_key: dict[str, list[SystemSetting]] = {}

    for row in existing_rows:
        existing_by_key.setdefault(row.key, []).append(row)

    for key, value in flat.items():
        rows = existing_by_key.get(key)

        if rows:
            # Keep the first row as the canonical row.
            row = rows[0]

            row.value = value
            row.category = namespace

            if updated_by is not None:
                row.updated_by = updated_by

            # Remove any duplicate rows for this key.
            for duplicate in rows[1:]:
                await session.delete(duplicate)

        else:
            # Key does not exist yet.
            session.add(
                SystemSetting(
                    key=key,
                    value=value,
                    category=namespace,
                    updated_by=updated_by,
                )
            )

    # ------------------------------------------------------------------
    # 5. Delete stale keys
    #
    # Anything currently in DB but absent from the final flattened
    # namespace must be removed.
    # ------------------------------------------------------------------
    for key, rows in existing_by_key.items():
        if key not in desired_keys:
            for row in rows:
                await session.delete(row)

    # ------------------------------------------------------------------
    # 6. Bump generation and persist atomically
    # ------------------------------------------------------------------
    gen = await bump_generation(session)

    await session.commit()

    # ------------------------------------------------------------------
    # 7. Reload runtime provider from the committed DB state
    # ------------------------------------------------------------------
    await get_settings_provider().reload_from_db(session)

    log.info(
        "patched settings namespace=%s generation=%s",
        namespace,
        gen,
    )

    return await get_settings_tree(session)


async def get_proxy_usage(session: AsyncSession, proxy_ids: list[str] | None = None) -> dict[str, int]:
    """Return counts of entities whose proxy_id points at configured proxy IDs."""
    query = select(Entity.proxy_id).where(Entity.proxy_id.is_not(None))
    if proxy_ids is not None:
        ids = [str(value) for value in proxy_ids if value is not None]
        if not ids:
            return {}
        query = query.where(Entity.proxy_id.in_(ids))
    result = await session.execute(query)
    counts: dict[str, int] = {}
    for (proxy_id,) in result.all():
        key = str(proxy_id)
        counts[key] = counts.get(key, 0) + 1
    return counts


async def apply_proxy_changes(
    session: AsyncSession,
    proxies: list[dict[str, Any]],
    replacements: dict[str, str | None],
) -> dict[str, Any]:
    """Atomically reassign all references to removed proxies and save the new list.

    ``replacements`` maps each removed proxy ID to another retained proxy ID, or
    ``None`` to disable proxy use for all entities referencing that ID.
    """
    tree = await get_settings_tree(session)
    old_proxies = (tree.get("checkers") or {}).get("proxies") or []
    old_ids = {str(p.get("id")) for p in old_proxies if isinstance(p, dict) and p.get("id") is not None}

    # Normalize/validate before mutating entities.
    normalized = prepare_checkers_patch({"proxies": proxies}).get("proxies") or []
    new_ids = {str(p.get("id")) for p in normalized}
    removed_ids = old_ids - new_ids
    if set(replacements) != removed_ids:
        missing = sorted(removed_ids - set(replacements))
        extra = sorted(set(replacements) - removed_ids)
        raise ValueError(f"Replacement choices must cover exactly the deleted proxies (missing={missing}, extra={extra})")

    usage = await get_proxy_usage(session, sorted(removed_ids))
    for old_id in removed_ids:
        replacement_id = replacements[old_id]
        if replacement_id == "__auto__":
            if usage.get(old_id, 0):
                raise ValueError(
                    f"Proxy {old_id!r} is now referenced by {usage[old_id]} entities; "
                    "reload the proxy editor and choose a replacement or disable proxy use"
                )
            continue
        if replacement_id is not None:
            replacement_id = str(replacement_id)
            if replacement_id not in new_ids:
                raise ValueError(f"Replacement proxy {replacement_id!r} is not in the saved proxy list")
            if replacement_id == old_id:
                raise ValueError(f"Proxy {old_id!r} cannot replace itself")

    # Update all entities that carry the deleted ID, regardless of current mode,
    # so stale IDs cannot remain behind in off/default rows either.
    for old_id in removed_ids:
        replacement_id = replacements[old_id]
        if replacement_id == "__auto__":
            continue
        if replacement_id is None:
            await session.execute(
                update(Entity).where(Entity.proxy_id == old_id).values(proxy_mode="off", proxy_id=None)
            )
        else:
            await session.execute(
                update(Entity).where(Entity.proxy_id == old_id).values(proxy_mode="custom", proxy_id=str(replacement_id))
            )

    result_tree = await patch_settings_namespace(session, "checkers", {"proxies": normalized})
    return {"checkers": result_tree.get("checkers") or {}, "updated_entities": sum(usage.get(key, 0) for key in removed_ids)}
