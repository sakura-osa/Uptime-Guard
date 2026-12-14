# Tool to check abnormal latency data, including history and stats

## Detection method

For each field, calculate the median independently per entity (not the mean, which may already be skewed by the bug). A value is considered anomalous only when it exceeds both the median multiplied by the configured factor and an absolute minimum threshold. The absolute threshold prevents normal jitter on low-latency entities from being flagged. The multiplier, minimum threshold, and minimum sample count are configurable CLI arguments.

## Usage
bash
### Read-only: generate a report without changing data
python3 -m app.scripts.fix_latency_anomalies --dry-run

### Validate the thresholds on one entity first
python3 -m app.scripts.fix_latency_anomalies --dry-run --entity-id 42 --multiplier 10

### Apply the changes after reviewing the report
python3 -m app.scripts.fix_latency_anomalies --apply

Both modes generate a Markdown report (written to the current directory by default; use `--report-path` to choose another location). The report lists every record processed, the median baseline that triggered the match, and the configured retention window. The command is safe to run repeatedly: once the data is corrected, the value is no longer anomalous relative to that entity's median, so subsequent runs leave it unchanged.

## Validation

批量更新用的是 SQLAlchemy 标准的 bindparam(expanding=True)，没有依赖这个代码库里从未出现过的 asyncpg 原生数组绑定写法。桶边界用的是 app 自己的 bucket_floor() 函数在 Python 里算好再传参，不用 SQL 的 date_trunc——避免了 session 时区跟原始写入时的 UTC 纪元floor 对不上的风险。全部过了 py_compile + pyflakes，CLI 参数解析、互斥组、报告渲染都用构造数据跑过。



# Truncate Tables

# Preview row counts without changing data
python3 -m app.scripts.truncate_latency_tables

## Truncate all six tables
python3 -m app.scripts.truncate_latency_tables --yes

## Preserve outage, maintenance, and paused history
python3 -m app.scripts.truncate_latency_tables --yes --skip-entity-status-segment

## Preserve change-detection history
python3 -m app.scripts.truncate_latency_tables --yes --skip-stat-change-event

## Preserve both history tables and truncate only the four latency tables
python3 -m app.scripts.truncate_latency_tables --yes \
    --skip-entity-status-segment --skip-stat-change-event


# DB init / verify / seed snapshot

Normally, invoke `init`, `verify`, `seed-export`, and `seed-import` through `bundle/dbctl.sh` (end-user deployments) or `deploy/db_ctl.sh ...` (local source builds). See `docs/DB_MODES.md`.

python3 -m app.scripts.db_admin init [--seed FILE] [--seed-mode merge|replace|empty]
python3 -m app.scripts.db_admin verify          # Read-only readiness check; exits with code 1 if not ready
python3 -m app.scripts.db_admin seed-export FILE
python3 -m app.scripts.db_admin seed-import FILE [--mode merge|replace|empty]
