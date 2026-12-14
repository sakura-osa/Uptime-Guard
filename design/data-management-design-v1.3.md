# Uptime-Guard 数据管理模块设计方案

**版本 1.3.0 | 与当前代码实现对齐（基于 v1.2 / v1.2.1）| 2026-10-22**

> 设计目标：以长期可维护、安全可恢复的方式，把 schema 备份/恢复与现有 Seed Data 能力整合为统一的数据管理模块，同时保留现有 Make/CLI 运维入口。
>
> **v1.3 的定位**：在 v1.2 架构基线上，将已落地实现（T2–T8、Seed 增强、下载 ticket、Operations 过滤/分页、策略项、前端 pageSize 持久化）回写进设计，使文档与仓库代码一致。**Schema 与 Seed 的语义边界不变**。
>
> **相对 v1.2.1 的同步要点**：子 tab 顺序 Overview → Schema backups → Seed Data → Schedule & retention → Operations log；下载 ticket（Chrome+HTTP）；Seed Import 对话框与二次确认；Restore 双重确认；`ops_log_retain_days`；Operations 过滤与 Targets 风格 pager；pageSize 经 `constants` / `persistence` / `store`。
>
> **历史说明**：本文是 2026-10-22 的设计快照。§0.1 的 A1 记录的是当时的安全状态，现已被全局 `API_AUTH_TOKEN` 认证、显式 CORS 来源和 loopback 默认端口绑定取代；不要将其当作当前部署说明。

---

## 目录

