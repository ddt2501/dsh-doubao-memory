# Phase 服务 —— 四个自动化的静默运行

> 2026-11-18 用户两次质疑之后重做的调度层。
>
> 原来：DSH `schedule` 服务 + `target: 'new'` ⇒ **每次触发开一个新会话**。
> 现在：插件自带调度器 + `dsh --profile headless` 子进程 ⇒ **不开会话、不弹审批**。

## 1. 为什么重做

用户 2026-11-18 原话：

> 「自动化任务 **需要审批就很怪**，**需要开启会话运行也很怪**，有没有别的静默运行办法」

> 「不要弄 windows 计划任务，毕竟是插件，跟 dsh 生态要兼容，模块化，方便 git 和开源复用。
>   在 headless 基础上再想方案。**静默运行的同时还需要可审计**。用后端服务怎么样」

旧方案的三个问题：

| 问题 | 后果 |
|---|---|
| 每次触发开新会话 | 会话列表被污染；界面上多出四个"没人说过话的会话" |
| 新会话拿默认权限（`workspace-write` + `ask`） | **无人值守时卡在审批弹窗**（2026-11-18 凌晨 4:00 的 ingest 就卡了，用户 19:28 才发现） |
| 依赖 DSH 的 `schedule` 服务 | 插件被禁用/卸载时任务会被清掉（当天就发生过：4 个任务全没了） |

## 2. 怎么做的

```
dsh-doubao-memory 插件 mount
  └─ mountPhaseService()
       ├─ 从 RUNTIME/manas-system/REGISTRY.json 读 phase 定义（唯一真相源）
       ├─ setInterval 每 60 秒检查一次
       │    └─ duePhases(): cron 匹配 && 今天没跑过
       └─ 到期 → spawn `node <dsh-bin> --profile headless`
                    --permission-mode <cfg.permissionMode>（默认 workspace-write）
                    --approval-policy never
                    <从 RUNTIME/prompts/<phase>.md 展开的任务>
                 ├─ env 白名单：PATH/DSH_HOME/TEMP… + provider `*_API_KEY`（不继承整包 process.env）
                 ├─ cwd 默认 dataRoot；非 danger-full-access 时越界 cwd 收敛到 dataRoot
                 ├─ 超时（默认 30 分钟）到点 kill
                 └─ spawn 前先把**任务正文**落盘 → phase-logs/<phase>-<date>.task.txt
                 └─ stdout/stderr → phase-logs/<phase>-<date>.ndjson
                 └─ 退出 → 写 phase-runs.json + phase-state.json
```

### 2.1 为什么是 headless 子进程

`dsh --profile headless` 是 DSH 官方的**一次性 agent 运行器**，官方描述：

> a direct core Agent/Session runner over dsh-base with **no Host, HTTP, or browser layer** —
> opens no ports and leaves nothing running behind

⇒ 行为跟会话里一致，但没有窗口、没有 HTTP 层、跑完即退。

**为什么不进程内跑 agent**：需要一个完整的 agent 栈（session / context / tools /
prompt 组装），等于重造 DSH 核心。子进程还额外获得**崩溃隔离**。

### 2.2 为什么不用 `ctx.jobs`

`ctx.jobs.start()` 要求 `servesOwner(owner)` 成立
（`dsh-jobs-local/lib/index.js:553`）：

> The global layer holds every controller attached from an unscoped context —
> a host composition's own controls — and therefore serves every owner

而 **job controller 由 agent 侧的 `dsh-tool-jobs` 提供**，插件所在的 host scope 没有
⇒ 直接调会抛 `background jobs unavailable: no job controller serves this agent`。

⇒ 插件自己跑。代价：DSH 的 Jobs 面板看不到实时进度（用 `phase-runs.json` 代替）。

## 3. 可审计（四层）

