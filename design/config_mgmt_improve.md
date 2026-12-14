# Uptime-Guard 配置体系重构设计

| 项 | 内容 |
|----|------|
| 状态 | 设计定稿（实现前） |
| 任务跟踪 | [CONFIG_UPGRADE_TASKS.md](./CONFIG_UPGRADE_TASKS.md) |
| 范围 | 后端运行配置、前端 UI 偏好、通知、凭证、构建身份 |
| 废弃 | `backend/config/settings.yaml`、`backend/config/notifications.yaml`、`web/html/config.json` 作为**运行期 SSOT** |
| 替代 | DB（L1/L2）+ Env（L0-S）+ Meta API（L0）+ 可选瘦 `bootstrap.json` |

---

## 1. 背景与目标

### 1.1 现状问题

- 同一身份信息（`version` / `build_time` / `production_mode`）在多处各存一份，易不一致。
- 配置按「前端文件 / 后端文件」物理拆分，而非按「谁、何时、为何修改」分类。
- 运维参数（间隔、维护窗、通知）与构建产物耦合，热更新边界不清。
- 密钥、内网地址与业务配置混放，不利于隔离与审计。
- 前端 `config.json` 承担了构建注入、运维默认、UI 偏好等多种职责。

### 1.2 设计目标

1. **消除冗余**：每个字段仅在一层拥有权威值（SSOT）；其它层只读或派生。
2. **分离关注点**：按变更动机分层，不按前后端文件位置分层。
3. **热更新**：运维类与 UI 默认改完写入 DB 后进程内生效，无需重建镜像。
4. **凭证隔离**：密钥与敏感地址仅存于环境变量 / Secret，不进 DB 明文，不进前端可下载资源。
5. **可扩展**：新增 checker、通知渠道、UI 偏好键时不改表结构（文档型 JSON + 约定前缀）。
6. **可测试**：配置与 Env 均通过 Provider 访问；禁止业务直接 `os.environ` 或直查配置表；无运行期配置文件热读。

### 1.3 非目标

- 多租户配置隔离。
- 登录用户级个人云端偏好（可后续作为 L3）。
- 用 etcd/Consul 替换 DB（DB 即配置中心；可再适配）。
- 在浏览器持久化任何密钥。

---

## 2. 分层模型

```
┌────────────────────────────────────────────────────────────────┐
│ L0    部署/构建期常量     版本、环境名、构建时间；只读            │
│ L0-S  部署期凭证         密钥、连接串；Env / Secret；只读        │
├────────────────────────────────────────────────────────────────┤
│ L1    运行期运维配置     调度、检测器、时间窗、通知；DB；可热更   │
│ L2    UI Preferences     站点级展示与交互默认；DB；可热更         │
└────────────────────────────────────────────────────────────────┘
```

| 层 | 定义 | 变更方式 | 权威存储 |
|----|------|----------|----------|
| **L0** | 标识「哪个版本 / 哪个环境」 | 重新构建或重新部署 | 构建元数据 / 部署清单 |
| **L0-S** | 密钥、内网敏感连接 | 改 Env / Secret + 重启（或编排热注） | Compose `env_file` / K8s Secret |
| **L1** | 影响探测、调度、告警策略 | Admin UI → API → DB → 热加载 | PostgreSQL |
| **L2** | 站点级 UI 偏好 | Admin UI → API → DB → 前端拉取 | PostgreSQL |

**用户个人 UI 状态**（如某 group 是否展开）继续使用 **浏览器 localStorage**，不写 DB，不称 L2。

---

## 3. 原三文件处置

| 原文件 | 运行期 | 可选保留 |
|--------|--------|----------|
| `settings.yaml` | **废弃** | 仓库 `settings.example.yaml`；Admin **Export 快照** |
| `notifications.yaml` | **废弃** | `notifications.example.yaml`；Export 快照 |
| `config.json` | **废弃** | 由 API + 可选 bootstrap 取代 |

进程**不得**再将上述路径作为 SSOT 持续 watch 覆盖 DB。

---

## 4. Bootstrap（可选）

当无法使用同域相对路径、前端必须知道 API 绝对地址时，使用**独立瘦文件**（不要复活整份 config.json）。

### 4.1 建议路径与格式

- 路径示例：`/config/bootstrap.json` 或 Web 根下 `bootstrap.json`（由部署挂载）。
- 格式：JSON。

### 4.2 允许字段（仅此）