- [0. 修订说明：v1.1.1 → v1.2](#0-修订说明v111--v12)
- [1. 目标与范围](#1-目标与范围)
- [2. 现状锚点（与代码一致）](#2-现状锚点与代码一致)
- [3. 目标架构](#3-目标架构)
- [4. 备份集格式、目录与状态推断](#4-备份集格式目录与状态推断)
- [5. 认证、权限与审计](#5-认证权限与审计)
- [6. 系统运维状态与 Maintenance](#6-系统运维状态与-maintenance)
- [7. 备份与恢复流程](#7-备份与恢复流程)
- [8. 任务模型、并发与故障恢复](#8-任务模型并发与故障恢复)
- [9. API 设计](#9-api-设计)
- [10. UI 信息架构与 Seed Data 整合](#10-ui-信息架构与-seed-data-整合)
- [11. Make/CLI 兼容与代码组织](#11-makecli-兼容与代码组织)
- [12. 定时与保留策略](#12-定时与保留策略)
- [13. 任务清单与优先级](#13-任务清单与优先级)
- [14. 测试与验收标准](#14-测试与验收标准)
- [15. 风险与决策记录](#15-风险与决策记录)
- [16. 待验证项](#16-待验证项)
- [17. 参考（代码锚点）](#17-参考代码锚点)

---

## 0. 修订说明：v1.1.1 → v1.2

### 0.1 本次核对新发现的事实

| ID | 发现 | 证据 | 对设计的影响 |
|----|------|------|--------------|
| **A1 (historical)** | **截至 2026-10-22，系统没有认证/授权**。当时 `CORS allow_origins=["*"]`、`API_PORT` 直接发布，敏感 API 可由任何可达客户端访问；这一发现已被后续全局 API token 和网络默认值加固取代 | 当时的 `main.py`、`nginx.conf`、`compose*.yml` | 仅记录历史设计背景，不代表当前状态；当前认证与部署要求以仓库安全文档和配置为准 |
| **A2** | **恢复会 `DROP SCHEMA uptime_monitor CASCADE`**，`alembic_version` 也在该 schema 内。v1.1.1 要求「任务记录在恢复触及目标库前写入，并能在恢复后读取」，但若放在同一 schema 会被一并删除 | `db-migrate.sh: apply_restore`、`alembic/env.py: version_table_schema` | **控制面状态不得存放在 `uptime_monitor`**。选用文件型状态目录 `<BACKUP_DIR>/.dm/`（§3、§8） |
| **A3** | **产品 Maintenance 只是时间窗配置**：`is_in_period*` 读 `cfg.get_maintenance()`（来自 `system_settings`），没有运行时即时开关。v1.1.1 的「任务驱动的即时开关」不存在；且 settings 在 `uptime_monitor` 内，会被恢复重置，不能靠写 settings 实现 | `core/scheduler.py`、`core/runtime_settings.py` | 需新增**运行时覆盖（override）**，注入点见 §6.3 |
| **A4** | **app 镜像是 `python:3.12-slim`**：无 `pg_dump`/`pg_restore`、无 docker、**未挂载备份目录**。`dbtool` 是由宿主机 `dbctl.sh` 临时拉起并挂载备份目录的一次性容器。「独立 Worker」不能直接复用 app 镜像 | `backend/Dockerfile`、`bundle/dbctl.sh: run_tool` | Worker 需新镜像/新服务；app 与 Worker 之间用共享状态目录通信（§3） |
| **A5** | **恢复后失败的退出码与回滚失败相同（均为 1）**，`dbctl` 对任何失败都打印「target database is unchanged」并重新启动 backend。验证失败时目标库**已被替换**，该提示是错的，且自动启动 backend 违背 D6 | **已复现**：篡改 manifest 行数后恢复，rc=1、目标库已被替换 | P0 修复：区分退出码，提交后失败时保持 backend 停止（§7.4） |
| **A6** | **dump 无 staging**：直接写最终文件名，manifest 最后生成。dump 中途失败/被杀会留下一个看似可用的 `<stem>.dump` 却没有 manifest | **已复现**：模拟 pg_dump 中途失败，残留 13 字节 `*.dump` | P0 修复：原子发布（§4.3） |
| **A7** | 恢复时把**整个 schema 的明文 SQL** 渲染到 `$BACKUP_DIR/.restore-$$.sql`，进程被杀则残留；新建文件权限为 `644` | 代码确认；**已复现**文件权限 `-rw-r--r--` | P0 修复：`umask 077`、trap 清理、启动清扫（§12 安全） |
| **A8** | `dbctl` 的 `run_tool` 不透传 `QUIESCED`，日常备份**永远** `quiesced=0`（行数不入 manifest）。这是 v1.1.1 风险 R3 的根因，且 CLI 没有静默备份入口 | `bundle/dbctl.sh: run_tool` 的变量白名单 | P0：增加 `--quiesce`（备份期间停 backend） |
| **A9** | **Seed 不含通知渠道/模板、实体、分组**：`export_snapshot` 只导出 `system_settings` + `time_windows`。含凭据的 Apprise 渠道只存在于 schema 备份里 | `services/seed_snapshot.py` | 「配置备份」≠ Seed。UI 文案须说明；同时说明 `.env`（`PG_*`、token、通知变量）不在任何备份内（§1） |
| **A10** | **恢复「更新版本」的备份到旧版 app 会崩溃循环**：容器入口每次启动执行 `alembic upgrade head`，库中版本号未知则抛错，`restart: unless-stopped` 反复重启 | `docker-entrypoint.sh`、`db/migrate.py`、`alembic/env.py` | 恢复预检必须比对 manifest 的 `alembic` 与当前代码已知版本（§7.2） |
| **A11** | 恢复期间 app 不能保持原样运行：`DROP SCHEMA` 需要 `ACCESS EXCLUSIVE` 锁，排队中的锁请求会阻塞后续所有读；连接池/asyncpg 缓存、`ConfigCache`、`ScheduleQueue` 在恢复后也已过期 | `db/database.py`、`services/watcher.py` | 恢复前必须排空并终止 app 会话，恢复后必须**重启 app 进程**（§6.4、§7） |
| **A12** | 全仓库**只有一条真实探测路径**：`Watcher → BaseChecker.run → short_circuit_if_needed → check`；手动检查端点也经过 `is_in_period`。v1.1.1 的 D10 前提成立 | `services/watcher.py`、`checks/base.py`、`api/v1/checkers.py` | Maintenance 覆盖只需注入少数几处（§6.3） |
| **A13** | 仓库有**三个** compose 文件（`compose.dev.yml`、`compose.yml`、`bundle/compose.yml`），均需同步改动 | 文件清单 | 每个涉及 compose 的任务都要覆盖三处并回归 |
| **A14** | v1.1.1 的 API 示意前缀 `/api/admin/...` 在仓库中不存在；实际前缀统一为 `/api/v1/...` | `api/v1/router.py` | 改为 `/api/v1/data-mgmt`（§9） |
| **A16** | **启动流程本身会写库**：`lifespan` 先 `materialize_defaults_if_empty` + `reload_from_db`，容器入口在 uvicorn 之前执行 `alembic upgrade head`。恢复期间重启的 app 若照常启动，会在半恢复的库上写 settings、跑迁移 | `main.py: lifespan`、`docker-entrypoint.sh`、`db/migrate.py` | boot gate 必须同时覆盖：跳过 settings 引导、不启动后台任务、**跳过迁移**（T3 已实现） |
| **A15** | 前端已有完整 i18n（`web/src/locales/{en,zh-CN,zh-TW}.json`、`make lint-i18n` 会拦截硬编码文案）；管理页是 `admin.html` 的 tab 结构 | `web/` | UI 文案一律走 i18n 键，入口为 `admin.html` 新 tab（§10） |

### 0.2 已核实、与 v1.1.1 一致的结论

单事务 `DROP SCHEMA + pg_restore`（失败则目标原状）、SHA-256 与 `pg_restore --list` 自检、`target_guard` 的 major 版本比较、Docker socket 不在 FastAPI 容器内、Seed 与 dump 格式分离、`short_circuit_if_needed` 在维护期不调用 `check()`。

### 0.3 被取代的 v1.1.1 设计点

| v1.1.1 | v1.2 |
|--------|------|
| 任务/维护状态/审计存数据库表 | 文件型 `.dm/` 状态目录（理由见 §3.2） |
| 「触发现有 Maintenance」 | 新增运行时 override，复用既有短路逻辑（§6.3） |
| Worker 经 host adapter 调 compose 停启 app | **不使用 docker**；写门禁 + 排空 + app 自退出重启（§6.4）；host adapter 仅作回退 |
| 依赖管理员角色 | 独立 admin token，默认关闭（§5） |
| 阶段 3 以前无任何控制面 | 只读控制面前移，不依赖 Worker（§13 T2） |

---

## 1. 目标与范围

### 1.1 两类数据，两种工具（不得混淆）

| | **Schema 备份** | **Seed Data** |
|---|---|---|
| 内容 | `uptime_monitor` schema 全部结构与数据（实体、分组、历史、统计、通知渠道/模板、settings、时间窗） | `system_settings` + `time_windows` 的 JSON 快照（与既有 `export_snapshot` 相同） |
| 用途 | 灾难恢复、迁移、升级前保护 | 初始化新环境、批量改配置；**可选**与某次 schema 备份组成「同一时间点」的配套快照 |
| 含凭据 | **是**（Apprise 渠道 URL 等） | 否（导出默认 redact） |
| 格式 | pg custom archive + 文本 manifest（扁平：`<id>.dump` / `<id>.dump.manifest` / 可选 `<id>.dump.cron.sql`） | JSON 文件；服务器侧为 `<id>.seed.json` |
| 存放 | 仅 `DATA_MGMT_BACKUP_DIR`（Worker 写入） | 默认同目录：独立 `seed-*.seed.json`，或与备份同 stem 的配套文件 |
| 恢复语义 | 整个 schema 单事务替换（T6） | 逐键 merge / replace / empty；**不**走 schema restore 状态机 |
| 保留策略 | 参与 T7 保留与清理 | **不**参与保留规则；删 schema 备份时**一并删除**同 id 的配套 seed；独立 seed 仅在 Seed 页删除 |

**配套关系（实现）**：创建 schema 备份时可勾选「同时导出 seed」（`include_seed`，默认开）。成功后 catalog 标记 `has_seed`，列表显示 Seed 徽章；配套文件与 dump 同生命周期（删除 backup = 删除 dump + manifest + cron + seed + 临时残留）。独立「导出到服务器」走 Worker 任务 `seed_export`（与 dump 相同写权限模型，避免 API 进程无法写备份卷）。

**不在任何备份内**：`.env`（`PG_*`、`GITHUB_TOKEN`、通知用环境变量）、其他 schema、全局角色、实例配置、WAL。换机恢复时必须另行备份 `.env`——概览页要显示这条提示。

### 1.2 范围内

schema 备份/恢复/备份集管理、手动与定时备份、保留清理、恢复前保护性备份、恢复期系统协调、审计、**Seed 服务器侧管理与可选配套导出**、保留 `make db-backup / db-restore / db-seed-*`（CLI 语义不变）。

### 1.3 范围外

不替代 PostgreSQL 的 WAL/PITR；不做主机快照、跨集群复制、对象存储、任意 SQL 执行器、表级恢复；不支持上传外部归档直接恢复；**不重写 `db-migrate.sh` 的单事务 restore**。

### 1.4 设计原则

1. FastAPI 不执行 `pg_dump`/`pg_restore`，不承担可能杀死自身的长任务。
2. 不把 Docker socket 挂入任何长期运行的容器。
3. UI/API 不接收路径、命令、连接串，只接收 `backup_id` 与枚举参数。
4. 数据库操作逻辑只有一份：`db-migrate.sh`。CLI、Worker 都调用它。
5. 控制面状态必须**活过恢复**。
6. 所有破坏性操作可审计、可解释、失败时默认停在安全状态。
7. 文案一律使用「schema 备份」，禁止「全库备份」。

---

## 2. 现状锚点（与代码一致）

### 2.1 部署形态

```
compose 服务          镜像/来源                      挂载                       备注
app                   python:3.12-slim（backend）    ./logs                     restart: unless-stopped；入口先 alembic upgrade head
web                   nginx（静态）                  —                          浏览器直连 API，nginx 不反代
db (profile db-container)  DB_IMAGE（默认官方 postgres；pg_cron 可选）    DB_DATA_DIR                可选
dbtool (profile tools)     DB_IMAGE                  由 dbctl 临时挂 /backups   一次性：entrypoint = db-migrate.sh
```

备份目录：dev 为 `database/backups`（`deploy/db_ctl.sh` 设置），bundle 为 `DB_BACKUP_DIR` 或 `./backups`。**app 容器当前看不到它。**

### 2.2 执行链路

```
make db-backup / db-restore ENV=dev|prod
  → deploy/db_ctl.sh   (选 compose、render .env、DB_BACKUP_DIR)
  → bundle/dbctl.sh    (读 .env；export_side；stop/start app；docker compose run dbtool)
  → dbtool 容器 → backend/tools/db-migrate.sh   dump | restore | copy
```

`db-migrate.sh` 行为（已逐行核对）：

- **dump**：`pg_dump -Fc -n uptime_monitor --no-owner --no-privileges -f <stem>.dump` → `pg_restore --list` 自检 → 可选 `.cron.sql` → 写 `.manifest`。
- **restore**：校验 manifest sha256 → `target_guard`（major 比较；目标已有 schema 且无 `FORCE=1` 则拒绝）→ cron 能力检查 → `FORCE` 时先 `safety_dump_target`（`*-target-before-replace.dump`，quiesced=1）→ 渲染 `DROP SCHEMA … CASCADE` + `pg_restore` 到临时 SQL → `psql --single-transaction` → 重建 cron → `verify_against_manifest`。
- **copy**（standalone ↔ container 迁移）：dump(quiesced=1) + restore + verify。

### 2.3 安全相关现状

| 项 | 现状 |
|----|------|
| 认证/授权 | **无**（A1） |
| 备份文件权限 | 默认 umask，`644`（A7） |
| 并发保护 | 无（两次 `db-restore` 可并行） |
| 任务/审计持久化 | 无 |
| Seed API | 无鉴权，`replace` 可清空配置 |

### 2.4 风险清单（更新）

| ID | 风险 | 严重度 | v1.2 处置 |
|----|------|--------|-----------|
| R1 | 无系统运维状态（停写） | 高 | §6 写门禁 + boot gate |
| R2 | 备份为 schema-only | 中 | 文案与概览提示（§1.1） |
| R3 | 日常备份无行数 | 中 | T1 `--quiesce`（A8） |
| R4 | 路径传参 | 中 | API 仅接受 `backup_id`（§4.5） |
| R5 | 无并发互斥 | 高 | T1 flock；T4 任务锁 |
| R6 | 无任务持久化 | 高 | `.dm/` 文件型任务（§8） |
| R7 | 恢复后失败仍自动启动 backend | **高**（升级，A5 已复现） | T1 退出码分级 |
| R8 | `DB_IMAGE` 版本漂移 | 中 | 版本矩阵 + `pg_dump_version` 入 manifest |
| R9 | 备份含敏感数据；明文临时 SQL | 高（升级，A7） | T1 umask/清理；T2 下载鉴权审计 |
| R10 | Seed 与 dump 易混淆 | 低 | §1.1 对照表 + UI 文案 |
| **R11** | 无认证（A1） | **高** | §5 |
| **R12** | 恢复新版本备份到旧 app 崩溃循环（A10） | 高 | §7.2 预检 |
| **R13** | 恢复时锁排队阻塞全部读（A11） | 中 | §7.3 排空 + `lock_timeout` |
| **R14** | 备份只在宿主机本地盘 | 中 | 概览提示；离机复制不在本期范围 |

---

## 3. 目标架构

### 3.1 总览

```
 Browser ──HTTP──▶ app (FastAPI)  ──── 读 ────▶ <BACKUP_DIR>/            (ro)
                    │  data_mgmt API            .dm/ (state, queue, tasks, audit)  (rw，仅此子目录)
                    │  写门禁 / boot gate
                    │                              ▲ 共享目录（同一宿主机）
                    ▼                              │
                  DB ◀──── pg_dump / pg_restore ── dm-worker (pg 客户端 + python)
                                                   │  领取 .dm/queue 任务，状态机，flock 互斥
                                                   └─ 调用 db-migrate.sh（同一份脚本）

 宿主机 CLI：make db-* → db_ctl.sh → dbctl.sh → dbtool → db-migrate.sh   （继续可用，薄封装）
```

### 3.2 为什么控制面状态用文件而不是数据库

1. 恢复会删除 `uptime_monitor`（A2）；单独建第二个 schema 要另起一套迁移机制，且 `alembic upgrade head` 在旧版本备份恢复后会与之失步。
2. DB 模式切换（standalone ↔ container）通过 `copy` 只搬 `uptime_monitor`，第二个 schema 的任务/审计会丢。
3. 恢复期 DB 可能不可用，而状态必须可读、可写。
4. CLI（宿主机）、dbtool、Worker、app 都能经同一个目录共享状态，无需网络 RPC。

代价与约束：**单宿主机假设**（与现有 compose 部署一致）；写入必须原子（临时文件 + `rename`）；状态转移必须持锁（`flock`）。任务量级（每日个位数）下无需索引。

### 3.3 目录布局

```
<BACKUP_DIR>/
  <stem>.dump / .dump.manifest / .dump.cron.sql   # schema 备份（扁平，T1）
  <stem>.seed.json                                # 可选：与该 stem 配套的 seed（同次备份或同 id）
  seed-<utc>[-n].seed.json                        # 独立 seed 导出（无对应 .dump）
  .partial/                                       # staging（T1）
  .dm/
    state.json                                    # 系统运维状态（§6）
    audit.jsonl / audit.lock                      # 审计，追加写（T2）
    tasks/<task_id>.json                          # 任务记录（含 backup / delete / seed_export / restore / cleanup）
    locks/db.lock                                 # 数据库级互斥（flock）
    policy.json                                   # 备份策略（T7）
    worker.json                                   # Worker 心跳
```

app 挂载：`BACKUP_DIR` 只读 + `BACKUP_DIR/.dm` 读写（最小权限；删除/覆盖备份文件只能由 Worker 完成）。

### 3.4 Worker 落地方案对比

| 方案 | 做法 | 优点 | 缺点 | 结论 |
|------|------|------|------|------|
| W1 | 宿主机守护进程调用 `dbctl.sh` | 无新镜像 | 需宿主机安装；bundle 用户体验差 | 否 |
| **W2** | 新 compose 服务 `dm-worker`（app 同代码镜像 + `postgresql-client-<major>`，或 `DB_IMAGE` 系 + python） | 无 docker.sock；bundle 友好；跟随 compose 生命周期 | 多一个镜像/服务；需管理客户端版本（R8） | **目标** |
| W3 | UI 只生成待办，宿主机人工执行 | 最保守 | 无法 UI 闭环 | 过渡回退 |

**T4 落地决定（D19）**：Worker 与 app **同一个镜像**，由 compose 以另一个入口启动（`python -m app.data_mgmt.worker`），镜像内增加 PGDG 的 `postgresql-client-<PG_CLIENT_MAJOR>`（默认 18，构建参数可覆盖）。不新增镜像，发布脚本与 bundle 镜像引用不变；代价是 API 容器也带有 pg 客户端工具（它本来就持有数据库凭据，攻击面增量很小）。`db-migrate.sh` 以只读挂载进入 worker 容器（三个 compose 各自的相对路径）。Worker 串行执行任务（D20），用 `flock` 保证同目录单实例。

W2 的客户端版本必须 ≥ 服务端 major（沿用 `target_guard` 的判定）；镜像 tag 固定，不用 `latest`。

---

## 4. 备份集格式、目录与状态推断

### 4.1 阶段性格式

**现阶段保持扁平文件**（兼容现有全部历史备份与 CLI）：

```
<stem>.dump              # pg custom archive
<stem>.dump.manifest     # 文本 key=value
<stem>.dump.cron.sql     # 可选
```

目录化布局（每个备份集一个目录 + `manifest.json`）降为**可选的后续优化（T8）**。理由：扁平格式 + 原子发布 + 严格的 catalog 读取层，已满足 UI/API 全部需求；提前切换布局会同时改动 CLI、dbctl、Worker，收益小于风险。

### 4.2 Manifest（v1，加法扩展，向后兼容）

现有键保持不变（`format=1`、`created`、`source_db`、`server_version_num`、`quiesced`、`sha256`、`cron_jobs`、`alembic`、`objects`、`table.*`、`seq.*`、`cronjob=`）。**修订**：任务指纹改为 `cronjob2=`（不含任务所有者角色）；还原时 pg_cron 任务一律以目标库的执行用户重建，不再沿用备份来源库的角色；旧 manifest（`cronjob=`）按任务数量校验。`verify_against_manifest` 只读取 `alembic|objects|table.|seq.|cronjob` 前缀，因此新增键对旧脚本无影响。

**T1 新增键**（均可缺省，catalog 对缺失键容错）：

| 键 | 说明 |
|----|------|
| `schema` | 固定 `uptime_monitor` |
| `size_bytes` | 主归档字节数 |
| `pg_dump_version` | 客户端版本 |
| `trigger` | `cli` \| `manual` \| `scheduled` \| `pre-restore` \| `pre-migrate` |
| `app_version` / `app_commit` | 备份时 app 镜像的版本/提交（best-effort，取不到则缺省） |
| `note` | 备注（限长、过滤控制字符） |

### 4.3 原子发布（T1）

1. `pg_dump` 写入 `<BACKUP_DIR>/.partial/<stem>.dump`。
2. `pg_restore --list` 自检、生成 `.cron.sql`、生成 manifest（均在 `.partial/`）。
3. 依次 `mv`：`.cron.sql` → `.dump` → `.manifest`（**manifest 最后**）。同一文件系统，`rename` 原子。
4. 失败/中断：`trap` 清理 `.partial/<stem>.*`；`.partial/` 内遗留文件在下次运行时按「超过 N 小时且无持锁进程」清扫。

由此得到可判定的不变式：**存在 `.manifest` ⇒ 对应 `.dump` 已完整发布**。

### 4.4 Catalog 状态推断（T2）

| 目录内容 | 状态 | 可下载/恢复 |
|----------|------|-------------|
| `.dump` + `.manifest`，且 sha256 一致 | `completed` | 是 |
| `.dump` + `.manifest`，sha256 不一致 | `corrupt` | 否 |
| 有 `.dump` 无 `.manifest`（T1 之前的残留或旧版本中断） | `incomplete` | 否（仅在列表中提示，允许删除） |
| `.partial/` 内文件 | 不列出 | — |
| 其他文件名 | 忽略 | — |

`*-target-before-replace.dump` 识别为 `trigger=pre-restore`（旧备份无 `trigger` 键时按文件名推断）。校验结果缓存于内存，以 `(mtime, size)` 失效，避免每次列表都重算 GB 级文件的 SHA-256。

### 4.5 `backup_id` 与路径安全（T2）

- `backup_id` = 文件 stem（去掉 `.dump`）。仅允许 `^[A-Za-z0-9._-]{1,128}$`，且不得以 `.` 开头。
- 服务端始终 `BACKUP_ROOT / f"{id}.dump"`，之后 `resolve(strict=True)`，要求结果仍在 `BACKUP_ROOT` 下、为普通文件且**不是符号链接**；否则一律按「不存在」处理（不泄露差异）。
- API 永不接受路径；CLI 保留 `FILE` 参数。

### 4.6 校验策略

备份完成：sha256 + `pg_restore --list`。恢复前：再次校验 sha256 与归档可读。恢复后：与 manifest 比对 alembic、对象数；quiesced 备份额外比对行数与序列。仅 checksum 不能证明业务可用，周期性恢复演练应在隔离库完成。

---

## 5. 认证、权限与审计

### 5.1 现实约束

系统没有用户体系（A1）。本模块不引入用户系统，只提供**独立的管理令牌**作为最小可行门禁。

### 5.2 管理令牌

- 环境变量 `DATA_MGMT_ADMIN_TOKEN`（建议 ≥ 32 字符随机串；**短于 16 字符视为未配置，模块保持关闭**并记录错误日志）。
- **未设置或为空 ⇒ 整个 `/api/v1/data-mgmt/*` 返回 `404`**（模块默认关闭，升级后不会意外暴露）。
- 请求头 `Authorization: Bearer <token>`，使用 `hmac.compare_digest` 比较；失败返回 `401`，并带固定延迟与按来源 IP 的失败限速。
- 令牌不写入日志、审计、任务参数。
- 前端：首次进入「数据管理」时弹出输入框，仅存 `sessionStorage`，关闭标签页即失效。令牌通过 Header 传递，不使用 Cookie，故无 CSRF 面；下载通过 `fetch` + Blob 完成，不把令牌放进 URL。

### 5.3 权限点

在单令牌模型下，权限点用**配置开关**表达，并为未来真实 RBAC 预留命名：

| 权限点 | 控制方式 | 默认 |
|--------|----------|------|
| `backup.view` / `backup.download` | 持令牌 | 开 |
| `backup.create` | 持令牌 | 开 |
| `backup.delete` | 持令牌 + 二次确认 | 开 |
| `backup.restore` | 持令牌 + `DATA_MGMT_ALLOW_RESTORE=1` + 确认短语 | **关**（T6 通过演练前不开放） |
| `policy.edit` | 持令牌 | 开 |

### 5.4 对现有无鉴权端点的处置

本模块上线**不改变** Seed 与检查端点的现有行为（兼容原则）。但文档与概览页须提示 A1 的暴露面；提供**可选**开关 `API_REQUIRE_ADMIN_FOR_DESTRUCTIVE=1`（T8），让 `seed/import` 与 `checkers/*` 也走同一令牌。默认关闭，由运维决定。

### 5.5 审计

追加写 `.dm/audit.jsonl`（每行一个 JSON；`flock` 保护；单文件超过阈值轮转）。

```json
{"ts":"2026-10-17T03:12:09Z","actor":"admin-token","src_ip":"192.0.2.1",
 "action":"backup.download","object":"20261017T020000Z-stats_db","task_id":null,"result":"ok"}
```

覆盖：创建、下载、验证、恢复请求/开始/完成/失败、删除、策略变更、维护状态切换、清理结果。`actor` 在单令牌模型下恒为 `admin-token`；`src_ip` 取 `X-Forwarded-For` 仅当显式配置信任代理时，否则取连接地址。**审计只记录元数据，不记录备份内容、令牌、连接串。**

---

## 6. 系统运维状态与 Maintenance

### 6.1 两个独立的开关（职责不混用）

| 开关 | 作用 | 存储 | 谁设置 |
|------|------|------|--------|
| `forced_maintenance` | 使**全部 checker 停止 probe**、抑制告警；即产品 Maintenance 的运行时来源 | `.dm/state.json` | 数据管理任务；运维手动按钮 |
| `write_lock` | 拒绝写 API；暂停后台写任务；boot 时不启动后台任务 | `.dm/state.json` | 仅恢复/迁移类破坏性任务 |

备份任务：只需要 `forced_maintenance`（可选，用于「静默备份」减少写入），**不**设 `write_lock`。恢复任务：两者同时。

```json
{
  "version": 1,
  "forced_maintenance": {"reason":"restore","task_id":"…","since":"…","set_by":"worker"},
  "write_lock": null,
  "restore": {"task_id":"…","phase":"restore_started","backup_id":"…"}
}
```

### 6.2 状态来源与读取

- 单一权威：`.dm/state.json`（原子写 + `flock`）。
- app 与 Worker 都读该文件；app 侧以 `mtime` 缓存，轮询间隔 ≤ 1 秒；读失败（文件缺失/损坏）按**无状态**处理并记录告警——但 `restore.phase` 为 `restore_started` 之后的损坏文件必须判为 `recovery_required`（宁可停，不可放）。
- **自动清除规则**：`forced_maintenance`/`write_lock` 只能由「明确成功的任务」或「操作者显式释放」清除；Worker 崩溃、app 重启都不得清除。

### 6.3 Maintenance override 的注入点（T3）

不改动 `is_in_period_at` / `is_in_period_for_check_at`（它们承载 `scheduled_at` 的历史边界语义，被统计段与报表依赖，必须保持纯函数）。只在「执行时刻」的判定处叠加 override：

| 位置 | 改动 |
|------|------|
| `core/scheduler.py: is_in_period(status)` | `status == MAINTENANCE` 时 `or override.is_forced()` |
| `services/watcher.py: _resolve_schedule_state` 的 `_scheduled_at` 分支 | `maintenance = state.maintenance or override.is_forced()` |
| `api/v1/checkers.py`、`notify_gate`、`config.py` 概览、`main.py` 启动日志 | 已调用 `is_in_period`，自动生效 |

新模块 `core/maintenance_override.py`：`is_forced() -> bool`、`describe() -> dict | None`。`short_circuit_if_needed` **不改**，仍是唯一的「不探测」实现（符合 D10）。

**T3 实现要点**：`core/ops_state.py`（纯标准库，Worker 同代码镜像可直接导入）读写 `state.json`：读取缓存 ≤1 秒、按 `(mtime, size)` 失效；写入为 `flock` + 临时文件 + `fsync` + `rename`；**不可读的文件永不被当作「无状态」**（保留上次已知状态；若启动时就不可读则视为被阻断，需运维修复或删除）；`mutate` 拒绝覆盖不可读的文件。写门禁豁免 `/healthz` 与 `/api/v1/data-mgmt`，且注册在 CORS 之内，503 仍带 CORS 头。

**已知取舍**：override 生效期间，已入队但 `scheduled_at` 早于生效时刻的项目，在执行时刻仍会按 override 被短路——这是期望行为（执行时刻不得探测）。维护期内写入的 MAINTENANCE 历史在备份窗口可正常入库；在恢复窗口因 `write_lock` 被拒，会在报表中形成空白段而非维护段，文档须说明。

### 6.4 写门禁与 boot gate（T3）

**写门禁**（中间件）：`write_lock` 生效时，所有非 `GET/HEAD/OPTIONS` 请求返回 `503 {"code":"system_maintenance","task_id":…}`；豁免 `/health` 与 `/api/v1/data-mgmt/*`（后者自带门禁，且需要在恢复期查询进度）。后台循环（`watcher_loop`、`stat_cleanup_task`、`history_cleanup_task`）每轮先检查 `write_lock`，生效则跳过本轮。

**boot gate**：`lifespan` 启动时若 `restore.phase` 属于 `restore_started | post_restore_validation | recovery_required` 或 `write_lock` 非空，则**不启动**上述后台任务，仅提供 `/health` 与 data-mgmt 只读接口（「维护壳」模式）。

**恢复后重启 app（无 docker）**：Worker 在 `state.json` 写入 `restart_requested`；app 轮询到后优雅退出进程，由 compose 的 `restart: unless-stopped` 拉起；拉起时若 `write_lock` 仍在，进入维护壳。验证通过后 Worker 释放 `write_lock` 并再次 `restart_requested`，app 正常启动。boot gate 同时跳过容器入口的 `alembic upgrade head`（A16）。该机制的 dev（`uvicorn --reload`）行为见 §16 待验证项；回退方案是 UI 提示「请在宿主机执行 `docker compose restart app`」。

---

## 7. 备份与恢复流程

### 7.1 备份

CLI 与 Worker 同一路径：`db-migrate.sh dump`（T1 后为原子发布）。参数：`QUIESCED`（静默备份，需调用方保证无写者）、`OUT_NAME`、`BACKUP_TRIGGER`、`BACKUP_NOTE`、`APP_VERSION_HINT`。

- 普通备份：不静默，行数不入 manifest。
- 静默备份：CLI 为 `--quiesce`（停 backend → dump(quiesced=1) → 启 backend，失败也会重启）；Worker 为设置 `forced_maintenance` + 短暂 `write_lock`（T4）。

### 7.2 恢复前检查（预检，全部通过才允许进入破坏性阶段）

1. 备份集 `completed`，sha256 匹配，`pg_restore --list` 可读。
2. `manifest.alembic` ∈ 当前代码已知迁移版本集合（**A10**：否则拒绝并提示「备份来自更高版本」）。
3. 客户端 major 兼容（`target_guard`）。
4. 目标磁盘空间 ≥ 归档大小 × 系数（备份目录同卷还需容纳临时 SQL 与保护性备份）。
5. 无其他数据库级任务（`locks/db.lock`）。
6. `cron_jobs>0` 时目标具备 pg_cron 条件（现有检查）。
7. 恢复开关 `DATA_MGMT_ALLOW_RESTORE=1` 且确认短语匹配（UI）。

### 7.3 恢复状态机（Worker 执行）

```
queued → preflight → maintenance_enabled → drain
       → pre_restore_backup → restore_started → post_restore_validation
       → (maintenance_release | maintenance_retained)
```

| 阶段 | 动作 | 失败处置 |
|------|------|----------|
| preflight | §7.2 | 直接 `failed`，目标库未被触及 |
| maintenance_enabled | 写 `forced_maintenance` + `write_lock`；请求 app 重启进入维护壳 | `failed`，释放两项 |
| drain | 终止 app 会话（按 `application_name`，见 §11）；确认无残留写事务 | 超时 → `failed`，释放 |
| pre_restore_backup | `dump`（`trigger=pre-restore`，quiesced=1）。**默认失败即中止** | `failed`，释放 |
| restore_started | `db-migrate.sh restore`（FORCE=1，`RESTORE_LOCK_TIMEOUT=30s`，保持单事务语义） | 退出码 1 → 目标原状，`failed`，释放；退出码 3 → 见下 |
| post_restore_validation | 退出码 0 后：连通、alembic、对象计数；重启 app 并探测 `/health` | 失败 → `maintenance_retained` |
| 结束 | 成功：释放两项并写审计；失败：保持 `write_lock` + `forced_maintenance`，状态 `recovery_required` | 不自动重试；人工处置 |

**回滚**：从该任务的 `pre-restore` 备份恢复是**独立的、需人工确认的新任务**，不自动触发（避免在不明状态下叠加破坏性操作）。

### 7.4 退出码约定（T1，CLI 与 Worker 共用）

| 码 | 含义 | 目标库状态 | 调用方行为 |
|----|------|-----------|------------|
| 0 | 成功且已验证 | 已替换 | 启动 backend |
| 1 | 失败，发生在提交前（含事务回滚、预检失败） | **原状** | 可安全重启 backend |
| 3 | 失败，发生在提交**之后**（cron 重建失败、验证不一致） | **已被替换，可能不一致** | **不得自动启动 backend**；打印保护性备份路径与处置步骤 |

`dbctl restore` 在码 3 以及任何非 0/1 的异常退出码（如容器被杀，结果未知）时保持 backend 停止，并提示两条路径：修复后重新运行 verify，或用保护性备份恢复。`copy` 的码 3 不影响源库，现有「重启源模式 backend」行为保持。

### 7.5 安全警告

PostgreSQL 文档指出恢复归档可能执行源端高权限用户定义的代码。只允许恢复本系统生成、校验通过的备份；上传外部归档不支持直接恢复。

---

## 8. 任务模型、并发与故障恢复

### 8.1 任务记录（`.dm/tasks/<task_id>.json`）

`task_id`（UUID）、`type`（`backup|restore|verify|delete|cleanup`）、`status`、`stage`、`progress`（可空）、`created_at/started_at/finished_at`、`requested_by`、`parameters`（脱敏、限长）、`backup_id`、`error_code`、`error_summary`、`log_tail`（限长、脱敏）、`worker_id`、`heartbeat_at`、`idempotency_key`。

通用状态：`queued → preflight → running → validating → completed`；任意阶段 `failed`；`cancel_requested/cancelled` 仅在安全取消点（备份的 dump 开始前、恢复的 `restore_started` 之前）。恢复额外阶段见 §7.3。

### 8.2 互斥

- 数据库级任务（restore、cleanup、会话终止）：`flock(.dm/locks/db.lock)` 独占。
- 备份：与 restore/cleanup 互斥（同一把锁的共享/独占模式：备份取共享锁，可并行；破坏性任务取独占锁）。
- 同一 `backup_id` 的 delete/restore/download 互斥：每 id 一把 `locks/<id>.lock`（下载取共享锁，删除取独占锁）。
- `flock` 在持有它的进程退出（含被杀）时由内核释放，无需 TTL 清理；CLI 路径（T1）使用同一把锁文件，保证 CLI 与 Worker 互斥。

### 8.3 幂等

`POST` 创建任务要求 `Idempotency-Key`（UUID，前端点击时生成）；同 key 返回既有任务。删除/策略更新使用资源 ID + 版本号（`If-Match`）。

### 8.4 Worker 崩溃

- 心跳：每 5 秒更新 `heartbeat_at`；阈值 30 秒判定失联。
- 备份任务失联：确认无持锁进程后，清扫 `.partial/` 并标记 `failed(worker_lost)`。
- 恢复任务在 `restore_started` 之后失联：**必须**置 `recovery_required` 并保持 `write_lock`，禁止自动启动第二个恢复任务。
- Worker 启动时先做「孤儿任务认领」：把心跳过期且持锁已释放的任务按上述规则收敛。

### 8.5 日志

结构化阶段日志 + 脱敏 stderr 摘要（正则剔除 `PGPASSWORD`、连接串、`password=`），单任务日志上限（默认 64 KiB，保留尾部）。

---

## 9. API 设计

前缀 `/api/v1/data-mgmt`，全部需要 `Authorization: Bearer`（§5）。错误体统一 `{"code":"…","message":"…","task_id":null}`。

| 方法 | 路径 | 说明 | 阶段 |
|------|------|------|------|
| GET | `/overview` | 最近成功备份、最近失败任务、备份总数/占用、系统运维状态、风险提示 | T2 |
| GET | `/backups` | 列表（分页、按时间/状态/来源筛选） | T2 |
| GET | `/backups/{backup_id}` | 详情（manifest 字段，不含 `table.*` 明细） | T2 |
| POST | `/backups/{backup_id}/verify` | 校验 sha256（只读，同步小文件/异步大文件） | T2 |
| POST | `/backups/{backup_id}/download-ticket` | 短时 HMAC ticket（原生下载，避免 Chrome+HTTP 拦截 blob:） | ✅ |
| GET | `/backups/{backup_id}/download` | 流式下载；Bearer 或 `?ticket=`；支持 Range；写审计 | T2 |
| GET | `/state` | 系统运维状态 | T3 |
| POST | `/state/maintenance` | 手动开/关 `forced_maintenance` | T3 |
| POST | `/backups` | 创建备份任务 → `202` + 任务；`Idempotency-Key`；体：`{note?, quiesce?, include_seed?}`（`include_seed` 默认由 UI 勾选，Worker 在 dump 成功后写配套 `.seed.json`） | ✅ T4+ |
| GET | `/tasks`、`/tasks/{task_id}` | 任务列表（status、type、backup_id、q、分页）/详情；type 含 backup/delete/seed_export/restore/cleanup | ✅ T4+ |
| POST | `/tasks/{task_id}/cancel` | 取消排队中的任务（已开始的任务无安全停止点，返回 409） | ✅ T4 |
| DELETE | `/backups/{backup_id}?confirm={backup_id}` | 删除（二次确认 + `Idempotency-Key`）→ `202` + 任务；文件只由 Worker 删除 | ✅ T4 |
| POST | `/backups/{backup_id}/download-ticket` | 短时 HMAC ticket（约 60s），供浏览器原生下载 | ✅ |
| GET | `/backups/{backup_id}/download` | 流式下载 dump；Bearer 或 `?ticket=`；支持 Range | ✅ |
| POST | `/backups/{backup_id}/restore` | 创建恢复任务；`DATA_MGMT_ALLOW_RESTORE`；确认短语 | ✅ T6 |
| GET/PUT | `/policy` | 定时与保留（含 `include_seed`、`ops_log_retain_days`） | ✅ T7 |
| GET | `/policy/retention-preview` | 清理预览 | ✅ T7 |
| POST | `/policy/cleanup` | 入队 cleanup 任务 | ✅ T7 |
| GET | `/audit-events` | 审计查询：`action` / `result` / `q` / `limit` / `offset`，返回 `total` | ✅ T4+ |
| GET | `/seeds` | 服务器上 seed 列表（独立 + 配套；含 `source`: `standalone` \| `backup`） | ✅ Seed 增强 |
| POST | `/seeds/export` | 入队 `seed_export` 任务（Worker 写 `seed-*.seed.json`）→ `202`；`Idempotency-Key` | ✅ Seed 增强 |
| POST | `/seeds/{seed_id}/download-ticket` | 签发短时 ticket（原生下载） | ✅ |
| GET | `/seeds/{seed_id}/download` | 流式下载 seed；Bearer 或 `?ticket=` | ✅ Seed 增强 |
| POST | `/seeds/{seed_id}/import?mode=` | 从服务器已有 seed 导入到 DB（mode=merge\|replace\|empty）；底层仍调用既有 seed 导入逻辑 | ✅ Seed 增强 |
| DELETE | `/seeds/{seed_id}` | 删除**独立** seed；若同 id 仍存在 `.dump` 则 `409 seed_attached`（须删 schema 备份） | ✅ Seed 增强 |
| GET | `/backups/{id}/seed/download` | 下载某次 schema 备份的配套 seed（无配套则 404） | ✅ Seed 增强 |

**请求原则**：恢复只接收 `backup_id`、确认短语、备注与枚举选项；不接收命令、路径、库名、`pg_restore` 参数。创建类接口快速返回 `202`。

---

## 10. UI 信息架构与 Seed Data 整合

### 10.1 入口

在 `admin.html` 的 tab 栏（Targets / Groups / Notifications / Settings）增加 **Data**（i18n 键 `admin.tab.data`）。不另开页面，沿用现有导航与主题，避免备份功能散落在多处。

### 10.2 分区（与当前 UI 子 tab 一致）

子 tab 顺序：**Overview → Schema backups → Seed Data → Schedule & retention → Operations log**。

1. **Overview**：最近成功 schema 备份、最近失败任务、下一次计划备份、占用空间、Worker 状态、系统运维状态、**服务器 seed 摘要**（份数 / 总大小 / 最近时间 / 其中随 schema 备份的份数）、风险提示（含「`.env` 不在备份内」「仅 data-mgmt 受令牌保护」等）。
2. **Schema backups**：列表列含创建时间、备份 ID（备注）、环境、版本、大小、触发来源、校验、状态；**有配套 seed 时显示 Seed 徽章**。操作：立即备份（对话框含「静默备份」「**同时导出 seed**」）、下载 dump、下载配套 seed（无则禁用）、验证、详情、删除（图标按钮，风格与 Targets/Groups 一致）、恢复（仅 `DATA_MGMT_ALLOW_RESTORE=1` 时显示）。分页器与 Targets/Groups 一致。
3. **Seed Data**（完整能力，**不再**依赖 Settings 页控件）：
   - 说明文案区：仅保留「seed ≠ schema 备份」说明，**不**再放置 merge 下拉 / Export / Import from file 控件。
   - 表头工具栏（布局对齐 Schema backups）：**Source** 过滤（All / Standalone / With schema backup）、**Search**（id / note / app version）、右侧 **Export to server**（入队 Worker `seed_export`；默认只落到服务器，本机获取靠行内 Download）。
   - 列表列：Created、Seed、**App version**（配套 schema 备份时取自 manifest，独立 seed 为 `-`）、Source、Size、Actions。
   - Actions（均为 `icons.js` 图标按钮 + title）：
     - `iconDownloadSeeddata` — 下载到本机
     - `iconImportSeeddata` — 打开 Import 对话框（不直接执行导入）
     - Delete — 独立 seed 可删；**With schema backup** 行使用 `btn-g-delete disabled:text-faint!` 且 `disabled`，title 说明须删对应 schema 备份
   - **Import 对话框**：展示本条 seed 基本信息（id / 时间 / 大小 / 来源 / app version）；来源可选 Server（本文件）或 Local file；merge 模式下拉（merge / replace / empty）；Cancel / Apply。Apply 后须 **二次 confirm**（含 id、mode、版本）才调用导入 API。4. **Schedule & retention**（T7）：两卡片布局（对齐 Settings：`grid-cols-1 lg:grid-cols-2`，toggle 在文字前）。
   - **Scheduled backups**：启用、间隔小时、静默、是否随备份导出 seed。
   - **Retention**：最近 N 份与最近 N 天为 **OR 保留**（仅当两条都不满足才可删）；**Keep operations log for N days**（`ops_log_retain_days`，默认 90，0=不剪枝）；Auto cleanup（默认关）。
   - 顶栏：下次计划时间、Save policy、Preview cleanup、Run cleanup now。

5. **Operations log**：
   - **Tasks**：Status / Task 类型 / Search；表格下列 `mt-3` pager（与 Targets/Schema backups 同款：范围文案 + Rows + 页码 + 上一页/下一页）。
   - **Audit log**：Event / Result / Search；同样 pager。
   - pageSize 分别记忆：`UG_Admin_DataMgmt_Tasks_PageSize`、`UG_Admin_DataMgmt_Audit_PageSize`（经 store/persistence）。
   - `ops_log_retain_days`：Worker 调度节拍与 cleanup 时对 `audit.jsonl` 剪枝（0=关闭）。


**Schema backups 行内下载图标**：dump 使用 `iconDownloadDump`，配套 seed 使用 `iconDownloadSeeddata`（无配套则 disabled）。

**恢复二次确认**：Restore 对话框输入确认短语后，提交前再弹出 confirm（含 backup id 与 app version）；通过后才 `POST .../restore`。

### 10.3 前端模块与 i18n

遵循现有模块化约定：`js/admin/dataMgmtApp.js`、`js/services/dataMgmtService.js`、`js/components/DataMgmt*.js`。所有文案走 `i18n` 键并同步 `en / zh-CN / zh-TW`，以 `make lint-i18n` 为门槛。破坏性动作使用确认对话框，恢复要求输入确认短语（如 `RESTORE prod`），不用浏览器原生 `confirm`。长任务显示阶段与已用时间，失败显示 `task_id` 与可执行的下一步建议。

### 10.4 i18n 工作约定（所有 UI 任务适用）

仓库 i18n 以**英文原文为键**：代码中写 `t('English text')`，`en.json` 为源，`zh-CN.json`、`zh-TW.json` 必须同步键集合。每个涉及 UI 的任务必须：

1. 新文案先写进代码，再 `make i18n-extract`（或 `node scripts/extract-i18n.mjs --write`）补入 `en.json`，`make i18n-sync` 补齐其它语言，**并人工翻译**（`sync` 默认拷贝英文，会被 `--strict` 判为 same-as-en）。
2. 用 `{{name}}` 插值，不拼接字符串；复数用 `_one/_other`；术语（schema 备份、Seed Data、Maintenance）在三种语言中保持一致。
3. 提交前必须通过 `make lint-i18n`（等价 `check-i18n --strict --scan-src` + `lint-i18n`）：键覆盖、插值一致、空值、复数、硬编码文案、zh 脚本、`t()` 作用域。
4. API 只返回稳定的**错误码与告警码**，由前端映射到上述文案；API 里的 `message` 仅作英文兜底，前端不得直接展示。

T4 新增（T5 一并准备三语文案）：告警 `worker_unavailable`；API 错误 `idempotency_key_required / worker_unavailable / queue_full / confirmation_mismatch / task_not_found / not_cancellable`；任务类型 `backup / delete`；任务状态 `queued / running / validating / completed / failed / cancelled`；阶段 `queued / starting / quiesce / dumping / validating / done`；任务错误码 `dump_failed / verify_failed / publish_failed / tool_missing / timeout / worker_stopped / worker_lost / system_locked / state_unwritable / psql_missing / database_unreachable / quiesce_timeout / backup_in_use / backup_not_found / delete_failed / unknown_task_type / internal_error`。

T5 需要为下列码准备三语文案：告警 `backup_dir_missing / no_backup / stale_backup / incomplete_present / corrupt_present / audit_unwritable / env_not_included / core_api_unauthenticated`；错误 `unauthorized / too_many_attempts / backup_not_found / backup_not_downloadable / range_not_satisfiable / audit_unavailable / verify_busy / maintenance_owned_by_task / state_unwritable / system_maintenance`；状态 `completed / incomplete / corrupt`、触发来源 `cli / manual / scheduled / pre-restore / migrate / unknown`、校验 `unverified / ok / mismatch`。

**T5 实现要点**：Data 标签页在被显示之前不向服务器发任何请求；令牌只存 `sessionStorage`，经 `Authorization` 头发送，下载优先 `POST …/download-ticket` 后浏览器导航 `GET …/download?ticket=`（**不**经 blob:，兼容 Chrome+HTTP，大文件不进内存）；失败时回退 fetch+blob/`showSaveFilePicker`；管理令牌仅用于签发 ticket，不进长期 URL；创建/删除/恢复对话框每次打开生成一个 `Idempotency-Key`；删除 schema 备份需输入完整备份 ID；服务端文本经转义，错误与告警按**稳定码**翻译；活动任务每 2 秒轮询。Settings 页**不再**提供 Seed 导入/导出控件（已迁到 Data → Seed Data）。键与文案进入 `en/zh-CN/zh-TW`，以 `make lint-i18n` 为门槛。

### 10.6 前端分页记忆（与实现一致）

Admin 各表 pageSize **禁止**业务文件直接 `localStorage`。键定义在 `web/src/js/config/constants.js`，读写经 `state/persistence.js` → `state/store.js`：

| 常量键 | 存储 key | 使用处 |
|--------|----------|--------|
| `ADMIN_ENTITY_PAGE_SIZE_STORAGE_KEY` | `UG_Admin_Targets_PageSize` | Targets |
| `ADMIN_GROUP_PAGE_SIZE_STORAGE_KEY` | `UG_Admin_Groups_PageSize` | Groups |
| `ADMIN_DATA_MGMT_BACKUPS_PAGE_SIZE_STORAGE_KEY` | `UG_Admin_DataMgmt_Backups_PageSize` | Schema backups |
| `ADMIN_DATA_MGMT_TASKS_PAGE_SIZE_STORAGE_KEY` | `UG_Admin_DataMgmt_Tasks_PageSize` | Operations · Tasks |
| `ADMIN_DATA_MGMT_AUDIT_PAGE_SIZE_STORAGE_KEY` | `UG_Admin_DataMgmt_Audit_PageSize` | Operations · Audit |

选项集合：`ADMIN_PAGE_SIZES = [10, 25, 50, 100, 200]`，默认 25。

### 10.5 Seed Data（与实现一致）

| 能力 | 行为 |
|------|------|
| 格式与语义 | 仍为既有 JSON；导入 mode = `merge` / `replace` / `empty`；**不是** schema 备份，**不**进入 T7 保留集合，**不**走 T6 restore |
| 服务器存放 | 默认写入 `DATA_MGMT_BACKUP_DIR` 下的 `.seed.json`；独立导出由 Worker 任务 `seed_export` 写入（与 dump 相同的写权限路径） |
| 配套导出 | `POST /backups` 的 `include_seed`；Worker 在 schema dump 成功后写同 stem 的 `.seed.json`，manifest/catalog 暴露 `has_seed` |
| 列表与下载 | `GET /seeds`；`GET /seeds/{id}/download`；备份行可下载配套 seed |
| 导入 | UI 经 Import 对话框：Server（`POST /seeds/{id}/import`）或 Local JSON（既有 `/api/v1/config/seed/import`）；**必须二次确认** |
| 删除 | 仅 `source=standalone`；配套 seed 随 schema 备份删除（`remove_backup_files` 含 `.seed.json` 与 `.tmp` 残留）；UI 上配套行 delete 为 disabled |
| 列表字段 | `seed_id`、`created_at`、`size_bytes`、`source`、`app_version`（来自配套 backup manifest，独立 seed 可空）、`note` |
| 鉴权 | 上述 `/api/v1/data-mgmt/seeds*` 与备份 API 相同，需管理令牌。历史 ` /api/v1/config/seed/*` 仍按 §5.4 可选开关，避免破坏旧 CLI/脚本 |

UI 文案须继续强调 §1.1 对照表，避免运维把 seed 当作可恢复的全库备份。

---

## 11. Make/CLI 兼容与代码组织

### 11.1 兼容原则

以下命令的语义与参数保持兼容：

```
make db-backup  ENV=dev|prod [NAME=...]
make db-restore ENV=... FILE=... [FORCE=1]
make db-seed-export / db-seed-import
make db-to-container / db-to-external
```

### 11.2 T1 新增（均为可选参数）

| 项 | 说明 |
|----|------|
| `make db-backup QUIESCE=1` / `dbctl backup --quiesce` | 备份期间停 backend，写入 `quiesced=1` |
| `dbctl backup --note TEXT` / `NOTE=` | 写入 manifest `note` |
| 退出码 3（restore） | 见 §7.4 |
| `make test-db-scripts` | 运行 shell 回归测试（需要本地 PostgreSQL 客户端与服务端） |
| `BACKUP_UMASK`（默认 `077`） | **唯一有意的行为变化**：新备份文件仅所有者可读。需要宿主机非 root 读取时可显式设为 `027`。app 容器当前以 root 运行，可读取 `0600` 备份；若将来改为非 root，必须同步放宽 |

### 11.3 代码组织

```
backend/app/data_mgmt/          # T2 起
  config.py   auth.py   catalog.py   audit.py   state.py(T3)   router.py
worker/                          # T4 起（dm-worker 镜像）
backend/tools/db-migrate.sh       # 唯一的 dump/restore/copy 实现
bundle/dbctl.sh                  # CLI 编排（薄）
scripts/tests/db/                # shell 回归测试（T1）
```

### 11.4 app 侧配套小改动

- 引擎 `connect_args` 设置 `application_name`（如 `uptime-guard-app`），供 Worker 在 drain 阶段精确终止 app 会话（T3/T6）。
- 三个 compose 文件为 app 增加备份目录挂载（只读）与 `.dm` 子目录挂载（读写）（T2）。

### 11.5 配置项

| 变量 | 默认 | 说明 |
|------|------|------|
| `DATA_MGMT_ADMIN_TOKEN` | 空（模块关闭） | §5 |
| `DATA_MGMT_BACKUP_DIR` | `/backups` | 容器内路径 |
| `DATA_MGMT_ALLOW_RESTORE` | `0` | 为 1 时 UI 显示恢复入口并允许 `POST …/restore` |
| `DATA_MGMT_TRUSTED_PROXY` | `0` | 是否信任 `X-Forwarded-For` |

---

## 12. 定时与保留策略

### 12.1 调度归属

调度只在 **Worker** 内运行（`locks/scheduler.lock` 保证单实例），不放在 app：app 可能有多进程、会在恢复期重启，且不应持有备份职责。

### 12.2 策略

`policy.json`（实现字段）：`enabled`、`interval_hours`、`timezone`、`window`（可选）、`quiesce`、`include_seed`、`max_failures`、`timeout_seconds`、`retention.keep_last` / `keep_days` / `max_total_bytes`、`auto_cleanup`、`ops_log_retain_days`（默认 90）、`last_run_at` / `last_success_at` / `last_error`。不提供原生 cron 表达式。

### 12.3 保留

可组合规则：最近 N 份 **或** 保留天数（OR 保留：删除条件为两条都不满足）；可选总容量上限。**先预览后执行**；永远保护：最近一次 `completed`、近 7 天的 `pre-restore`、被活动任务引用的备份。删除只由 Worker 执行。自动清理默认关，建议定时备份稳定一个发布周期后再开。另：`ops_log_retain_days` 只影响审计日志剪枝，不删除 schema 备份。

---

## 13. 任务清单与优先级

| 任务 | 优先级 | 内容 | 依赖 | 交付物 | 对应 v1.1.1 |
|------|--------|------|------|--------|-------------|
| **T1 执行层加固** | **P0** | 原子发布 + manifest 扩展 + `BACKUP_UMASK` + 临时 SQL 清理与权限 + 退出码分级 + `dbctl` 码 3 处置 + flock 互斥 + `--quiesce/--note` + app 版本透传 + shell 回归测试 | 无 | 补丁包（改 `db-migrate.sh`、`dbctl.sh`、`Makefile`、`db_ctl.sh`；新增测试） | 阶段 1（修正范围） |
| **T2 只读控制面** | **P1** | `data_mgmt` 骨架、admin token 门禁、catalog、`backup_id` 安全解析、审计、`overview/list/detail/verify/download`、compose 挂载、测试 | T1（manifest 新字段，可降级读取旧文件） | 补丁包 | 阶段 3 的只读子集前移 |
| **T3 系统运维状态与 Maintenance override** | **P1** | `state.json`、override 注入（§6.3）、写门禁、boot gate、`application_name`、手动维护接口、「维护期零 probe」回归 | T2（状态目录与鉴权） | 补丁包 | 阶段 4 的前置 |
| **T4 Worker 与手动备份** | P2 | `dm-worker` 服务、`.dm` 任务模型、flock、心跳、`POST /backups`、delete、tasks/audit 接口 | T1、T2、T3 | 补丁包 + 镜像定义 | 阶段 2 |
| **T5 管理 UI** | P2 | `admin.html` Data tab、i18n 三语、token 输入、备份列表/任务；Seed 完整子页（后随 Seed 增强迭代） | T2、T4 | 补丁包 | 阶段 3 |
| **T6 恢复编排** | P2（上线门槛最高） | §7.3 状态机、预检（含 A10）、保护性备份、`lock_timeout`、drain、验证、`recovery_required`、故障注入测试、演练 runbook | T1、T3、T4 | 补丁包 + runbook | 阶段 4 |
| **T7 定时与保留** | P3 | 策略 UI/接口、调度、预览、自动清理（分两步上线） | T4、T5 | 补丁包 | 阶段 5 |
| **T8 整合与文档** | P3 | Seed 已在 Data 内完整落地；可选 `API_REQUIRE_ADMIN_FOR_DESTRUCTIVE`、运维文档、目录化布局（可选）、告警 | T5–T7 | 补丁包 + 文档 | 阶段 6 |

**排序依据**：T1 修复的是**已存在、已复现**的缺陷（A5–A8），与新功能无关，且是所有后续任务的地基，风险最低、收益最高，因此最先。T2 不需要 Worker 即可让备份目录可见、可下载、可校验，并建立鉴权/审计基础。T3 是恢复安全的前置，必须在 T6 之前完成。

### 实施进度

| 任务 | 状态 |
|------|------|
| 设计文档 v1.2 | ✅ 完成 |
| T1 执行层加固 | ✅ 完成（72 + 41 项 shell 测试通过；对原脚本回归失败 38 + 26 项） |
| T2 只读控制面 | ✅ 完成（60 项后端测试；6 个变异检查全部被捕获；已用 db-migrate.sh 生成的真实备份端到端验证） |
| T3 系统运维状态与 Maintenance 覆盖 | ✅ 完成（62 项新增后端测试；13 个变异检查全部被捕获；application_name 已在真实 PostgreSQL 上验证） |
| T4 Worker 与手动备份 | ✅ 完成（后端新增 74 + 4 项集成测试，15 个变异检查全部被捕获；真实 PostgreSQL + 真实 db-migrate.sh 端到端验证；**未做** Docker 镜像构建验证，见 §16） |
| T4 修正：构建/发布链路 + 配置同步检查 | ✅ 完成（`compile_backend.sh` 构建并启动 worker；镜像构建期与发布前校验；`release-images.sh` 回写 bundle 示例；`check-config-sync` 接入所有 build/release 目标；69 项部署脚本测试，对旧脚本回归失败 8 项） |
| T5 管理 UI | ✅ 完成（`admin.html` 新增 Data 标签页；54 项新增前端测试 = 13 客户端/服务 + 41 端到端 jsdom，另有 1 项后端跨域预检测试；前端 15 个变异检查全部被捕获；i18n 新增 167 键 × 3 语言，lint 0 错误；**未做**真实浏览器的视觉验证，见 §16） |
| Seed 增强（服务器 seed + 配套导出 + Data 页完整 UI） | ✅ 已实现 |
| 下载 ticket（Chrome+HTTP） | ✅ 已实现 |
| Operations 过滤 / pager / ops_log_retain_days | ✅ 已实现 |
| 管理页 pageSize（constants + persistence + store） | ✅ 已实现 |
| T6 恢复编排 | ✅ 已实现（`DATA_MGMT_ALLOW_RESTORE` 默认关闭） |
| T7 定时与保留 | ✅ 已实现 |
| T8 整合与文档 | ✅ 设计与实现对齐（本版 v1.3） |

---

## 14. 测试与验收标准

### 14.1 分层

| 层 | 工具 | 范围 |
|----|------|------|
| shell 回归 | `scripts/tests/db/*.sh` + 本地 PostgreSQL 客户端/服务端（`make test-db-scripts`） | `db-migrate.sh`、dbctl 逻辑 |
| 后端单元 | `pytest`（现有 `make test-backend`） | catalog、鉴权、状态、override |
| 后端集成 | `pytest` + 临时 PostgreSQL | 写门禁、boot gate |
| 前端 | `npm test` + `make lint-i18n` | UI 模块、i18n |
| 故障注入 | 脚本 | T6：杀 Worker、断库、磁盘满、篡改文件 |

已知基线：`tests/test_baseline_seed.py::test_baseline_seed_equals_code_defaults` 在本次核对时已失败（`checkers.log.*` 默认值不一致），与本模块无关，不作为本模块验收阻断项，但需单独处理。

### 14.2 备份

空库/小库/Unicode 均可备份；归档可被 `pg_restore --list` 读取；manifest 与文件一致；**中断（kill、pg_dump 失败）后不存在 `.manifest`，且 `.partial/` 被清理**；旧扁平备份可被 catalog 读取；新增 manifest 键缺失时 catalog 容错。

### 14.3 恢复

- 提交前失败（坏归档、checksum 不符、目标不可达）：退出码 1，目标库不变，backend 可重启。
- 提交后失败（验证不一致）：**退出码 3，dbctl 不启动 backend**。
- 单事务失败时目标库保持恢复前状态。
- 隔离环境完整恢复后通过应用健康检查。
- 备份来自未知更高 alembic 版本时预检拒绝。
- Worker 被杀/app 重启/DB 重启后状态可解释，且不会产生第二个恢复任务。

### 14.4 安全

无令牌/错误令牌不可访问任何 data-mgmt 接口；未配置令牌时模块返回 404；`backup_id` 的路径穿越、符号链接、超长、特殊字符测试全部返回「不存在」；日志与审计中无密码、令牌、连接串；新备份与临时 SQL 权限为 `600`。

### 14.5 并发

两个 CLI restore 同时发起，只有一个获得锁；CLI 与 Worker 互斥；清理不删除正被任务引用的备份。

### 14.6 Maintenance（D10 的验收）

`forced_maintenance` 生效后：`Watcher` 不调用任何 `check()`（以计数桩断言）；手动检查端点同样不探测；`notify_gate` 抑制告警；`write_lock` 下写接口 503，读接口与 `/health` 正常。

### 14.7 兼容

`make db-backup/db-restore/db-seed-*` 语义不变；Seed 的 merge/replace/empty 行为不变；dev/prod 目录不交叉；`BACKUP_UMASK` 设为 `022` 时文件权限与旧行为一致。

### 14.8 发布门槛

生产恢复开放前必须完成一次真实恢复演练并记录：耗时、停机窗口、失败回滚步骤、责任人。**只有创建备份成功不算验收。**

---

## 15. 风险与决策记录

### 15.1 决策

| ID | 决策 | 状态 |
|----|------|------|
| D1 | 独立 Worker 执行长任务 | 保留（落地为 W2） |
| D2 | 任何长期容器不持有 Docker socket | 保留并强化 |
| D3 | 共享核心执行层，Make 为薄封装 | 保留 |
| D4 | custom archive + checksum；manifest 加法扩展，兼容旧文本 | 保留；目录化布局降级为可选 |
| D5 | 恢复前默认保护性备份，失败即中止 | 保留 |
| D6 | 恢复失败默认停在维护状态 | 保留；**A5 修复使 CLI 也满足** |
| D7 | Seed 与 schema 备份并列、格式分离；允许**同目录可选配套文件**与独立 seed，语义仍分离 | 保留并扩展（v1.2.1） |
| D8 | 不重写单事务 restore | 保留；允许增量加固（退出码、临时文件、lock_timeout） |
| D9 | 停 check 复用产品 Maintenance；停写独立 | 保留；实现改为运行时 override |
| D10 | 不在数据管理模块另造「跳过 probe」逻辑 | 保留，A12 已核实前提 |
| **D11** | 控制面状态用文件型 `.dm/`，不入 `uptime_monitor` | 新增 |
| **D12** | 独立 admin token，默认关闭模块 | 新增 |
| **D13** | 不用 docker 停启 app：写门禁 + 排空 + 自退出重启 | 新增（需 §16 验证） |
| **D14** | 备份退出码分级（0/1/3），提交后失败不自动起服务 | 新增 |
| **D15** | 原子发布：manifest 最后落盘，作为完整性的判定依据 | 新增 |
| **D16** | `BACKUP_UMASK=077` 为默认 | 新增（有意的行为变化） |
| **D17** | 只读控制面前移到 Worker 之前 | 新增 |
| **D18** | 现有无鉴权端点默认不改，提供可选开关 | 新增 |
| **D19** | Worker 与 app 共用镜像，PGDG 客户端经构建参数选择主版本 | 新增（T4） |
| **D20** | Worker 串行执行任务；备份互斥由脚本内 flock 保证，无并行 | 新增（T4） |
| **D21** | 创建类请求必须带 `Idempotency-Key`；同 key 返回既有任务；队列上限 5 | 新增（T4） |
| **D22** | 静默备份由 Worker 设置 `forced_maintenance`+`write_lock`，只清除自己设置的开关；Worker 重启时清理遗留 | 新增（T4） |
| **D23** | 构建/发布链路必须同时构建并启动 `dm-worker`（`compile_backend.sh`）；镜像在 Dockerfile 构建期与 `release-images.sh` 推送前都校验含 worker 模块与 pg 工具 | 新增（T4 修正） |
| **D24** | 手工维护的配置文件（三个 compose、`.env.template`、`.env.example`、`bundle/.env.*`、`.release.env.*`）由 `check-config-sync` 在每次 build/release 前核对；`compose.yml.example` 与 bundle 示例改为生成；发布时 bundle 示例按实际构建出的镜像重写 | 新增（T4 修正） |

### 15.2 主要风险

恢复会中断服务并可能破坏目标库；备份含敏感数据；定时清理误删；`pg_dump`/`pg_restore` 与服务端版本兼容；脚本依赖宿主机路径与 compose；Maintenance 与写门禁易混淆（以命名与独立存储缓解）；文件型状态依赖单宿主机与共享卷语义。

---

## 16. 待验证项

| 项 | 为什么要验证 | 回退 |
|----|--------------|------|
| app 自退出后 compose 是否在三种 compose 下均按 `restart: unless-stopped` 拉起；dev 的 `uvicorn --reload` 下进程退出行为 | D13 的核心假设 | UI 提示手动 `docker compose restart app` |
| 嵌套绑定挂载（`BACKUP_DIR` 只读 + `.dm` 读写）在各 Docker 版本/macOS Docker Desktop 上的行为 | 最小权限挂载 | `.dm` 改为独立目录并单独挂载 |
| `flock` 在 bind mount（含 Docker Desktop 的文件共享层）上跨容器是否有效 | 互斥的基础 | Linux 宿主机作为生产前提；macOS 仅限开发 |
| `dbtool` 镜像是否带 `flock`（util-linux） | T1 互斥 | 缺失则降级为 `mkdir` 锁并告警 |
| 生产 `DB_IMAGE` 的 major 版本矩阵 | R8 | 固定 tag |
| 现有生产 restore 的实测停机窗口 | §14.8 门槛 | 演练记录 |
| 强制 Maintenance 期间的状态段：`reconcile_maintenance_segments` 只依据配置的时间窗（`current_period`），不读 override，因此手动/任务维护**不会**打开计划内 Maintenance 的状态段；探测与告警已停止且每次检查会写 MAINTENANCE 历史，但状态带/可用率是否把这段计为维护，需要在真实库上核对 | 若不符合预期，在 `watcher_loop` 检测 override 翻转并调用 reconcile（需扩展 `current_period` 的入参） |
| 发布后的 bundle 部署：`bundle/.env` 中的 `UPTIME_GUARD_IMAGE` 仍指向旧 tag（如 `:latest`）会拉到不含 `app/data_mgmt` 的旧镜像，dm-worker 反复重启（`No module named 'app.data_mgmt'`）；发布脚本现在会按实际构建的镜像重写 `bundle/.env.example`，但用户已有的 `.env` 仍需人工更新 | README 已写排障步骤；VERSION 升到新号可避免同 tag 旧镜像 |
| **浏览器侧验证**：Data 页的布局、DaisyUI 组件在窄屏/暗色主题下的表现，以及对话框的真实 `showModal` 行为，只在 jsdom 中验证过；跨域预检（`Authorization`、`Idempotency-Key`、`DELETE`）已有后端测试 | 在真实浏览器里手工走一遍：解锁 → 立即备份 → 下载 → 校验 → 删除 |
| 下载把整份备份读进浏览器内存（`fetch` → Blob）：超大备份（数 GB）可能占满内存 | T5 的取舍：令牌不进 URL | 后续可改为一次性下载票据 + 原生下载 |
| `Retry-After` 响应头默认不暴露给跨域 JS（前端解析它但读不到） | UI 目前不显示重试秒数 | 后端 CORS 增加 `expose_headers=["Retry-After"]` |
| **Docker 构建**：`Dockerfile`/`Dockerfile.dev` 从 apt.postgresql.org 安装 `postgresql-client-18`（需要构建机可访问该源；代理走现有 `HTTP(S)_PROXY` 构建参数）；基础镜像 Debian 版本需被 PGDG 支持 | 构建参数 `PG_CLIENT_MAJOR=17`；或改为独立 worker 镜像 |
| Worker 在三个 compose 中的启动、healthcheck、`restart: unless-stopped`、`entrypoint` 覆盖后镜像默认 CMD 被清除 | D19 的前提 | 以 `command` 显式覆盖 |
| `PG_CLIENT_MAJOR` 必须 ≥ 数据库服务器主版本，否则 `pg_dump` 拒绝；`DB_IMAGE=...:latest` 的主版本会随上游变化 | R8 | 固定 `DB_IMAGE` tag 并同步 `PG_CLIENT_MAJOR` |
| `docker image inspect` 取镜像 label 作为 `app_version` 在各部署形态下的可用性 | T1 的 best-effort 字段 | 缺省留空 |

---

## 17. 参考（代码锚点）

**执行层**：`Makefile`、`deploy/db_ctl.sh`、`bundle/dbctl.sh`、`backend/tools/db-migrate.sh`、`compose.dev.yml`、`compose.yml`、`bundle/compose.yml`、`bundle/.env.example`

**后端**：`backend/app/main.py`（lifespan、CORS）、`api/v1/router.py`、`api/v1/config.py`（seed）、`api/v1/checkers.py`、`services/seed_snapshot.py`、`services/watcher.py`（`_resolve_schedule_state`）、`checks/base.py`（`short_circuit_if_needed`）、`core/scheduler.py`（`is_in_period*`）、`core/runtime_settings.py`、`services/notify_gate.py`、`db/database.py`、`db/migrate.py`、`alembic/env.py`、`docker-entrypoint.sh`、`scripts/db_admin.py`

**前端**：`web/src/admin.html`、`js/admin/*`、`js/api/endpoints.js`、`js/services/*`、`locales/*.json`、`scripts/check-i18n.mjs`

**PostgreSQL**：[pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)、[pg_restore](https://www.postgresql.org/docs/current/app-pgrestore.html)、[flock(1)](https://man7.org/linux/man-pages/man1/flock.1.html)

---

*本文是 **v1.3** 架构与实现基线（与 2026-10-22 代码一致）。后续变更先改代码再回写本文，或先改本文再实现，保持单一事实来源。扩展为全实例备份或临时库切换，须单独修订范围与验收标准。*

## 附：v1.3 实现评审修订记录（review）

对照本文档评审 data_mgmt 全模块后的修正（行为以本文档为准，下列为实现与文档不一致处的修复）：

- **恢复链路**：`_pre_restore_dump` 调用签名错误导致每次恢复必失败且遗留 write_lock → 修复；恢复前任何异常均释放开关并请求 app 重启，`restore_started` 之后的异常记 `recovery_required` 并保持锁；`db-migrate.sh restore` 使用最小环境并 `start_new_session`（超时可终止整个进程组）。
- **app 重启**：`restart_requested` 此前无人消费 → 新增 `core/restart_watch.py`（app 轮询、先确认清除再优雅退出；早于进程启动时间的请求视为过期）。`ops_state` 规范化保留 `task_id/set_by/reason`。
- **下载鉴权**：下载接口统一走 `authorize_download`：模块关闭 → 404；常量时间比较；失败延迟、按地址限速、审计 `auth.failed`；`X-Forwarded-For` 仅在 `DATA_MGMT_TRUSTED_PROXY=1` 时采信。
- **Seed 删除**：API 对备份卷只读，原直接 `unlink` 必失败 → 改为 worker 任务（`delete` + `parameters.kind=seed`），`DELETE /seeds/{id}` 返回 202 且需要 `Idempotency-Key`。
- **Policy**：`PUT /policy` 现接受 `ops_log_retain_days`；worker 的运行时字段（`last_run_at/last_success_at/last_error/consecutive_failures`）与 API 更新通过 `policy.lock` 串行；失败重试以后一次尝试为基准（不再每个 tick 重试），`max_failures` 连续失败后暂停定时备份（overview 告警 `schedule_paused`，保存策略即恢复）。
- **审计**：`prune_events` 在审计锁内执行、无可剪时不重写；调度器每小时最多剪一次。
- **Seed 导出**：worker 每次使用独立 NullPool 引擎与独立 `application_name`（原复用 app 引擎，第二次导出会跨事件循环失败）。
- **`API_REQUIRE_ADMIN_FOR_DESTRUCTIVE`**：此前只显示不生效 → 现作用于 `POST /config/seed/import`；`checkers/*` 仍未接入（前端尚无令牌入口）。
- **前端**：本地文件导入改走 API 基址并带令牌（原请求发到 web 服务器）；`CSS.escape` 兜底；Restore 独立图标；审计事件/结果/过滤项、`cleanup` 阶段与新错误码补齐 i18n（en/zh-CN/zh-TW）；两处 `text-lg` 改为 `text-title`。
- **构建/环境**：`DATA_MGMT_ALLOW_RESTORE` 默认改为 `0`（build-vars 与 bundle 模板）；根 `.env.example` 清除误入的真实 token；四份 env 文档补 `API_REQUIRE_ADMIN_FOR_DESTRUCTIVE`，`sync-config-examples.sh` 的变量检查纳入该变量。

### 评审后续（UI 反馈修订）

- **Seed 列表分页**：与 Schema backups 一致（页大小可选，浏览器端分页，因为列表在前端过滤）；页大小持久化键 `UG_Admin_DataMgmt_Seeds_PageSize`（`constants.js` → `persistence.js` → `store.js`）。
- **Import seed data 弹窗**：改用与 Back up now 相同的结构（`max-w-md`、`flex flex-col gap-3`、`label py-0 mb-1` 标签、`modal-action mt-1`，Cancel + 提交按钮）。
- **删除 Seed**：新增 `dm-seed-delete-modal`，与 Delete backup 相同：需输入 seed id 才能确认，提交后提示 “Deleting …”，任务完成时提示 “Seed … deleted.”。
- **Schedule & retention**：移除 Save policy 按钮；任何输入框 `change`（数字框失焦、开关即时）自动保存；数值越界不提交并恢复为已存值；保存进行中再次修改会在其完成后以最新值再保存一次。
- **Seed 的 App version**：worker 导出的每个 seed 文件含 `meta`（`app_version`、`app_commit`、`exported_at`）；列表从 `meta` 读取（按 mtime/size 缓存）。此前导出的独立 seed 没有 `meta`，仍显示 “-”。
- **Operations log 保留**：日志裁剪属于 cleanup：`Preview cleanup` 显示将清除的日志行数（`would_prune_log_lines`），`Run cleanup now` 与自动清理（Auto cleanup）执行时一并裁剪，审计 `backup.cleanup` 记录 `log_lines_pruned`；调度器不再单独按时间裁剪日志；Auto cleanup 在“有备份可删或有日志行可清”时入队。

### 评审后续（工具脚本随镜像发布）

- `db-migrate.sh` 的唯一源文件移到 `backend/tools/db-migrate.sh`，由 `backend/Dockerfile` / `Dockerfile.dev` `COPY` 到镜像 `/opt/tools/db-migrate.sh`，并在构建期自检（文件存在、`sh -n` 通过）。
- dm-worker 与 `dbtool`（`dbctl.sh` 起的一次性容器）都直接使用镜像里的这一份：compose 不再 bind mount，`dbctl.sh` 不再需要 `tools/` 目录，发布目录只需 `compose.yml`、`.env`、`dbctl.sh`（可选）、`data`、`logs`。
- 仅 `compose.dev.yml` 把 `./backend/tools/db-migrate.sh` 以只读方式挂到 `/opt/tools/` 覆盖镜像内版本，方便开发时不重建镜像。
- `scripts/sync-config-examples.sh` 校验：非 dev 的 compose 不得 bind mount 该脚本，`dbtool` 入口必须是 `sh /opt/tools/db-migrate.sh`。

### 评审后续（定时策略迁移到 Cron Trigger，v3.1）

- `policy.json` 升到**版本 2**：`backup`（`enabled`、`cron`、`quiesce`、`include_seed`、`misfire_grace_minutes`、`max_failures`）与 `cleanup`（`enabled`、`cron`、`misfire_grace_minutes`）两个独立的 Cron Trigger，配置与 `runtime.<job>`（`last_trigger_at`、`last_run_at`、`last_success_at`、`last_error`、`consecutive_failures`、`min_gap_minutes`、`last_duration_seconds`）分开存放。替换原来的 `interval_hours`、`auto_cleanup`、`timezone`（从未被读取）、`window`（从未被读取）；清理不再依赖备份调度是否启用。
- 版本 1 在读取时自动转换（`interval_hours`：24 → `0 2 * * *`，1/2/3/4/6/8/12 → `0 */N * * *`，168 → `0 2 * * 0`，其他 → 每天 02:00 并在 Overview 提示 `schedule_migrated`）；`last_run_at` 作为 `last_trigger_at` 的初值，升级后不会立刻多跑一次。
- 调度器（worker 的 `_tick_scheduler`，约 30 秒一次）：触发点严格晚于 `last_trigger_at` 且不晚于现在即到期；错过的多个触发点合并为最近的一个；超过 `misfire_grace_minutes` 则跳过并记审计 `skipped_misfire`；幂等键 `sched-<job>-<触发时刻>`，入队成功后才写 `last_trigger_at`；有任务在运行时到期的触发点保持到期；首次启用与修改表达式都从"现在"开始，不回补；备份连续失败 `max_failures` 次只暂停备份，保存策略即恢复。
- 时区统一使用应用 `TZ`；调度仍只存放在 `.dm/policy.json`（恢复会替换整个 schema，调度不能依赖数据库，也不能被旧备份还原）。
- 新环境变量 `DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES`（默认 60，范围 1–10080，API 与 worker 启动时校验）；文档与环境模板里有"高负载操作"的重要说明；worker 日志（logger `data_mgmt.scheduler`）输出 `trigger`、`coalesced`、`skipped_misfire`、`backlog`、`run_finished`、`overrun`，Overview 有 `schedule_overrun`、`high_frequency` 告警。
- API：`GET/PUT /policy` 使用嵌套结构并返回 `limits` 与 `warnings`；`POST /schedule/preview` 校验表达式并返回接下来的运行时间。详见 `design/task_scheduler-improve-design.md` §16。
