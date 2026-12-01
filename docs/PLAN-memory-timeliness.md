# 记忆时效性修复计划（SQLite 及时 / wiki 可滞后）

> 2026-11-28。背景：跨会话召回落空。查实两个 bug + 一个架构错配。
> 设计原则（牢大澄清）：**SQLite 是事实唯一权威，必须及时（任何会话/存档/跨会话读到的都是当前值）；LLM wiki 是派生人格材料，定时、允许滞后。** 现状把 SQLite 写入绑在 wiki 的定时班车上，违背该原则。

## 诊断（已只读查实）
- **Bug 1 写入断供**：事实抽取是 `ingest.md` 末尾段；重日 LLM 漏掉 ⇒ `memories-*.json` 只到 11-23，事实库停更。日报(RAW)正常。
- **Bug 2 读取 stale**：运行中 `recall_memory`/`memory_get` 返回空/未找到；但全新连接、DB 副本（含 2000 次 list 后）均正常命中。`list()`(现 prepare) 读到 31 条，`get()`(缓存语句) 返回 null ⇒ 长连接/缓存语句/模块单例在运行进程里 stale。
- **架构错配**：SQLite 写入搭每日 ingest 班车 ⇒ 继承 wiki 滞后，且末尾段不可靠。

## 目标 / 成功标准
1. recall/memory_get 任何会话读到**已提交最新**事实（跨进程写后立即可见）。
2. 事实**事件驱动、及时**入库，不依赖每日班车末尾段；wiki 抽象保持定时、改从 SQLite 读。
3. 补回 11-24/11-25 丢失事实，recall 能召回。
4. 不破坏现有测试；新增回归测试。

## 分子系统改动

### S1 读新鲜（修 Bug 2，最小最高价值）
- `lib/memory/tools.js`：recall_memory / memory_get **不再依赖长寿命 currentStore 读**。改为每次调用 `openMemoryStore(dbPath,{readonly:true})` 现开现关（WAL 读者见已提交写）。reinforce 仍走主 store（best-effort）。
  - `mountFactMemoryTools(scope, getStore, dbPath)` 增加 dbPath 参数；index.js 传 `paths.memoryDb`。
- `lib/memory/store.js`：`tx` 的 ROLLBACK 失败不再静默吞（记日志），避免未关闭事务留下 stale 快照。
- 回归测试：连接 A 写 → 连接 B（fresh readonly）立即读到；模拟跨进程。

### S2 写入解耦（修 Bug 1 + 架构）
- 新增 `lib/memory/extract.js`：**事件驱动抽取**。在 agent idle（一轮用户发言结束）且有新事实性内容时，用**聚焦短 prompt** 读最近若干条消息 → 解析 JSON → `store.insert` 直接入库。节流：每轮一次、仅 idle 触发。配置 `factMemory.extractOnIdle`（默认 true）。
- `RUNTIME/prompts/ingest.md`：**删除末尾"事实记忆抽取"段**（或降级为幂等安全网），ingest 只产 RAW 日报。
- wiki 抽象（`memory-export.mjs`/wiki phase）改从 **SQLite** 读事实（源→流），不再依赖 RAW 抽取。
- 保留每日 ingest 作 RAW 生产；事实入库走 S2 事件驱动。**每日 RAW 安全网已接线**（2026-11-28，后续补）：事件驱动为主写入路径；ingest 成功后由宿主侧确定性触发 `lib/memory/safety-net.js`（`extractFactsFromText` + `upsertMemories` 幂等），mount 时 catch-up，开关 `factMemory.dailySafetyNet`；关掉它才只剩手工 upsert。

### S3 恢复（补回丢失事实）
- 以 `RAW/conversations/2026-11-24.md`、`2026-11-25.md` 为源做聚焦抽取 → `memories-<date>.json`（无 BOM）→ `memory-upsert.mjs`。
- 验收：`recall_memory("版本"/"前向传播"/"BOM")` 命中；`memory_get` 能追原话。

## 执行顺序
1. S1（读新鲜）+ 测试 → 2. S3（补录，立即恢复召回）→ 3. S2（写入解耦）+ 测试 → 4. 独立测试/审计子代理复核 → 5. 汇报。

## 假设与风险
- 读新鲜用"每调用现开 readonly 连接"，成本 ~ms/次，可接受；彻底规避 stale 缓存语句/模块单例/跨进程。
- 事件驱动抽取每 idle 一次 LLM 调用，有 token 成本；用聚焦短 prompt + 节流控制。若成本敏感可配置关闭（`factMemory.extractOnIdle=false`）；此时每日 RAW 安全网（`factMemory.dailySafetyNet`）仍会在 ingest 成功后补抽一次，可再关掉它退回纯手工 upsert。
- Bug 2 运行进程的确切 stale 机制（模块单例 vs 缓存语句）未 100% 定位，但"现开现关"对两种成因都免疫，故稳。