```json
{
  "api_base_url": "http://localhost:8087"
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `api_base_url` | 仅跨域场景 | 无尾斜杠；同域部署时**省略整个文件** |

### 4.3 禁止放入 bootstrap

- version / build_time / production_mode  
- interval、维护窗、主题、通知、任何密钥  

### 4.4 前端 API Base 推荐策略

| 优先级 | 策略 |
|--------|------|
| **1（推荐）** | 同域相对路径：`baseUrl = ""`，请求 `/api/v1/...`，网关反代 |
| **2** | 读取 `bootstrap.json` 的 `api_base_url` |
| **3（不推荐默认）** | 编译期写死绝对 URL（一环境一包） |

---

## 5. 全量配置项归属

### 5.1 L0 — 构建/部署身份（只读）

| 逻辑键 | 来源 | 下发 |
|--------|------|------|
| `meta.version` | CI / 镜像标签 / 构建注入 | `GET /api/meta` |
| `meta.build_time` | 构建时间 | 同上 |
| `meta.production_mode` | 部署环境名 | 同上；**禁止** Admin 修改 |

### 5.2 L0-S — 环境变量（封装层读取）

| 类别 | 示例名（约定） | 说明 |
|------|----------------|------|
| 数据库 | `DATABASE_URL` 或 `DB_HOST`/`DB_PORT`/`DB_NAME`/`DB_USER`/`DB_PASSWORD` | 连接 |
| 通知密钥 | `BARK_KEY`、`BARK_SERVER`、`MQTT_USER`、`MQTT_PASSWORD` 等 | 仅发送时解析 |
| 可选 | `PUBLIC_API_BASE` | 仅后端自描述；前端不依赖 |

**原则：** Compose `env_file` / Secret **运行时注入**；密钥**不要** build-time 打进镜像层。

### 5.3 L1 — 运维（DB，`scheduler.*` / `checkers.*` / `time_windows.*`）

| 键 | 说明 |
|----|------|
| `scheduler.interval` | 检测间隔（秒） |
| `scheduler.timespan_hours` | 历史/UI 时间窗（**唯一权威**；前端只读） |
| `scheduler.max_blocks` | 后端状态条/压缩块数上限 |
| `scheduler.history_retention_hours` | 历史保留 |
| `checkers.content_checker.http_ignore_ssl` | 内容检测忽略 SSL |
| `checkers.tls.enabled` | TLS 检测总开关 |
| `checkers.tls.default_warn_days` | 证书预警天数 |
| `checkers.tls.default_critical_days` | 证书严重天数 |
| `time_windows.maintenance.enabled` | 维护总开关 |
| `time_windows.maintenance.schedules` | 维护时段列表 |
| `time_windows.dnd.enabled` | DND 总开关 |
| `time_windows.dnd.schedules` | DND 时段列表 |

**明确不入配置：**

- `default_max_age_minutes`：代码约定默认 **0**（不校验超龄）；仅 **HTTP_TIMESTAMP** 等实体字段 `max_age_minutes` 在创建 target 时设置。

### 5.4 L1 — 通知（现有表，非大 JSON 混装）

| 概念 | 存储 |
|------|------|
| 模板 title/body | `notification_template.content` JSONB，如 `{"title","body"}` |
| 模板启停 | `notification_template.enabled` |
| 规则名/启停 | `notification.name` / `enabled` |
| 模板绑定 | `notification_template_link`（`position` 排序） |
| 渠道 | `notification_channel`（`type`、`url` 可含 `{{env:NAME}}`） |
| 渠道绑定 | `notification_channel_link`（`position`） |

发送时：渠道 URL 经 **Env 封装层** 解析占位符后再交 Apprise。

### 5.5 L2 — UI Preferences（DB，`ui.*`）

| 键 | 说明 |
|----|------|
| `ui.dark_theme` / `ui.light_theme` | 主题名 |
| `ui.show_group_icon` / `ui.show_target_icon` | 图标 |
| `ui.enable_multi_mode` 及各 mode 开关 | 功能开关 |
| `ui.default_view_mode` | 默认视图 |
| `ui.group_default_expanded` | **站点**默认展开（个人覆盖在 localStorage） |
| `ui.default_max_blocks` | 前端绘制块数上限（可 ≤ `scheduler.max_blocks`） |
| `ui.blocks_compress_enabled` | 前端再压缩（可逐步废弃） |
| `ui.drag_click_guard_ms` | 拖拽点击防抖 |
| `ui.latency.show_sparkline` | 是否显示 latency |
| `ui.latency.default_expanded` | 默认展开图表 |
| `ui.latency.show_label` | 是否显示文字标签 |

Admin 文案区分：

- **Scheduler · Max blocks** → `scheduler.max_blocks`  
- **UI · Default max blocks** → `ui.default_max_blocks`  

---

## 6. 存储设计

### 6.1 `system_settings`（逻辑名）

建议沿用/收敛为单一文档型存储（可与现有 `app_config` 对齐）：

```text
app_config
  id = 1
  config JSONB = {
    "scheduler": { ... },
    "checkers": { ... },
    "time_windows": {
      "maintenance": { "enabled": true, "schedules": ["23:50-5:10"] },
      "dnd": { "enabled": true, "schedules": [...] }
    },
    "ui": { ... }
  }
  updated_at
  generation  -- 单调递增，供热更新探测
```

校验：Pydantic / JSON Schema 按 namespace；**未知键保留**（前向兼容），已知键严格。

### 6.2 通知表

保持现有规范化模型；不把整份 notifications 塞进 `app_config`。

### 6.3 Config Seed & Snapshot（原 Import/Export 重新定位）

运行期 **不以文件为 SSOT**。原「配置导入/导出」重新定义为：

| 能力 | 产品名 | 用途 |
|------|--------|------|
| **Snapshot Export** | 配置快照导出 | 从当前 DB 生成可下载快照，用于**备份、审阅、迁环境** |
| **Seed Import** | 种子导入 | **系统初始化**或**从快照恢复**；用户可选模式（见下） |

**不是：** 写回容器内固定路径、供进程 watch 的热更新通道。

#### 6.3.1 无 Seed 时的启动（必须先能跑）

若空库且未执行 Import：

1. **Code defaults** 提供系统运行所需的全部 L1/L2 合理默认值（interval、timespan、max_blocks、time_windows 关或安全默认、ui 默认等）。
2. `SettingsProvider` 用 defaults **物化一行** `app_config`（或等价），`generation = 1`。
3. 通知：允许零规则；不强制内置渠道（无密钥则不应伪造 URL）。
4. 系统可完整启动；Admin 可随后 **Import Seed 一次** 作为初始化，或手工改设置。

> 原则：**没有 seed 也能启动**；seed 只加速对齐某环境的偏好与通知图，不是开机硬依赖。

#### 6.3.2 Seed Import — 用户可选语义

| 模式 | 条件 / 行为 | 典型场景 |
|------|-------------|----------|
| **空库初始化** | DB 无配置或标记未初始化；写入快照全量 L1/L2 + 通知图 | 新部署第一次 |
| **合并（merge）** | 非空库允许；**只补缺失键/缺失通知资源**，不覆盖已有显式值 | 补齐新版本新增的默认键，保留现场改动 |
| **强制替换（replace）** | 需显式确认（UI 勾选 / CLI `--force`）；用快照**全量替换** L1/L2 与通知资源 | 灾难恢复、确认回到某次 Export |

共同规则：

- 写 DB 后 `generation++`，触发热加载。
- 渠道 URL 保留 `{{env:NAME}}`, **不把 env 真值写入 DB**。
- **永不**通过 Import 修改 L0 / L0-S。
- 非空库默认推荐 **merge**；replace 需高权限 + 审计日志。

#### 6.3.3 Snapshot Export — 备份与恢复链

```
日常运维改 DB
    → 定期或重大变更前：Export Snapshot（下载保存）
    → DB 损坏 / 误操作 / 新环境
    → Import（空库全量 或 replace）
    → 恢复到导出时刻的 L1/L2 + 通知结构
