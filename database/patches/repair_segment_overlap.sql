-- Find (and optionally repair) "ghost" segments: zero-length segments that sit inside another segment's span.
--
-- Why they exist: before the ingest fix, an out-of-order check rotated the open segment backwards, creating a
-- segment that starts before the previous one ends. At creation it is zero-length (an EMPTY range), which the
-- exclusion constraint ix_segment_no_overlap does not see; the first time it is extended it overlaps and the
-- ingest fails. Any entity can carry one, not only the one that crashed first.
--
-- Usage (psql):
--   psql -v entity_id=39 -f repair_segment_overlap.sql            list ghosts of entity 39, change nothing
--   psql -v entity_id=0  -f repair_segment_overlap.sql            list ghosts of every entity, change nothing
--   psql -v entity_id=0 -v apply=1 -f repair_segment_overlap.sql  repair them, in one transaction
--
-- Repair: the ghost is moved to the END of the segment that covers it (start = end = that time), so it starts
-- where the older segment's observations end. The older segment is left untouched: no observed time is
-- discarded. (The earlier per-entity script shrank the older segment instead, losing its last observations.)
-- The transaction aborts, changing nothing, if anything overlapping or inverted is left afterwards.

\set ON_ERROR_STOP on
BEGIN;

CREATE TEMP TABLE ghost ON COMMIT DROP AS
SELECT g.id AS ghost_id,
       g.entity_id,
       g.status AS ghost_status,
       g.is_open AS ghost_open,
       g.start_time AS ghost_time,
       c.id AS covering_id,
       c.start_time AS covering_start,
       c.end_time AS covering_end
FROM uptime_monitor.entity_status_segment g
JOIN LATERAL (
    SELECT s.id, s.start_time, s.end_time
    FROM uptime_monitor.entity_status_segment s
    WHERE s.entity_id = g.entity_id
      AND s.id <> g.id
      AND s.start_time <= g.start_time
      AND g.start_time < s.end_time          -- strictly inside: a segment that merely starts where another ends is normal
    ORDER BY s.end_time DESC
    LIMIT 1
) c ON TRUE
WHERE g.end_time = g.start_time              -- empty range
  AND (:entity_id = 0 OR g.entity_id = :entity_id);

SELECT entity_id, ghost_id, ghost_status, ghost_open, ghost_time, covering_id, covering_end AS will_move_to
FROM ghost
ORDER BY entity_id, ghost_id;

\if :{?apply}
UPDATE uptime_monitor.entity_status_segment AS seg
SET start_time = ghost.covering_end,
    end_time = ghost.covering_end
FROM ghost
WHERE seg.id = ghost.ghost_id;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM uptime_monitor.entity_status_segment a
        JOIN uptime_monitor.entity_status_segment b
          ON a.entity_id = b.entity_id
         AND a.id < b.id
         AND tstzrange(a.start_time, a.end_time) && tstzrange(b.start_time, b.end_time)
    ) THEN
        RAISE EXCEPTION 'overlapping segments remain after the repair';
    END IF;
    IF EXISTS (SELECT 1 FROM uptime_monitor.entity_status_segment WHERE end_time < start_time) THEN
        RAISE EXCEPTION 'a segment ends before it starts after the repair';
    END IF;
END $$;
\else
\echo 'dry run: nothing changed (add -v apply=1 to repair)'
\endif

COMMIT;
