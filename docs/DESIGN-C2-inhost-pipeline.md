# C2 设计方案：wiki/lint 改"结构化判断 + 代码落盘"管线

> 2026-11-29。背景：DSH 沙箱 grantWrite 只授权 workspace 根、不传播既有子目录（0.2.2-rc.1 缺陷），
> headless 子进程在 workspace-write 下写不了 RAW/VAULT/state。C1（传播 grant）/B（danger-full-access）是桥；
> **C2 是长期正解**：把 wiki/lint 从"丢给带工具的 headless agent 照 prompt 跑"改成"宿主内代码编排 + 裸 LLM 判断"。
> 不弹 session（裸 ctx.llm，照 safety-net/idle/住相/搭讪现成模式），宿主内写不受沙箱 grant 限制。

## 1. 为什么 C2 更成熟（不是绕 bug，是回归正途）

当前写法把**语义判断**和**确定性管道**一起丢给一个带 shell+文件工具的 agent，靠 prompt 让它自觉走完协议。
这几天打的 bug 全是这一类的概率性失效：**F1 任务截断、末尾段被忘、路径错指、静默失败**。
`normalizeAfterPhase` 的存在已承认："prompt 说别重复只是请求，不是保证"。

成熟产品**无一例外**把两层切开——LLM 只产结构化判断，代码确定性落盘：