```

- 输出格式：YAML 或 JSON（便于人读与 diff）；可沿用旧文件名习惯，但语义是**快照**。
- 默认 **redact** 敏感片段；完整导出需更高权限。
- 恢复后仍依赖 **Env** 提供真实密钥；快照不能单独恢复凭证。

---

## 7. 配置与 Env 访问封装（强制）

### 7.0 目标态约束（避免与旧文件路径混淆）

运行期 **不再存在** `settings.yaml` / `config.json` 作为配置源，因此也 **不存在**「热读 settings.yaml / 按文件 mtime reload」：

| 旧行为（删除） | 新行为 |
|----------------|--------|
| 读磁盘 yaml，mtime 变化则 reload | **无此路径**；yaml 文件不是 SSOT |
| 业务 `os.getenv` | **仅**经 `EnvProvider` |
| 业务各自查表或读全局文件 Config | **仅**经 `SettingsProvider` |
| 前端以静态 `config.json` 为权威 | **仅**经 HTTP 公共配置 API |

**热更新含义（仅此一种）：** 写 DB → `generation++` → 进程内 Provider 从 **DB** 刷新内存快照 → 后续 `get()` 读到新值。

### 7.1 后端：`SettingsProvider` 与 API 的关系

**同一进程内单例（或 DI 作用域单例），后端业务与 HTTP handlers 共用；Provider 直接访问 DB，不通过 HTTP 调用本服务。**

```
┌──────────────────────────────────────────────────┐
│                 Backend 进程                      │
│  EnvProvider  ←── 进程环境变量                    │
│  SettingsProvider ←── SQL/session ──→ PostgreSQL │
│         ▲                    ▲                    │
│         │                    │                    │
│  watcher / checks /     API route handlers        │
│  notify_gate / …        (GET/PATCH settings 等)   │
└──────────────────────────────────────────────────┘
              ▲
              │ HTTPS（仅外部客户端）
         Frontend / Admin
