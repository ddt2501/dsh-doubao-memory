# 全量代码 Review · 环境隔离 · 结构优化 方案

> 2026-11-28。背景：LLM wiki 审计暴露 F1/F2 两个 P0（任务截断、路径错指）+ F3-F9 偏离；测试污染刚修。
> 目标：每个组件**可独立验证（隔离）**、结构清晰（去耦/去死码）、wiki 人格系统按设计运作。
> 原则：先修会让 wiki 跑坏的 P0；再隔离；再结构；每步独立测试+审计；不动用户数据。

## 0. 组件地图（lib 48 文件 ~1.3 万行 + RUNTIME/scripts 26）
| 集群 | 组件 | 规模 |
|---|---|---|
| A 记忆层 | memory/*（store/recall/tools/export/extract/idle/safety-net/llm-call/upsert/schema/dynamics/retrieval） | ~1.5k |
| B 阶段层 | phases/*（service/schedule/audit/normalize）+ memory-system.js + placeholders.js | ~1.3k |
| C 人格/住相 | snapshot/* + persona-*.js + manas-system(REGISTRY/data) | ~1.5k |
| D 搭讪 | proactive/*（index/feishu/decide/material/themes/state/storage/llm） | ~3.2k |
| E JitRL | jitrl/* | ~630 |
| F 客户端/配置 | client.js + devmode.js + config.js + log.js | ~1.4k |
| G 核心 | index.js + bootstrap/paths/agent-utils/phase-detect/phase-quiet | ~1.7k |

## 1. Review 范围与分工
每集群一个**独立审计子代理**，统一 checklist：正确性 / 错误处理与降级 / 环境隔离（读写哪里） / 耦合与分层 / 死码孤儿 / 可审计性（日志留痕） / 测试覆盖 / 时间基一致性。产出：问题清单（P0-P3）+ 证据（文件:行）。

## 2. 环境隔离（必要项，逐组件）
### 2.1 测试隔离
- 所有 `test/*.js` 与 `RUNTIME/scripts/test-*.mjs` **不得写工作区/人格目录**；统一 `mkdtemp` + `DSH_HOME` 隔离。
- 测试双打=真实语义（effect 已修；继续核对 slots/jobs/llm/commands/remote 双打）。
- import 用绝对包路径可保留（只读）；**写路径一律来自 paths/config**，禁止硬编码。
- 已知待清：`test-persona-*`/`test-phases` 里硬编码 `D:/dsh/packages`、`D:/dsh/persona/助手` 等（多数只读，逐个确认）。
### 2.2 共享状态单写者
- `proactive.json` 双轨（domain vs file，index.js:203）→ 明确单一权威：**domain 优先、file 仅回退**，消除双写者；修 `lastUserMessageAt` 跨日回滚 bug。
### 2.3 phase 子进程
- **任务正文落盘**（`phase-logs/<phase>-<date>.task.txt`）供审计；spawn env 最小化（只传必要 DSH_HOME/cwd）；子进程写入范围限定 dataRoot/temp。
### 2.4 记忆层（已部分做）
- 读现开只读连接 ✅；写 store 生命周期 ✅（ctx.effect）；安全网自开连接 ✅。补：`openMemoryStore` open 后 prepare 抛错要 close（try/finally）。
### 2.5 客户端
- 插槽注册清理（form.subscribe 取消、dispose）；不依赖长寿命跨组件状态；`getSnapshot` 未就绪三态（已做）。

## 3. 结构优化
### 3.1 P0（先做）
- **F1 extractPrompt**：改 `memory-system.js:62` 取**外层未闭合块到 EOF**（或改用显式哨兵 ` <!--TASK:BEGIN/END--> `），并加**回归测试**断言 wiki 任务含 `memory-export`/`08-LOGS`/frontmatter，lint 含公式/白名单，reflect 含输出 B。
- **F2 placeholders**：`placeholders.js:33` legacy 重写移到 `{PKG}` 展开**之前**（或删除）；加"展开后路径存在"断言/测试。
### 3.2 死码/孤儿清理
- Python 遗留（`snapshot_to_bootstrap.py`、`src/*.py`、`tests/`）移出包或归档；`RUNTIME/manas-prompt/reflect.md` 重复删除；`setup_snapshot_cron.js`（openclaw 硬编码）删除；REGISTRY 过期字段（`schedule-<uuid>`、04:30、notes）修正；schedule 注册死路径标注"回退保留"。
### 3.3 拆巨石（低风险优先）
- `index.js` 1054 → 按子系统拆（persona / fact-memory / devmode / phases 接线 / client）。
- `memory-system.js` 404 → 拆 prompt 解析 / registry / paths。
- `proactive/index.js` 892 → 审拆（高耦合，放最后）。
### 3.4 解耦
- **固化闸门**（`recall_count≥2`）→ 可配/降级（`--min-recall` 或 `minRecall` 配置，默认下调），让 wiki 从 SQLite 真产出；recall 强化加计数可见性。
- **SNAPSHOT_LATEST 消费端**：确认主对话是否需要；要则接进 persona section（有界节选），不要则设计中注销并删过期表述。
- **时间基统一**：日志/状态/LOGS 统一 UTC 或 +08:00 并标注。
- **审计字段**：节流跳过记 `skipped:true`；失败记 stderr 尾部到 `error`。
### 3.5 配置/文档
- volatile 一致性、默认值对齐（如 factExtractModelSchema.maxTokens）；README/CHANGELOG 补边界；包内 `docs/` 与实例 `DESIGN/` 去重，单一真源。

### 3.6 扩展性：接口化 + 插槽（加能力不改核心）
**目标**：加一个检索策略 / 换一个模型链 / 加一个 phase / 加一块设置页，只改配置或新增实现，不改核心编排。
- **分层边界（先立规矩）**：
  - `core/`（log、paths、env、错误类型、时间基）——被所有组件依赖，不依赖任何组件。
  - `components/<域>/index.js`——**公开 facade**，内部模块不对外；组件间只依赖别人的 facade，禁止跨组件 import 内部文件。
  - `wiring/`（index.js 组合根、persona-prompt、client）——唯一知道所有组件的地方，负责装配。
  - 依赖方向：components → core；wiring → components/core；**禁止反向**。
- **已半成型的扩展点，补成"配置可切换"**：
  - 检索策略：`retrieval.js` 已有 `LexicalRetriever` + `SemanticRetriever` 桩 + `defaultRetriever` → 加 `factMemory.retriever: 'lexical'|'semantic'`，编排器只依赖接口（已在）。
  - 模型链：`modelChainOf` + `fallbackModels` → 抽成 `llm-strategy` 接口，抽取/住相/搭讪各自可配，不各写一套流式解析。
  - phase：REGISTRY.json 驱动 → 加 phase = 改 REGISTRY + 加 prompt，**不动代码**（前提是 F1 修好，任务能完整投递）。
  - 记忆后端：store.js 已是 facade → 保留 `openMemoryStore` 接口，未来换向量/远程后端只加实现；schema 已版本化（`SCHEMA_VERSION`+migrate），保持**只增迁移**。
  - 客户端 UI：slots 注入已是插槽 → 新设置区块单独模块，注册失败不影响其它。
- **配置扩展**：config 加 `schemaVersion`；未知字段容忍（不因多一个字段崩）；新字段一律给默认值，旧配置直接可用。

### 3.7 升级便利性：换 DSH 版本/换插件版本不炸
**目标**：DSH 升级、插件升级、热重载都不需要手工改数据/配置。
- **DSH 版本兼容**：
  - 组件按"能力探测"注入可选服务（`configForms` 只在 host 缺失的教训）：缺失服务 → 记日志 + 降级，不抛。
  - `package.json` 声明 `engines`/`dsh` peer 版本；CHANGELOG 标注破坏性变更。
- **热重载正确性（升级最容易炸的点）**：
  - 所有注册都走 `ctx.effect(() => () => cleanup)`（返回 disposer）；**禁止模块级可变单例**跨挂载泄漏（`currentStore` 这类要随 dispose 重置；已修 effect 语义，继续排查）。
  - 卸载 = 彻底释放：连接/定时器/监听/插槽订阅全关；重复挂载不重复注册。
  - 验收：连续 enable/disable 3 次，无泄漏、状态正确。
- **配置迁移**：老 profile 配置 → 新 schema 自动迁移（如 `factExtractModelSchema.maxTokens` 800→4000），迁移时记日志；不静默丢配置。
- **数据迁移**：memory.db schema 版本、settings 命名空间 revision、state 文件版本化；升级只增迁移，不破坏既有数据。
- **安装/回滚**：一条命令安装（已有）+ `verify-blank-install.ps1` 冒烟；功能开关（extractOnIdle/dailySafetyNet/devMode）可回退；CHANGELOG semver。

## 4. 分阶段执行
| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | F1+F2+任务落盘+回归测试 | 干跑投递任务完整；全量测试绿 |
| P1 | 测试隔离全核对、proactive 单写者、phase env | 测试不写活目录（哈希验证）；单写者断言 |
| P2 | 死码清理、拆巨石（先立 core/components/wiring 分层边界）、闸门/SNAPSHOT/时间基 | 全量测试绿；无跨组件内部 import；独立审计 |
| P2.5 | **扩展性接线**：retriever 可配、llm-strategy 接口、phase=改 REGISTRY、config.schemaVersion | 换检索策略/加 phase 不改核心（演示+测试） |
| P2.6 | **升级便利性**：能力探测注入、热重载无泄漏（连卸 3 次）、配置/数据迁移 | 连 enable/disable 3 次状态正确、无泄漏 |
| P3 | 端到端：真实 phase 干跑（dry-run）验证 wiki/lint/reflect 任务完整 | 四相任务正文完整、干跑成功 |

## 5. 验收标准
- 每子代理交付：改动 + 测试 + 独立测试/审计复核。
- wiki 任务投递含 `memory-export`/`08-LOGS`/frontmatter；lint 含公式/白名单；reflect 含输出 B。
- 测试全程不写活目录（哈希/mtime 前后一致）。
- **扩展性**：换检索策略/加一个 phase 只改配置/REGISTRY，不改核心编排（附演示）；同一接口可插新实现。
- **升级性**：连续 enable/disable 3 次无泄漏、状态正确；旧配置/旧库自动迁移不丢数据；缺可选服务能降级不崩。
- 全量 202+ 绿；独立审计通过。

## 6. 风险与回退
- 拆巨石可能回归 → 每步全量测试 + 独立审计；按低耦合优先。
- 改 extractPrompt 改变投递文本 → 先干跑比对完整度再上线。
- 动 proactive 单写者 → 保留 file 回退路径，灰度。
- 动用户数据一律不做；只读改代码/测试/文档。

## 7. 建议先做
**P0（F1+F2+任务落盘）**——它是 11-29 22:00 wiki / 22:30 lint 能否正常跑的前提。
之后 **P1 隔离** → **P2 分层+结构**（先立 core/components/wiring 边界，再拆巨石）→ **P2.5 扩展性接线** → **P2.6 升级便利性** → P3 干跑。
扩展性/升级性不与修 bug 抢跑道：P0/P1 先保命，P2 立完分层边界后，P2.5/P2.6 才能"加能力/换版本不改核心"。