| 层 | 位置 | 看什么 |
|---|---|---|
| **历史** | `RUNTIME/state/phase-runs.json` | 时间 / 耗时 / **退出码** / 错误（可 git diff） |
| **投递正文** | `RUNTIME/state/phase-logs/<phase>-<date>.task.txt` | spawn 前落盘的**任务正文**（LLM 到底收到了什么；截断/路径错指第一次可复盘） |
| **全量输出** | `RUNTIME/state/phase-logs/<phase>-<date>.ndjson` | 完整输出流，逐行复盘 |
| **事件** | `RUNTIME/state/doubao-memory.log` 的 `phase-start` / `phase-done` / `phase-task-snapshot` | 调度决策 |

> 任务正文从哪里来：`RUNTIME/prompts/<phase>.md` 里 `<!--TASK:BEGIN-->` 与
> `<!--TASK:END-->` 之间的正文（哨兵在围栏外面；正文里的嵌套围栏原样保留）。
> 2026-11-28 之前按"第一个 ``` 围栏对"取，会被内层围栏提前截断，已修（F1）。

### 3.1 时间基与文件名切换（item7 · 2026-11-28 · 结构审计 §6）

全插件统一两条规矩（实现见 `lib/core/time.js`）：

| 口径 | 用什么 | 哪些产物 |
|---|---|---|
| **机器瞬时** | UTC（ISO 8601 带 `Z`） | `phase-runs.at`、`phase-state.lastRunAt`、NDJSON 的 `at`、诊断日志、触发头 `{ISO}` |
| **人类日历** | 宿主本地 + 偏移 | `phase-logs` 文件名、NDJSON 的 `localDate` 字段、RAW 日报名、manas cycle 名、`08-LOGS` 墙钟、`{TODAY}` |

**文件名切换（断历史关联，须知）**：

- **2026-11-28（item7）之前**：`phase-logs/<phase>-<date>.ndjson` / `.task.txt` 的 `<date>` 是
  **UTC 日期**。本地 11-28 04:00 跑的 ingest，UTC 还是 11-27 20:00 ⇒ 落进 `ingest-2026-11-27.ndjson`，
  而 RAW 日报 / `08-LOGS` / cron 都用本地日 ⇒ **跨文件复盘差一天**。
- **2026-11-28（item7）起**：`<date>` 改为**宿主本地日**（`localDate(startedAt)`），与 cron / `08-LOGS` /
  RAW / manas cycle 对齐。NDJSON 内 `at` 仍是 UTC 瞬时，另加 `localDate` 字段（人类日历口径）。
- ⚠️ **切换日之前的历史文件名是 UTC 日期，之后是本地日**——跨切换日复盘时，同一本地日的输出可能
  分散在两个文件名里（切换前那个 UTC 日名 + 切换后那个本地日名）。不做双写/不改名历史文件（保留原样可审计）。

**cron 尊重 `time_zone`**：触发判定按 REGISTRY 各 phase 的 `time_zone` 墙钟（`core/time.js` 的
`Intl` 换算），不再忽略它。缺省（无 `time_zone`）= 宿主 TZ，与旧版 `getHours()/getDate()` 等价。
mount 时日志 `phase-timebase` 声明宿主 TZ 与各 phase 的 `time_zone`；不一致记 `phase-tz-mismatch` warning
（触发仍按 `time_zone` 正确，但文件名/日历命名用宿主本地，跨 TZ 复盘可能差一天）。

**reflect 节流上宿主**：REGISTRY reflect 加 `minIntervalDays:5`。`duePhases` 按 manas cycle 目录
（`<dataRoot>/RUNTIME/manas-system/data/manas`）最新 `.json` 文件日期（或 `lastRunAt` 本地日）判
"距上次几天"，不到 5 天**不 spawn**，审计记 `{skipped:true, reason:'throttle-5d'}` 且**不刷 `lastRunAt`**
（每个 `dueAt` 只记一次，防每分钟刷屏）。prompt 里的节流检查保留作兜底。⇒ 省 token + 审计 truthful。

`phase-runs.json` 的一条记录：

```json
{
  "at": "2026-11-19T04:00:00.000Z",
  "phase": "ingest",
  "title": "助手·Daily Ingest",
  "trigger": "cron",
  "durationMs": 115600,
  "exitCode": 0,
  "error": null,
  "ok": true
}
```