```

| 调用方 | 如何取配置 |
|--------|------------|
| watcher、checker、notify、内部 service | `SettingsProvider.get(...)`（进程内） |
| 实现 `GET/PATCH /api/v1/config/*` 的 handler | **同一个** Provider / SettingsService；写库后 `reload_from_db()` |
| 前端浏览器 | **只**调 HTTP API；浏览器侧无 SettingsProvider |

禁止：API → `http://localhost/.../config` → 再进 API 的自调用循环。

多 worker：每进程一个 Provider，靠 DB `generation` 轮询或 LISTEN/NOTIFY 对齐；仍是 **各进程直连 DB**。

**职责（概念 API）：**

| 方法 | 行为 |
|------|------|
| `get(key, default=None)` | 点分键，如 `scheduler.interval` |
| `get_namespace("scheduler")` | 返回只读映射 |
| `reload_from_db()` | 读 DB，原子替换内存快照 |
| `subscribe(callback)` | generation 变更时可选通知 |

**进程内 effective 合并：**

```
code_defaults  ←覆盖—  DB(L1+L2 快照)
L0 meta：独立通道，DB 不可覆盖
L0-S：仅 EnvProvider，不进入 settings JSON
```

实现要点：

- 内存 **不可变快照** + 原子替换。
- 以 `generation` 判断是否需要 `reload_from_db`。
- 单测注入 fake Provider，不碰真实 env/DB。

### 7.2 后端：`EnvProvider`

**职责：**

| 方法 | 行为 |
|------|------|
| `get(name, default=None)` | 读环境变量 |
| `require(name)` | 缺失则启动失败或明确错误 |
| `render(template_string)` | 将 `{{env:NAME}}` 替换为值；未知占位策略：失败或留空并打日志（**不打真实 secret**） |

- 内部可缓存「是否存在」，**不缓存密钥值到日志**。
- 仅 Notification 发送路径、DB 连接初始化等基础设施使用。

### 7.3 前端：`AppConfig` / `RuntimeConfig` 模块

**职责：**

- 合并：`codeDefaults` ← `bootstrap?` ← `GET /api/meta` ← `GET /api/v1/config/public`（或 runtime）。
- 对外 `get(key)` / `getUi()` / `getSchedulerView()`，组件不直接 `fetch` 配置 URL。
- 可选：短轮询或依赖现有 intervals 接口附带 `config_generation`，变化则刷新。

---

## 8. 启动加载与热更新（通用模式）

### 8.1 后端启动序列

```
1. EnvProvider 初始化（读进程环境）
2. 建立 DB 连接（凭 EnvProvider）
3. SettingsProvider.load():
   - 若 app_config 为空 → 用 **code defaults** 物化一行（系统可运行，无 seed 硬依赖）
   - 否则读 DB → 内存快照
4. Meta 绑定构建期注入值（环境变量 VERSION 等或编译常量）
5. 启动调度器 / watcher（只依赖 Provider，不读文件）
6. （可选，运维主动）Admin / CLI：**Seed Import** 初始化或恢复
```

**空库 / 无 Seed 启动（已定）：**

- **Code defaults** 覆盖运行必需的 L1/L2；物化 DB 后热路径只读 Provider。
- **不**在启动时静默读取已废弃的 yaml 路径。
- 初始化与恢复：运维使用 **Seed Import**（空库全量 / merge / replace，用户可选）。
- 仓库可提供 `*.example` 快照供第一次 Import，非进程自动依赖。

### 8.2 热更新（L1/L2）

```
Admin PATCH
  → 校验 schema
  → 写 DB
  → generation = generation + 1
  → SettingsProvider.reload_from_db()
  → 通知订阅者（watcher 下一轮或立即 apply 安全字段）
```

| 字段类 | 生效时机 |
|--------|----------|
| interval | 下一轮调度周期调整 |
| time_windows | 下一次 check 门闸读取 |
| checkers.* | 下一次对应 checker 执行 |
| ui.* | 前端下次拉取或 generation 变化后刷新 |

**多实例：** 各实例短周期（如 ≤30s）比较 DB `generation`，或 LISTEN/NOTIFY；以 DB 为 SSOT。

**失败策略：** DB 短暂不可用时沿用内存快照；**禁止**自动用磁盘旧 YAML 覆盖 DB。

### 8.3 前端启动序列

```
1. RuntimeConfig 初始化 code defaults
2. 若存在 bootstrap.json → 仅合并 api_base_url
3. GET /api/meta → version 等展示
4. GET /api/v1/config/public → scheduler 只读切片 + ui.*
5. localStorage 覆盖个人展开状态等
6. 渲染
```

---

## 9. HTTP API（概念契约）

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/meta` | L0：version、build_time、production_mode |
| `GET` | `/api/v1/config/public` | 前端所需：scheduler 只读 + ui + 可选 generation |
| `GET` | `/api/v1/config/settings` | Admin：分 namespace 完整 L1/L2 |
| `PATCH` | `/api/v1/config/settings` | Admin：部分更新；bump generation |
| 现有 | `/api/v1/config/notifications*` 等 | 通知 CRUD；渠道 URL 允许 `{{env:}}` |
| `POST` | `/api/v1/config/export` | 生成快照下载（非写运行文件） |
| `POST` | `/api/v1/config/import` | 快照写入 DB |

鉴权：写操作仅 Admin；public/meta 可匿名或与现网一致。

---

## 10. Admin 信息架构

| 菜单 | 层 | 内容 |
|------|-----|------|
| System / About | L0 只读 | 版本、构建时间、模式 |
| Operations · Scheduler | L1 | interval、timespan、max_blocks、retention |
| Operations · Checkers | L1 | TLS、SSL ignore 等 |
| Operations · Time windows | L1 | maintenance / DND |
| Appearance | L2 | 全部 `ui.*` |
| Notifications | L1 表 | 模板、渠道、规则（现有增强） |
| Seed & Snapshot | 种子导入 / 快照导出 | 初始化、备份恢复；merge 或 replace 由用户选 |

---

## 11. 安全

1. L0-S 不进 DB 明文；不进 Export 默认输出。  
2. 渠道 URL 存占位符；UI 显示掩码。  
3. `production_mode` 不可通过 PATCH settings 修改。  
4. 日志：Env render 失败只记占位符名，不记值。  
5. 前端永不请求 Env 或密钥接口。

---

## 12. 迁移阶段

| 阶段 | 内容 |
|------|------|
| **M0** | 本文档 + key 清单 + Provider 接口定稿 |
| **M1** | 实现 EnvProvider + SettingsProvider；DB 为 L1 读写；删除文件型 Config/mtime 路径 |
| **M2** | 通知仅 DB；Seed Import（空库/merge/replace）与 Snapshot Export |
| **M3** | L2 ui 入 DB；废弃 config.json；前端 RuntimeConfig |
| **M4** | Meta API；去掉重复 version 源 |
| **M5** | 文档与 example 种子；删除运行期对三文件的依赖 |

回滚：DB 备份 + Export 快照；L0/L0-S 靠部署与 Env。

---

## 13. 测试要点

| 类型 | 用例 |
|------|------|
| 单元 | Provider 点分键、默认合并、DB 覆盖 code_defaults 但不覆盖 meta |
| 单元 | Env render：`{{env:X}}` 存在/缺失 |
| 集成 | PATCH settings → generation++ → get 读到新值 |
| 集成 | 空库 + code defaults 可启动；Import merge/replace |
| 前端 | 无 bootstrap 相对路径；有 bootstrap 跨域 base |
| 安全 | 响应中无密钥；Export redact |

---

## 14. 定稿摘要

| 决策 | 内容 |
|------|------|
| 旧三文件 | 运行期废弃 |
| Bootstrap | 可选、极瘦，仅 API 入口 |
| API Base | 优先同域相对路径 |
| max_age | 无全局配置；代码默认 0；实体字段 |
| max_blocks | `scheduler.*` vs `ui.default_max_blocks` |
| L2 | 仅 UI Preferences |
| Env | Compose 运行时注入；封装 EnvProvider |
| 配置 | 封装 SettingsProvider；启动加载 + generation 热更新 |
| 通知 | 现有表 + `{{env:}}` 占位 |
| 无 Seed 启动 | code defaults 物化 DB，系统可运行 |
| Seed Import | 用户可选：空库全量 / merge / replace |
| Snapshot Export | 备份与恢复；不写运行热读路径 |

**架构一句话：**  
构建决定身份（L0），编排 Env 决定秘密（L0-S），数据库决定运维与站点 UI 默认（L1/L2）；可选 bootstrap 只解决入口；旧 YAML/JSON 不再充当运行期多头真相。

---



---

## 16. 后端配置管理升级（实现细节）

对照现状：`app/core/config.py` 的文件型 `Config`（mtime 热载 `settings.yaml`）、`services/config.py`、`config_importer` / `config_exporter`，以及仓库根目录 `.env.example` / `compose.yml.example`。

### 16.1 现状 → 目标映射

| 现状 | 目标 |
|------|------|
| `Config` 单例读 yaml + mtime（**旧路径，删除**） | **`SettingsProvider`**：SSOT = DB；写库后按 **`generation`** 刷新内存；与 API **同进程共用**，不经 HTTP 自调 |
| `cfg.get("interval")` 等散布在 watcher / checker / services | 一律 `settings.get("scheduler.interval")` 等点分键 |
| `os.getenv` / 隐式环境依赖 | **`EnvProvider`**：`get` / `require` / `render("{{env:NAME}}")` |
| `config_importer` 写 DB 且绑定仓库 yaml 路径 | **Seed Import**：上传/CLI 快照；模式 empty \| merge \| replace |
| `config_exporter` 写回 `backend/config/*.yaml` | **Snapshot Export**：生成**下载流**或 CLI stdout；不写运行热读路径 |
| Compose volume `./backend/config:/app/config` | **可去掉运行依赖**；仅保留 logs 等；配置不再靠该卷 |
| Compose `env_file: .env` | **保留并强化**；与 `.env.example` 对齐为 L0-S 权威入口 |

### 16.2 模块与职责（建议包结构）

```
app/core/
  env_provider.py      # EnvProvider
  settings_provider.py # SettingsProvider + code_defaults
  meta.py              # L0 version/build_time/production_mode 解析
app/services/
  settings_service.py  # Admin 读写、校验、generation++
  seed_snapshot.py     # Import/Export 快照（取代 config_importer/exporter 的运行语义）
app/api/v1/
  meta.py              # GET /api/meta
  settings.py          # GET/PATCH public + admin settings
  # 现有 config notifications 路由保留，渠道 URL 走 EnvProvider.render
```

**废弃（运行路径）：**

- 任何以磁盘 yaml 为 SSOT 的读写、mtime 轮询、「热读配置文件」。
- 启动时用 yaml 覆盖 DB。
- API 通过 HTTP 回调本进程取配置。

**保留（可选工具）：**

- 将旧 yaml 转为快照格式的一次性迁移脚本（离线）。

### 16.3 EnvProvider（与 `.env.example` 对齐）

| 环境变量 | 用途 | 调用方 |
|----------|------|--------|
| `PRODUCTION_MODE` | L0 模式；进 meta | meta / 日志 |
| `APP_VERSION` / `BUILD_TIME` | 可选 L0；缺省用构建常量 | meta |
| `TZ` | 时区 | 调度、展示格式化 |
| `PG_*` / `DATABASE_URL` | DB 连接 | `database.py` 只通过 EnvProvider |
| `BARK_*`、`MQTT_*` | 通知占位符 | 发送前 `render(channel.url)` |
| `GITHUB_TOKEN` | 出站 API | 相应 checker |
| `LOG_*` | 日志 | logging 初始化 |
| `API_PORT` / `WEB_PORT` | **仅 Compose 映射**；应用内监听仍由容器 CMD 决定 | 编排，非业务 get |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | 出站代理 | 标准环境；可由 EnvProvider 暴露只读视图 |

**规则：**

1. 业务/checker **禁止** `os.getenv`；测试注入 fake `EnvProvider`。
2. `require("PG_HOST")` 等缺失时 **启动失败**（fail fast）。
3. `render`：`{{env:BARK_DEVICE_KEY}}` → 值；缺失策略：记录占位符名、不打密钥、该次发送失败。
4. **不把** Env 内容写入 `app_config` JSON。

### 16.4 SettingsProvider 与 code defaults

**Code defaults（无 seed 也能跑）最小集示例：**

```text
scheduler.interval = 120
scheduler.timespan_hours = 6
scheduler.max_blocks = 72
scheduler.history_retention_hours = 168
checkers.content_checker.http_ignore_ssl = false
checkers.tls.enabled = true
checkers.tls.default_warn_days = 14
checkers.tls.default_critical_days = 3
time_windows.maintenance.enabled = false
time_windows.maintenance.schedules = []
time_windows.dnd.enabled = false
time_windows.dnd.schedules = []
ui.* = 与现网前端合理默认一致（主题名、mode 开关等）
```

**加载：**

1. 读 DB `app_config`；若无行 → 写入 defaults，`generation=1`。
2. 内存保存 **不可变快照** dict + `generation`。
3. `get("scheduler.interval")` 只读快照；不命中则回落 code defaults（防御）。

**热更新：**

1. Admin/Seed 写库成功 → `generation += 1`。
2. `reload_from_db()` 或后台每 N 秒比较 `generation`（多实例）。
3. 替换快照（锁或 atomic ref）；watcher **下一轮**读新 interval；time_windows **下一次** check 门闸生效。

**替换现有文件型 `Config.reload`：** 目标态删除 mtime/文件热载；热更新只来自 DB `generation` + `reload_from_db()`。迁移期若暂留旧类，默认关闭文件路径，避免双源。

### 16.5 调用点改造清单（后端）

| 区域 | 改造 |
|------|------|
| `app/db/database.py` | 连接串仅来自 EnvProvider |
| `app/services/watcher.py` / `tasks/watcher_task.py` | interval、维护/DND 来自 SettingsProvider |
| `app/checks/*` | `checkers.*`、代理相关经 Provider；禁止读全局 Config 文件 |
| `app/services/notify_gate.py` / notifications | 窗与开关来自 SettingsProvider；URL `EnvProvider.render` |
| `app/services/config.py`（intervals API） | 读 SettingsProvider + 运行态 in_maintenance/in_dnd |
| `app/api/v1/config.py` | 拆分：settings PATCH、public GET、seed/snapshot；importer/exporter 改语义 |
| `app/core/scheduler.py` | 若仍读配置，改 Provider |
| 日志初始化 | `LOG_*` 经 EnvProvider |

### 16.6 Seed / Snapshot 后端 API 与 CLI

| 接口 | 行为 |
|------|------|
| `POST /api/v1/config/seed/import?mode=empty\|merge\|replace` | body = 快照；empty 仅空库；replace 需权限 |
| `GET /api/v1/config/seed/export?redact=true` | 下载快照 |
| CLI `python -m app.tools.seed_import --mode merge path.yaml` | 离线/容器 one-shot |

实现注意：与现有 `config_importer.py` / `config_exporter.py` **可复用解析逻辑**，但：

- 去掉写死的 `backend/config/settings.yaml` 路径副作用；
- Export 不再 `Path.write_text` 到运行目录（除非 CLI 显式 `-o`）；
- Import 三模式与 `generation++`。

### 16.7 Compose / 部署改动要点

**`compose.yml.example` 建议：**

```yaml
services:
  app:
    env_file: [.env]
    ports:
      - "${API_PORT:-8087}:8000"
    volumes:
      - ./backend/logs:/app/logs
      # 移除：./backend/config:/app/config   # 不再作为 SSOT
  web:
    env_file: [.env]   # 仅若需要 WEB_PORT 等；业务配置不靠 env 灌前端
    ports:
      - "${WEB_PORT:-8088}:80"
```

- 构建 args 里的 `HTTP_PROXY` 仅构建期；运行期代理靠容器 env（与 `.env.example` 一致）。
- Web 静态资源 **不** 再依赖镜像内完整 `config.json`；同域反代优先。

### 16.8 兼容与迁移顺序（后端）

1. 实现 EnvProvider + SettingsProvider（并行，旧 Config 仍可用）。
2. 切换 database / intervals / watcher 到 Provider。
3. DB 为 SSOT；删除文件型 Config；热更新仅 generation + reload_from_db。
4. Importer/Exporter → Seed/Snapshot API。
5. 去掉 Compose config 卷；文档改用 `.env.example` + Admin。
6. 删除或降级 `app/core/config.py` 文件型实现，避免双源。

### 16.9 后端测试清单（补充）

| 用例 | 期望 |
|------|------|
| 无 app_config 行启动 | defaults 物化，interval 可读 |
| PATCH scheduler.interval | generation+1，get 立即或下一轮新值 |
| channel URL 含 `{{env:BARK_DEVICE_KEY}}` | render 后发送；缺 env 失败且日志无密钥 |
| Seed import merge | 不覆盖已有 interval，补上新键 |
| Seed import replace | 覆盖为快照；需 force |
| 无磁盘 yaml、仅 defaults+DB | 启动成功；get 与 PATCH 共用同一 Provider |

---

### 16.10 落地必改清单（防遗漏）

目标态：**无任何运行期读 `settings.yaml` / `notifications.yaml`**；业务禁止直接 `os.getenv`。下列为当前代码库中的已知消费点，实现时逐项勾选。

#### A. 文件型配置 / 旧 `Config` 单例

| 位置 | 现状 | 改为 |
|------|------|------|
| `app/core/config.py` | yaml + mtime 单例 | 删除或降级；由 **SettingsProvider** 取代 |
| `app/main.py` | `cfg = Config()`；`interval` / `version` | SettingsProvider + Meta（L0） |
| `app/api/v1/health.py` | `cfg.get("interval")` | SettingsProvider |
| `app/api/v1/config.py` | `DEFAULT_SETTINGS_PATH`；import 绑 yaml 路径 | Seed/Snapshot API；无固定运行路径 |
| `app/services/config.py` | `get_check_intervals` 读 cfg | SettingsProvider + 运行态窗 |
| `app/services/entity.py` | `cfg.get` 类参数 | SettingsProvider |
| `app/services/ingest.py` | `history_retention_hours` | SettingsProvider `scheduler.*` |
| `app/services/notify_gate.py` | `notifications.enabled` 等 | SettingsProvider（若保留该键）/ 门闸逻辑 |
| `app/tasks/watcher_task.py` | `cfg.get("interval")` | SettingsProvider |
| `app/core/scheduler.py` | `get_maintenance` / `get_do_not_disturb` | SettingsProvider **或** TimeWindow 查询封装（与表模型一致） |
| `app/checks/base.py` | `cfg.get("urls")` 补充 DB | **删除 yaml urls 补充**；仅 DB targets |
| `app/checks/http.py` | `cfg.get_checkers()` | SettingsProvider `checkers.*` |
| `app/checks/criteria_util.py` | `get_checkers()` | SettingsProvider |
| `app/checks/tls_cert.py` | `checkers.tls.*` | SettingsProvider |

#### B. Apprise / 通知链路（高优先级，易漏）

| 位置 | 现状 | 改为 |
|------|------|------|
| `app/core/notifications/notification_config.py` | **读/写 `notifications.yaml`**；`Config()` | **废弃文件 load/save**；配置来自 **DB 通知表**（启动或 generation 变更时加载到内存视图） |
| `app/services/watcher.py` | `NotificationConfigManager("/app/config/notifications.yaml")` | 注入基于 DB 的通知配置源；**禁止**硬编码 yaml 路径 |
| `app/core/notifications/manager.py` | 模板名发送 | 模板/渠道来自 DB；多模板 M2M |
| `app/core/notifications/apprise.py` | 按 URL 投递 | URL 发送前 **`EnvProvider.render`**（`{{env:}}`） |
| `app/core/notifications/template.py` / `context.py` | 渲染变量 | 可保留；meta 变量来自 L0 Meta，非 yaml |
| `app/services/notification.py` | **`os.environ.get("BARK_*")` 直读** | **EnvProvider**；逐步收敛到渠道表 + render，避免第二套 Bark 硬编码 |
| `app/services/config_importer.py` / `config_exporter.py` | 固定 yaml 路径读写 | Seed Import / Snapshot Export（下载/上传），不写运行热路径 |
| `app/services/notifications_yaml_io.py` | yaml 序列化 | **仅**作快照格式编解码，不作为运行 SSOT |

Checker 内 TODO（`change_detection` / `content_checker` 等）若仍走旧通知入口，一并切到 **NotificationManager + DB 配置**，避免半套 yaml、半套 DB。

#### C. Env 直读

| 位置 | 现状 | 改为 |
|------|------|------|
| `app/services/notification.py` | `os.environ.get` | EnvProvider |
| `app/db/database.py`（及同类） | 若直接读 `PG_*` / URL | EnvProvider.require |
| 日志初始化 | `LOG_*` | EnvProvider |
| 任何 `os.getenv` / `os.environ` | 全库检索清零业务路径 | 仅 EnvProvider 实现内部可碰 environ |

#### D. 验收检索（合并前必跑）

```bash
# 不应再出现运行期依赖（测试/快照工具除外）
rg -n "settings\.yaml|notifications\.yaml|/app/config" app/
rg -n "os\.environ|os\.getenv" app/   # 仅允许 env_provider.py 等封装内
rg -n "from app\.core\.config import Config|Config\(\)" app/
rg -n "yaml\.safe_load|yaml\.safe_dump" app/  # 仅 seed_snapshot / 离线工具
```

#### E. 原则（写进 code review）

1. **读运行配置 = SettingsProvider 或通知 DB 仓储**，不是文件。  
2. **读密钥/连接 = EnvProvider**，不是 `os.environ`。  
3. **Apprise 只负责投递**；URL 列表与开关来自 DB，渲染占位符来自 EnvProvider。  
4. **热更新 = DB generation → 内存刷新**，不是 mtime 读盘。



---

## 17. 落地计划（分任务 · 优先级）

> 进度勾选见 **[CONFIG_UPGRADE_TASKS.md](./CONFIG_UPGRADE_TASKS.md)**。

依据本文档前述决策，按 **可独立交付、低风险先做** 拆分。建议严格按 P0 → P7 顺序；同级内可并行的已标明。

### 17.1 总原则

1. **先读后写**：先让运行路径走 Provider/DB，再改 Admin UI。
2. **先后端后前端**：前端在 public/meta API 稳定后再切。
3. **通知与调度可并行**：通知 DB 化与 SettingsProvider 在 P0 完成后可两条线推进。
4. **Seed 靠后**：系统靠 code defaults 能跑后，再做 Import/Export 重定位。
5. **localStorage 沿用**：个人展开/排序等不与本计划冲突，P6 仅保留为覆盖层。

### 17.2 P0 — 地基（阻塞后续）

| ID | 任务 | 产出 | 依赖 |
|----|------|------|------|
| **P0.1** | **EnvProvider** | `get` / `require` / `render("{{env:}}")`；单测；业务禁止直读 environ | — |
| **P0.2** | **DB 模型** | `system_settings`（或选定 KV）+ `time_windows` + **`config_generation`**；迁移脚本 | — |
| **P0.3** | **Code defaults** | 全量 L1/L2 默认字典；空库物化 | P0.2 |
| **P0.4** | **SettingsProvider** | 读 DB → 内存快照；`get` / `reload_from_db`；与 API **同进程 DI、直连 DB** | P0.2, P0.3 |
| **P0.5** | **Meta（L0）** | version / build_time / production_mode；`GET /api/meta` | P0.1 可选 |

**完成标准：** 无 yaml 也能启动；`SettingsProvider.get("scheduler.interval")` 有值；Env 经封装可读。

### 17.3 P1 — 切换运行读路径（去文件 SSOT）

| ID | 任务 | 说明 |
|----|------|------|
| **P1.1** | 替换 `Config()` 调用点 | `main` / `health` / `watcher_task` / `services/config` / `entity` / `ingest` / `notify_gate` / `scheduler` |
| **P1.2** | Checkers | `http` / `tls_cert` / `criteria_util` 等改 SettingsProvider；**删除 `cfg.get("urls")`**（仅 entity_id / DB targets） |
| **P1.3** | Time windows 运行态 | maintenance / DND 读 `time_windows`（或 Provider 封装） |
| **P1.4** | 数据库连接 | 仅经 EnvProvider |
| **P1.5** | 下线文件型 `Config` | 删除 mtime/yaml 热载；Compose 去掉 config 卷依赖 |

**完成标准：** 业务路径无 `settings.yaml` / 文件型 `Config()`；watcher 仅靠 DB+env。

### 17.4 P2 — 通知链路（Apprise，易漏）

| ID | 任务 | 说明 |
|----|------|------|
| **P2.1** | 通知配置源改 DB | 废弃 yaml `NotificationConfigManager` |
| **P2.2** | `watcher` 注入 | 去掉 `/app/config/notifications.yaml` |
| **P2.3** | Apprise 发送前 | URL **`EnvProvider.render`** |
| **P2.4** | `services/notification.py` | 去掉 `os.environ` 直读；与渠道表收敛 |
| **P2.5** | Checker 旧通知入口 | 统一 NotificationManager + DB |

**完成标准：** 无 yaml 按 DB 规则发送；缺 env 可观测、不泄漏密钥。

### 17.5 P3 — 写路径 API（Admin 后端）

| ID | 任务 | 说明 |
|----|------|------|
| **P3.1** | `GET/PATCH .../config/settings` | namespace：scheduler / checkers / ui |
| **P3.2** | Time windows CRUD API | kind=maintenance \| dnd |
| **P3.3** | `GET .../config/public` | 前端只读切片 + `generation` |
| **P3.4** | 写后热更 | PATCH/Seed → generation++ → `reload_from_db()` |
| **P3.5** | 通知 CRUD | 保持；URL 允许 `{{env:}}` |

**完成标准：** 不碰文件即可改间隔/窗口/UI 默认并热生效。

### 17.6 P4 — Seed & Snapshot

| ID | 任务 | 说明 |
|----|------|------|
| **P4.1** | Snapshot Export | 下载快照；默认 redact |
| **P4.2** | Seed Import | **empty / merge / replace**（用户可选） |
| **P4.3** | 改造 importer/exporter | 无运行热路径副作用 |
| **P4.4** | CLI（可选） | 新环境 one-shot import |

**完成标准：** defaults 可启动 → Import 初始化；Export 可恢复。

### 17.7 P5 — Admin UI

| ID | 任务 | 说明 |
|----|------|------|
| **P5.1** | Settings 五 Tab | 调度 / 检测器 / 维护 / 免打扰 / 前端展示 |
| **P5.2** | 主题 | light/dark 下拉 + `default_theme` |
| **P5.3** | max_blocks 文案区分 | scheduler vs ui |
| **P5.4** | Seed & Snapshot 入口 | 原 import/export 改名与模式 |
| **P5.5** | 通知 UI | 小改 `{{env:}}` 提示；不重做 CRUD |
| **P5.6** | L0 只读 | version / build_time / mode |

**完成标准：** 运维可在 UI 完成日常配置。

### 17.8 P6 — 前端运行时

| ID | 任务 | 说明 |
|----|------|------|
| **P6.1** | RuntimeConfig 模块 | defaults ← bootstrap? ← meta ← public API |
| **P6.2** | 废弃 config.json 权威 | 同域相对路径优先；可选瘦 bootstrap |
| **P6.3** | localStorage | **保留**个人覆盖 |
| **P6.4** | generation 刷新（可选） | 变化则重拉 ui |

**完成标准：** 前端不依赖整包 config.json。

### 17.9 P7 — 收尾

| ID | 任务 |
|----|------|
| **P7.1** | 全库检索验收（§16.10.D） |
| **P7.2** | 更新 .env.example / compose example / 运维文档 |
| **P7.3** | 仓库仅留 example 快照，无运行期三文件依赖 |
| **P7.4** | 回归：watcher、DND/维护、通知、Admin、Seed |

### 17.10 优先级总览与迭代切片

```
P0 地基          ████ 必须先做
P1 读路径切换    ████ 去 yaml SSOT
P2 通知/Apprise  ████ 与 P1 可部分并行（P0 后）
P3 写 API        ███
P4 Seed/Snapshot ███
P5 Admin UI      ██   依赖 P3
P6 前端 Runtime  ██   依赖 P3.3 / meta
P7 收尾          █
```

| 迭代 | 包含 | 可验证结果 |
|------|------|------------|
| **S1** | P0 | Provider 单测；空库启动 |
| **S2** | P1（含删 urls） | 无 config 卷跑通 check |
| **S3** | P2 | env 占位发送通知 |
| **S4** | P3 | PATCH interval 热生效 |
| **S5** | P4 | export → import 恢复 |
| **S6** | P5 + P6 | Admin + 仪表盘无 config.json |
| **S7** | P7 | 清单关闭 |

### 17.11 明确延后 / 不做

- 用户云端个人偏好（L3）
- 编译期写死 `api_base_url`（优先相对路径）
- 全局 `default_max_age_minutes` 配置项
- yaml 与 DB 双 SSOT 长期并存
- `cfg.get("urls")` 任何兼容分支（已废弃，仅 entity_id）


## 15. 文档修订记录

| 日期 | 说明 |
|------|------|
| 2026-08-13 | 初版定稿：综合分层、字段清单、废弃三文件、bootstrap、Provider 与热更新 |
| 2026-08-13 | Seed & Snapshot：无 seed 用 defaults 启动；Import 支持空库/merge/replace；Export 作备份恢复 |