| 产品 | 模式 | 出处 |
|---|---|---|
| Mem0 | 两次 LLM（抽 facts→update memory）输出结构化事件，**ADD/UPDATE/DELETE 由代码应用** | [prompts.py](https://raw.githubusercontent.com/mem0ai/mem0/main/mem0/configs/prompts.py) / [utils.py](https://raw.githubusercontent.com/mem0ai/mem0/main/mem0/memory/utils.py) |
| Zep/Graphiti | 多步管线 extract→classify→attributes→summaries，每步 structured-output，**图写入代码做**，Pydantic 约束 | [extract_nodes.py](https://raw.githubusercontent.com/getzep/graphiti/main/graphiti_core/prompts/extract_nodes.py) |
| Letta | 记忆操作是 tool，**tool 实现代码确定性写库**；dreaming 后台反思，commit 结构化 | [docs.letta.com/memory](https://docs.letta.com/configuration/memory) |
| LangMem | parallel tool calling 抽取，schema 定形状，代码应用；明说单调用管增删改太复杂→多步 | [extract_semantic_memories](https://github.com/langchain-ai/langmem/blob/main/docs/docs/guides/extract_semantic_memories.md) |

**没有任何成熟产品给"写记忆的 LLM"一个 shell 说"照 prompt 去写库"。** C2 就是向这个共识靠拢。

## 2. 核心原则：判断归 LLM，落盘归代码

```
读候选(代码) → LLM 结构化判断(裸调用,schema约束) → 代码校验 → 代码落盘 → 代码维护INDEX/LOGS/归一
```

- LLM **不碰文件系统**，只输出 JSON（受 schema 约束 + 防编造核验，复用 extract.js 现成铁律）。
- 代码做所有读写、去重、归一、frontmatter、INDEX/LOGS 维护——**确定性，不再概率性漏步**。
- 复用 `lib/memory/llm-call.js`（makeFactLlmCall：reasoningEffort off、降级链、预算下限）+ `core/llm`。
- 复用 safety-net 的宿主内编排范式（幂等 + best-effort try/catch + 在途/审计留痕）。
  ⚠️ **触发口径不同**：事实安全网是 "mount 补跑 + ingest 成功后触发"；本管线是
  **phase 服务 cron 到期触发的**（lint 周日 22:30 / wiki 周日 22:00，按 REGISTRY.time_zone
  墙钟）——**不是** mount 事件、也**不是** ingest 完成事件。开机补偿由 phase 服务首拍
  `duePhases` 承担（与 headless 同），两管线不另设定时器。

## 3. wiki 管线拆解（哪些归 LLM、哪些归代码）

| 步 | 归属 | 说明 |
|---|---|---|
| 读 SQLite 固化候选（memory-export） | **代码** | 复用 memory/export 纯函数，F3 闸门可配；degraded 出口标记 `solidified:false` |
| 读近 7 天 RAW + 现有 VAULT 页 | **代码** | 确定性读取（RAW 逐份截断控 token） |
| 抽象事实→人格材料、冲突三分类、Gene 提取 | **LLM** | 裸 ctx.llm 输出结构化 JSON：`{actions:[{op,path,title,frontmatter,body,conflictClass,gene,sourceRefs,targetAssertion?}]}`（见 lib/wiki/schema.js） |
| schema 校验 + 出处链核验 + 5 条/周上限 | **代码** | 防编造铁律复用；超限/缺出处/编造路径或记忆 id 拒收（lib/wiki/schema.js） |
| 写 VAULT 页（创建/合并/冲突重写） | **代码** | 按 `conflictClass` 确定性应用（ADD/MERGE/UPDATE/SKIP，lib/wiki/pipeline.js） |
| frontmatter 规范、07-INDEX/08-LOGS 维护 | **代码** | 新建写全；编辑只改 wiki 字段（lib/wiki/frontmatter.js）；INDEX 真实布局 add-only |
| 归一/去重（normalize） | **代码** | 合并时精确去重 + 服务层 normalizeAfterPhase 兜底 |
| degraded 候选限流（只进 02-USER/04-INSIGHTS） | **代码** | F3 已定规则，代码强制（引用 degraded 记忆 id 的 action 路径越界即拒收） |

## 4. lint 管线拆解

| 步 | 归属 |
|---|---|
| 读 VAULT + SQLite + REGISTRY/phase-runs | 代码 |
| 对齐判断、老化/TTL/遗忘计算 | **代码**（公式确定，half_life/exp(-days) 本就是数学，不需 LLM） |
| 语义对齐/冲突识别（需判断的） | LLM（结构化输出） |
| 白名单字段改写、SQLite decay、FTS 修复 | 代码 |
| 报告/LOGS | 代码 |

> lint 大部分是**确定性数学+规则**，本就不该用 LLM。C2 后 lint 几乎纯代码，LLM 只做少量语义对齐。

## 5. 架构稳定性

**更稳**：记忆完整性——确定性落盘灭了"协议概率性漏步"整类 bug（F1/F3/F6 的根）。
**代价**：① 失去子进程崩溃隔离 → 用 best-effort try/catch + 后台周期缓解（safety-net/idle/住相/搭讪早已宿主内跑，无事故）；② 失去 LLM 自主多步能动性 → 协议编码成代码，前期工作量大、灵活性降，但成熟产品主动接受此取舍（完整性 > 灵活）。
**不弹 session**：裸 ctx.llm，无 agent 回合、无 schedule target:new。
**token 更省**：裸调用 vs 完整 headless agent 回合（无工具循环、无 system prompt 全套）。

## 6. 迁移路径（渐进，不一次推翻）

1. **先 lint**（几乎纯代码，风险最低）：把老化/TTL/decay/白名单改写从 headless 迁成宿主内代码管线，LLM 只做语义对齐。验证宿主内写 VAULT 不受沙箱限制。✅ 已落地（lib/lint，2026-11-29）。
2. **再 wiki**（✅ 已落地，2026-11-29 第二步）：抽象判断 LLM 化 + 落盘代码化，新增 `lib/wiki/`。保留 headless 作回退（config 开关：全局 `phases.inHost` + 逐 phase 覆盖 `phases.lintInHost`/`phases.wikiInHost`，W11；全关 ⇒ 两者行为零变化）。
3. reflect/ingest（**✅ 已落地，2026-11-29 第三步**）：ingest 宿主内读 DSH 会话（`ctx.sessionQuery`）→
   裸 LLM 摘要 → 代码写 RAW 日报 / last-ingest / proactive（单写者 store）→ 幂等 + 跳过语义；
   reflect 宿主内读 5 项周期材料 → 裸 LLM 六问/住相 → 代码写 cycle JSON + 覆盖 SNAPSHOT_LATEST + manas 数据。
   5 天节流沿用宿主侧 `duePhases`（`minIntervalDays:5`）。见 §12 落地记录。
4. 全程 config 开关灰度，headless 与 in-host 并存可回退；每步全量测试 + 独立审计。

## 7. 与现有组件的关系

- 复用：`core/llm`、`memory/llm-call`、`memory/extract`(防编造)、`memory/export`(候选)、`phases/normalize`(归一)、
  `lint` facade(frontmatter 解析)、safety-net 编排范式、proactive 单写者 store、宿主 `ctx.sessionQuery`（ingest 读会话）。
- 新增：`lib/wiki/{frontmatter,schema,pipeline,index}.js`、`lib/lint/pipeline.js`（代码编排）+ 各自 schema；
  `lib/ingest/{sessions,schema,pipeline,index}.js`（读会话/摘要/落盘）；
  `lib/reflect/{schema,pipeline,index}.js`（六问/住相/周期落盘）。
- 分层：归 components，依赖 core/facade，import-graph 护栏照旧（wiki/ingest/reflect → lint/memory/proactive 只经 facade；无环）。
- phase 服务保留作回退；in-host 管线由 **phase cron 到期**（lint 周日 22:30 / wiki 周日 22:00 /
  ingest 每日 04:00 / reflect 每日 00:00 + 5 天节流，按 REGISTRY.time_zone 墙钟）直接调 runner（不 spawn、
  不弹 session；照 lint 试点的串行槽/审计/M4 跳过口径）。**不是** mount 触发、**不是** ingest 后触发——
  那是事实安全网的触发口径。in-host ingest 成功 resolve 时由服务层同样触发 `onIngestDone`（安全网）。

## 8. 风险与开放项

- 工作量中等偏大（wiki 协议丰富）；先 lint 试点降风险。
- 冲突三分类/Gene 的语义判断质量需 LLM，schema 要设计好（参照 Graphiti Pydantic）。
- DSH 沙箱传播 bug 仍应报上去（C2 绕开它，但 bug 本身影响所有 workspace-write 子进程）。
- 明日 wiki 先用 C1/B 桥；C2 立项后渐进迁。

## 9. 验收

- lint in-host 干跑：老化/decay/白名单确定性正确，VAULT 真写入（宿主内不受沙箱限）。✅
- wiki in-host 干跑：候选→结构化判断→代码落盘，frontmatter/INDEX/LOGS 齐全，无协议漏步。✅
- ingest in-host 真实跑（隔离宿主）：读宿主会话服务 → 裸 LLM 摘要 → 代码写 RAW/last-ingest/proactive，
  **不 spawn、不新增会话记录**。✅（见 §12；headless 对照 +2 条会话，in-host +0）
- reflect in-host：六问/住相/演化锚点结构化校验，cycle+SNAPSHOT 代码落盘且 F5 解析器可读；
  5 天节流沿用宿主侧。✅（test/reflect-inhost.test.js）
- 不弹 session（会话列表零新增）；token 比 headless 省。✅（裸 ctx.llm 单次调用，无 agent 回合）
- 全量测试绿 + 独立审计；headless 回退可用。✅（test/wiki-inhost.test.js 28 项 + test/ingest-inhost.test.js 23 项 +
  test/reflect-inhost.test.js 13 项 + 全量套件 491 项）

## 10. wiki 落地记录（2026-11-29 第二步）

**新增**（分层：wiki 归 components，跨域只经 lint/memory facade）：
- `lib/wiki/frontmatter.js` — 解析（复用 lint facade 的 parseFrontmatter）+ 新建页确定性渲染 + 编辑页**外科手术**（只改 `主题/更新/断言/基因/来源`；lint 字段硬挡；正文/CRLF 原样）。
- `lib/wiki/schema.js` — 裸 LLM prompt + JSON 校验：path 五分类白名单、`op↔conflictClass` 一致性、出处链（`memory#id · source_ref` / `[[RAW/conversations/date]]`）防编造、`targetAssertion` 逐字核验、断言 ≤8、新建 ≤5/周、degraded 只准 02/04。
- `lib/wiki/pipeline.js` — 代码编排：读材料（SQLite 固化/degraded + 近 7 天 RAW + 现有 VAULT）→ 裸 `llmCall` → 校验 → `create/append/rewrite/skip` 确定性落盘 → 07-INDEX（真实布局 add-only + 基因索引）/ 08-LOGS / last-wiki.json / 日期级 state；`mountWikiInHost` 供 phase 服务调用。
- `lib/wiki/index.js` — 域 facade（import-graph 护栏登记）。

**改动**：
- `lib/phases/service.js` — `startInHostPhase` 泛化（lint/wiki 共用串行槽/phase-current/recordRun/markRan·markFailed/normalize/续拍；M4 跳过口径一致），新增 `wikiInHostEnabled`/`runWikiInHost` 钩子。
- `lib/index.js` — 挂载 `mountWikiInHost` + 传 wiki hooks（开关/模型链现读）。
- `lib/config.js` — `phases.inHost` 说明扩到 lint+wiki（全局默认，关⇒两者 headless 回退）；
  2026-11-29 二审后新增逐 phase 覆盖 `phases.lintInHost` / `phases.wikiInHost`（W11：可选，
  缺省跟随全局，支持只灰度 lint 或只灰度 wiki）。
- `test/import-graph.test.js` — wiki facade 公开入口登记。
- `test/wiki-inhost.test.js` — 新 28 项覆盖：确定性落盘 / schema 防编造 / 冲突三分类 / 5 条上限 / degraded 限流 / 幂等 / 跳过口径 / 路由回退 / 不弹 session / 宿主内写不经 grant / frontmatter 外科手术 / 真实基因索引布局 / W1–W12 回归。

**语义定稿**：LLM 的 `conflictClass` = ADD（无关）/ MERGE（重复）/ UPDATE（冲突）/ SKIP（不值得写）；
代码按 class 应用：ADD⇒新建或追加断言；MERGE⇒合并进已有页断言（精确去重）；UPDATE⇒重写目标断言为
`原断言；新结论（YYYY-MM-DD 修正）`（保留历史，不覆盖）；SKIP⇒只记报告不落盘。坏 JSON 一律**抛出**
（服务层记失败+退避，不把本周材料静默吞掉）；合法空 actions 才算"无可提炼"成功。

**数据安全（干跑实证）**：编辑已有页时，未改动的断言/来源/基因项**复用原行**（不重新编码引号/空格），
只有新增/改写项才按 YAML 规范渲染；YAML 引号只在首字符是指示符或出现 `: `/` #` 时加。
干跑中发现并修掉一个真实风险：早期实现整体重渲染断言列表会抹掉既有断言里的 ASCII 双引号
（28 项测试内含回归项；真实 persona vault 副本干跑 6 条断言 0 丢失，正文/lint 字段逐字不动）。

## 11. 未实现项（L6，如实标注）

C2 lint 试点**只迁确定性项**。`RUNTIME/prompts/lint.md` 第 1 组里下面三项属于观察/语义判断，
**本次未实现**，报告与 summary 会显式列出（`unimplemented`），不会报成"齐全"：

| lint.md 项 | 状态 | 说明 |
|---|---|---|
| 3. 孤立页（无反向链接） | ❌ 未实现 | 需要全 vault 双链反向图分析；C2 只做索引 delta 与体积观察 |
| 4. 孤儿 Raw（未被 Wiki 引用） | ❌ 未实现 | 需要 RAW 清单 × Wiki 引用全集比对；未迁 |
| 5. Gene 候选（该抽未抽） | ❌ 未实现 | 需要语义判断；C2 的 LLM 步目前只做断言语义对齐/冲突识别 |

已实现观察项：陈旧页（>14 天未更新）、体积（总/单页/单分类）、phase 状态（定义齐全/运行漂移）。
后续若要补，建议仍按"代码确定性比对优先、LLM 只做需要判断的少量"的分层（§2），避免把观察项
重新丢回 prompt 靠自觉。

**触发口径再声明**：lint/wiki in-host 均由 **phase cron 触发**（lint 周日 22:30 / wiki 周日
22:00，按 REGISTRY.time_zone 墙钟）；mount 时不做 catch-up（补偿由 phase 服务首拍 `duePhases`
负责），ingest 成功也不触发它们。**不是 mount+ingest**。

## 12. ingest / reflect 落地记录（2026-11-29 第三步 · C2 续做）

**背景（真实痛点）**：ingest/reflect 仍 spawn `dsh --profile headless`，而 headless 会为每次
触发**持久化一条会话记录**（title = 协议首行 `[schedule@{ASSISTANT}主对话] ... 触发`）⇒ 桌面
会话列表每天 04:00 / 00:00 各多一个"没人说过话的会话窗口"。迁到宿主内后裸 `ctx.llm` 跑，
没有 agent 回合 ⇒ **不产生会话记录**，也不再受 headless 沙箱写边界限制。

**新增（components 域，跨域只经 facade）**：
- `lib/ingest/sessions.js` — 宿主内**只读**会话：
  - `ctx.sessionQuery.listSessions()` / `readSession(id)`（live 优先、持久化兜底；zstd 解压与
    session 格式迁移由 DSH 后端完成，**不耦合文件格式**）；
  - 候选：`sessionProjectionCache.cachedSnapshot(header).sessionListMetadata.lastPromptAt`
    （最近真人 prompt 时间，零 I/O）+ live 会话 + `createdAt` 兜底；
  - 排除：子代理/分叉（origin/delegationDepth/parentSession/isSeeded）、phase 会话
    （cwd 落在 dataRoot 内）、窗口内无真人消息的会话（`user/message.source.kind==='user'`）；
  - 单会话读失败只跳过并计数；全候选失败由 pipeline 判 `session-read-failed`（不写假日报）。
- `lib/ingest/schema.js` — 裸 LLM prompt + JSON 校验 + **确定性**渲染 RAW：
  LLM 只出 `{summary, topics, moments[{time,text}], preferences, corrections, actions, risks, moodLow}`；
  代码校验 HH:MM / 数组上限 / `moodLow` 只认 true/false/null（拿不准→null，防误判），
  空日渲染 `# <date>\n\n-（无新会话）\n`（与 headless 产物逐字节同形），正常日按 ingest.md 六段渲染。
- `lib/ingest/pipeline.js` — 编排：昨日本地日窗口 → 读会话 → 裸 `llmCall` → 校验 → 写
  `RAW/conversations/<date>.md`（当日覆盖）→ `last-ingest.json`（lastRun 带宿主偏移）→
  proactive（**经 proactive 单写者 store**：domain 可用写 domain，否则文件镜像轨；`lastUserMessageAt`
  只前进不回退、`unanswered/today` 归零、`nextEligibleAt=null`、`moodLow` 语义判定，
  `paused/energy/recentProactive/lastProactiveAt` 不动）→ 日期级 state（`ingest-inhost.json`：
  `lastProcessedDate` + 内容哈希）。幂等：同日同内容 `already-today`；内容变化/force 重写。
- `lib/reflect/schema.js` — 六问 prompt + JSON 校验 + **确定性**渲染 `SNAPSHOT_LATEST.md`
  （住相围栏块 + `- **Qn 标签**：` + 元信息/演化锚点，逐字对齐 `core/snapshot-digest.js` 解析器；
  六问不齐/无住相 = 输出不可用，抛出让服务退避，绝不写半截 cycle/覆盖上期 SNAPSHOT）；
  禁用词（建议/应该/让我/必须/下一步/首先）只记 warning 不拒收（质量问题不阻断落盘，报告显式列出）。
- `lib/reflect/pipeline.js` — 读 5 项输入（近 5 天 RAW / 07-INDEX / SOUL / ALAYA（实例优先、包内兜底）/
  上期 cycle + SNAPSHOT）→ 裸 `llmCall` → 校验 → 写 cycle JSON（`cycle/六问/total_observation/
  输入材料/evolution_anchor/notes`）+ 覆盖 `SNAPSHOT_LATEST.md` + `last-reflect.json`（带偏移）。
  幂等 = cycle 文件本身；5 天节流**沿用宿主侧** `duePhases`（`minIntervalDays:5`），管线内再一道
  防御（`throttle-5d` skip、不刷 lastRunAt、不写文件）。
- `lib/ingest/index.js` / `lib/reflect/index.js` — 域 facade（import-graph 护栏登记）。

**改动**：
- `lib/phases/service.js` — `startInHostPhase` 路由表化（`IN_HOST_PHASE_HOOKS`：lint/wiki/ingest/reflect
  各自 `enabled`/`run` 钩子，缺省 true ⇒ 与旧行为一致）；**in-host ingest 成功 resolve 同样触发
  `onIngestDone`**（每日 RAW 事实安全网，与 headless `code===0` 口径对齐；跳过不触发）。
- `lib/index.js` — 挂载 `mountIngestInHost` / `mountReflectInHost`；会话读取服务经 `scope.get(name,false)`
  可选获取（旧 DSH 缺 `sessionQuery` ⇒ `no-session-source` 跳过，headless 回退仍可用）；
  proactive mount 返回单写者 `store`，转交 ingest 做状态更新。
- `lib/proactive/index.js` — `mount()` 返回 `{store, readState, writeState, noteHumanReply, getDomain}`；
  facade 导出 `createProactiveStore`（ingest 只经此入口写状态，杜绝双写者回滚）。
- `lib/config.js` — `phases.inHost` 注释扩到四个 phase；新增逐 phase 覆盖
  `phases.ingestInHost` / `phases.reflectInHost`（volatile，缺省跟随全局）；`resolveInHost` 映射四项。
- `test/import-graph.test.js` — ingest/reflect facade 公开入口登记。
- `test/ingest-inhost.test.js`（23 项）/ `test/reflect-inhost.test.js`（13 项）— 见下"测试与实证"。
- `CHANGELOG.md` — 1.2.5 补 C2 续做条目。

**幂等/跳过语义（M4，与 lint/wiki 完全一致）**：
in-host `already-today` ⇒ 服务层记**成功**（markRan）；`no-session-source` / `session-read-failed` /
`no-llm` / `missing-paths` / `missing-materials` / `throttle-5d` / `disabled` /
`instance-lock-not-owner` / `already-running` ⇒ 记 `skipped:true`、**不刷 lastRunAt**、不续拍
（条件恢复后下一拍补跑）。坏 LLM 输出一律**抛出**（服务层记失败 + 退避），不静默吞某天/某期。

**测试与实证（真实结果，非声称）**：
- 全量 `node --test`：**491/491 通过**（C2 前基线 455 + 本轮 ingest 23 + reflect 13）。
- 真实 in-host 跑一次 ingest（隔离宿主，不碰活人格/活会话库）：
  - 环境：`%TEMP%\c2probe` 独立 `DSH_HOME`（拷贝真实 sessions 92MB + `session_projcache`）
    + 独立 dataRoot（只读拷贝真实最近 7 天 RAW），`--profile web --patch` 覆盖：`phases.inHost` +
    `ingestInHost` 开、reflect/lint/wiki 关、proactive/snapshot/factMemory/memory 关、feishu 关。
  - 对照（旧路 bug）：同一隔离库里跑一次 `dsh --profile headless "只回复：OK"` ⇒ 会话目录
    **176 → 178（+2）**（headless 持久化会话记录）。
  - in-host：宿主启动后 phase 服务首拍判 ingest 到期 ⇒ `runIngestInHost`，
    审计 `{phase:'ingest', inHost:true, ok:true, durationMs:7147}`，日志 `ingest-inhost-done`：
    读会话 **7** 个 / 真人消息 **9** 条 / 助手消息 **9** 条（候选 15，单会话冷读失败 1 条跳过），
    写 RAW 2026-11-28（2 topics / 3 moments / 2 preferences / 2 corrections）、last-ingest、
    proactive（file 轨）、`ingest-inhost.json`。
  - **会话目录计数 178 → 178（+0）**；`doubao-memory.log` 全程无 `phase-spawn` 事件 ⇒ **没有 spawn**；
    真实 `$DSH_HOME/sessions` 计数也 176 → 176（活库未变）。
- 隔离：persona 数据/工作区文件未被写入（只读复制）；探针目录与临时脚本已清理；
  `git status` 仅本轮代码/测试/文档改动。

**已知边界（如实标注）**：
- 会话读取依赖宿主 `ctx.sessionQuery`；旧 DSH/精简 profile 无该服务 ⇒ `no-session-source` 跳过
  （headless 回退可用）。冷读（非 live）会话若持久化日志损坏/撕裂，单会话跳过并在审计
  `sessions.failed` 留痕；若候选全失败则跳过不写假日报。
- 六问"形而上"质量无法机器判定（PROTOCOL §6.3）；代码只做形状/长度/禁用词 warning，不做真伪评分。
- reflect 的 `SNAPSHOT_LATEST.md` 写入失败不抛（cycle 已落盘=本期已跑过），上期 SNAPSHOT 保持原样
  并在 summary/warnings 留痕。