**为什么退出码最重要**：`跑了` 和 `跑成了` 是两件事。旧方案用会话跑，
界面上只能看到"有这条会话"，看不到成功没有 ⇒ **失败了也像成功**。

## 4. 配置

极简——phase 定义全在 `REGISTRY.json` 里，配置只管开关和路径：

```yaml
- id: doubao-memory
  config:
    phases:
      enabled: true
      # dsh 的入口脚本（headless 模式的 bin.js）
      dshBin: '<npx 缓存>/node_modules/@deepseek-ai/dsh/lib/bin.js'
      # node 可执行文件；留空则从 PATH 找
      nodeExe: 'D:\tools\nodejs\node.exe'
      # 跑 phase 的工作目录；留空 = dataRoot（人格实例目录）
      # ⚠️ 2026-11-28 起默认权限是 workspace-write：非 danger-full-access 档下，
      #    配了 dataRoot/临时目录之外的 cwd 会被收敛到 dataRoot（否则沙箱拒绝写 {DATA}）。
      cwd: ''                            # 默认 dataRoot
      headlessProfile: headless          # 默认
      permissionMode: workspace-write    # 默认（沙箱只允许写 cwd = dataRoot）
      # 跨目录写（如别的项目）才显式放开；无人值守的 LLM 子进程不建议：
      # permissionMode: danger-full-access
      timeoutMs: 1800000                 # 默认 30 分钟；到点 kill 并记失败退避
      # C2 宿主内管线（默认 false 灰度）：开 ⇒ lint/wiki/ingest/reflect 走宿主内代码编排+裸 LLM，
      # 不 spawn headless 子进程、不弹 session、不落会话记录。关 ⇒ 四者仍走 headless（行为零变化）。
      inHost: false
      # 可选：逐 phase 覆盖 inHost（缺省跟随全局；只灰度其中一两个时用）
      # lintInHost: true
      # wikiInHost: false
      # ingestInHost: true
      # reflectInHost: false
      list: []                           # 追加/覆盖 REGISTRY 里的 phase
```

### 4.1 怎么找 `dshBin`

DSH 是 Electron 应用，`dsh` 通常不在 PATH。它在 npx 缓存里：

```powershell
Get-ChildItem "$env:LOCALAPPDATA\npm-cache\_npx" -Recurse -Depth 3 -Filter "bin.js" -EA SilentlyContinue |
  Where-Object { $_.FullName -match '@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js' } |
  Select-Object -First 1 -ExpandProperty FullName
```

或者从正在运行的 DSH 进程环境里读 `DSH_INSTALL_DIR`。

### 4.2 `nodeExe` 为什么必须单独配

⚠️ **不能用 `process.execPath`**：插件跑在 DSH 的 Electron 进程里，
`process.execPath` 是 `DeepSeek Harness.exe`（GUI 程序），不是 node
⇒ spawn 它会当 GUI 启动，直接失败（实测退出码空、0 秒）。

`ELECTRON_RUN_AS_NODE=1` + asar 内的 bin.js 也走不通（实测）。

### 4.3 C2 宿主内管线开关（inHost / 逐 phase 覆盖）

**是什么**：把 lint / wiki / ingest / reflect 从"spawn headless 子进程、LLM 带工具照 prompt 跑"
改成"**宿主内代码确定性编排 + 裸 `ctx.llm` 只做判断/摘要**"（`lib/lint/`、`lib/wiki/`、
`lib/ingest/`、`lib/reflect/`，设计见 `docs/DESIGN-C2-inhost-pipeline.md`）。
宿主内写数据不经沙箱 grantWrite 传播，不弹 session；**也不落会话记录**——旧 headless 路径
每次触发都会持久化一条会话（桌面会话列表每天 04:00 ingest / 00:00 reflect 各多一个空会话窗口）。
调度/审计/串行/退避仍复用 phase 服务。

| 配置 | 作用 | 默认 |
|---|---|---|
| `phases.inHost` | **全局默认**：lint/wiki/ingest/reflect 都走宿主内 | `false`（headless，行为零变化） |
| `phases.lintInHost` | 只覆盖 lint（缺省 ⇒ 跟随 `phases.inHost`） | 不设（跟随全局） |
| `phases.wikiInHost` | 只覆盖 wiki（缺省 ⇒ 跟随 `phases.inHost`） | 不设（跟随全局） |
| `phases.ingestInHost` | 只覆盖 ingest（缺省 ⇒ 跟随 `phases.inHost`） | 不设（跟随全局） |
| `phases.reflectInHost` | 只覆盖 reflect（缺省 ⇒ 跟随 `phases.inHost`） | 不设（跟随全局） |

五个开关都可选、volatile（设置页改了立即生效，现读）。解析规则：
`*InHost` 显式 true/false ⇒ 覆盖；缺省 ⇒ 跟随 `inHost`。

**灰度建议**：先 `inHost: true` + `wikiInHost: false` 只切 lint 观察一轮；稳定后再放开 wiki；
ingest/reflect 可单独用 `ingestInHost`/`reflectInHost` 灰度。
**回退**（任选其一，都保留 headless）：
- `phases.inHost: false`（并删掉 per-phase 覆盖）⇒ 四个 phase 全部回 headless；
- 只想回退一个：把对应 `*InHost` 设 `false`，其它保持开启。

in-host 的跳过口径（`already-today` 记成功；`no-llm`/`no-candidates`/`vault-missing`/
`missing-paths`/`no-session-source`/`session-read-failed`/`missing-materials`/`throttle-5d`/
`disabled`/`instance-lock-not-owner`/`already-running` 记 `skipped:true` 且**不刷 `lastRunAt`**，
条件恢复后下一拍补跑）。失败 `reject` ⇒ 审计 `ok:false` + 退避。**in-host ingest 成功也会确定性
触发每日 RAW 事实安全网**（与 headless `code===0` 同口径）。详见 `lib/phases/service.js` 的
`startInHostPhase`。

## 5. 跟旧 schedule 的关系

`phases.enabled: true` 时：

1. **跳过** `mountMemorySystem` 的 schedule 注册
2. **立即清理**之前注册过的 4 个 schedule（日志 `schedule-cleanup-on-switch`）

⇒ 两条路不会同时跑（否则跑两遍，浪费 token + 重复写文件）。

想回退：`phases.enabled: false` ⇒ 恢复用 DSH schedule（会重新注册 4 个任务）。

## 6. 实测数据（2026-11-18）

| 测试 | 耗时 | 结果 |
|---|---|---|
| headless 简单任务 | 3.7 秒 | 退出码 0 |
| headless 写文件 | 4.2 秒 | 文件真写入 |
| headless 完整 ingest | 115.6 秒 | `Ingest done · 2026-11-17 · 2 topics · 14 moments · 5 new preferences · 4 corrections` |
| **插件调度器跑 probe phase** | 5.3 秒 | `exitCode: 0, ok: true`，审计自动落盘 |

## 7. 可靠性：休眠 / 断电 / 断网 / DSH 关闭

| 场景 | 影响 | 应对 | 状态 |
|---|---|---|---|
| **DSH 关闭** | 插件不加载 ⇒ 调度器不存在 ⇒ phase 不跑 | 再开 DSH ⇒ mount 后 5 秒检查 ⇒ `lastDueAt` 发现"该跑没跑" ⇒ **补跑最近一次** | ✅ |
| **电脑休眠** | 进程冻结，timer 不走 | 唤醒后 setInterval 立即补一次回调（≤60 秒内）⇒ 同样靠补偿触发 | ✅ |
| **断网** | headless 调模型失败 ⇒ 退出码非 0 | 失败退避 1→2→4→8…封顶 60 分钟，网络恢复后自动成功 | ✅ |
| **断电 / 强杀** | `done()` 不执行 ⇒ 审计零痕迹 | `phase-current.json` 在途记录 ⇒ 下次启动检测到 ⇒ 补记 `interrupted` + 自动补跑 | ✅ |

### 7.1 补偿的语义（关键）

统一靠 `lastDueAt()`：**反推"最近一次应该触发的时刻"**，与 `lastRunAt` 比较。

```
lastRunAt >= 最近一次应触发时刻  ⇒ 已处理过，不跑
否                              ⇒ 跑（哪怕现在早就过了那个点）
```

⇒ **错过不会永远错过**，而且**只补最近一次**（不补一堆）。
跟 DSH `schedule` 的语义一致（"only the latest missed occurrence is delivered"）。

**举例**：断网 + 关机 3 天，第 3 天开机。
- ingest（每天 4:00）：只补**今天** 4:00 那次，不补前两天的
- wiki（每周日）：如果这 3 天里跨过周日 ⇒ 补最近那个周日
- 若 4 个 phase 同时该补 ⇒ **串行**跑（一个跑完再下一个），不会并发烧 4 份 token

### 7.2 断电留下的半截文件

`phase-current.json` 能让你知道"上次跑到一半没了"，但**不能保证文件完整**。

各 phase 的风险与自愈：

| phase | 写什么 | 断电风险 | 自愈 |
|---|---|---|---|
| ingest | `RAW/conversations/YYYY-MM-DD.md` | 可能截断 | **次日覆盖写** ⇒ 自愈 |
| wiki | `VAULT/0N-XXX/*.md` 增量 | 可能写坏某页 | 下次 wiki 会重读重写；必要时用 git 回滚 |
| lint | `07-INDEX.md` / `08-LOGS.md` | 可能写坏 | 同上 |
| reflect | `SNAPSHOT_LATEST.md`（整体覆盖） | 可能截断 | 下次 reflect 覆盖 |

> **建议**：`D:\dsh\persona\助手` 纳入 git（它已经是仓库）。
> 断电后 `git status` 一眼看出哪几页被写到一半，`git checkout -- <file>` 回滚。
> **这是比任何自动修复都可靠的兜底。**

### 7.3 开机自启的前提

补偿逻辑要求"DSH 在某个时刻重新跑起来"。所以：

1. **DSH 需要开机自启**（或至少你每天开一次）
2. **headless 的凭证在 `$DSH_HOME/.env`** ⇒ 不依赖 GUI 登录也能跑（已实测）
3. 如果长时间不开 DSH ⇒ 只有最近一次会被补（更早的放弃），这是**有意为之**（不堆积历史欠账）

### 7.4 没有解决的

| 情况 | 说明 |
|---|---|
| **DSH 一直不开** | 没有任何东西会跑。这是设计选择（用户明确说过"dsh不开也太怪了"） |
| **断电时正在写关键文件** | 半截文件只能靠 git 回滚，插件不做原子写（LLM 用 write 工具，插件控制不了） |
| **系统时间被改** | cron 判定按 phase.time_zone 墙钟（缺省宿主 TZ）；改时区/时间会造成一次误判，下一轮自愈 |

## 8. 已知边界

1. **DSH 桌面必须开着** —— 调度器跟着插件生命周期。用户明确说
   「dsh不开也太怪了」⇒ 这是**设计选择**，不是缺陷。
2. **headless 仍会在 `sessions/` 留一个记录文件** —— 界面上看不到
   （无 Host 层），但磁盘上有。可定期清理。
3. **一次只跑一个同 phase** —— `running` 集合挡住并发；不同 phase 可以并行。

## 9. 文件

| 文件 | 作用 |
|---|---|
| `lib/core/time.js` | 统一时间基：机器瞬时 UTC / 人类日历宿主本地+偏移 / cron 时区换算（item7） |
| `lib/phases/service.js` | 调度器：cron 检查、spawn headless、输出转发、取消 |
| `lib/phases/schedule.js` | 极简 cron 判定（5 字段，尊重 time_zone）+ 按天去重 + reflect 宿主侧节流 |
| `lib/phases/audit.js` | 三层审计的写入与读取 |
| `RUNTIME/scripts/test-phases.mjs` | 自测（41 条断言） |
