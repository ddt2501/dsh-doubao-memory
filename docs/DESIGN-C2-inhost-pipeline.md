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
3. reflect/ingest 评估：ingest 产 RAW 也可宿主内（读 session→LLM 摘要→代码写 RAW）；reflect 末那识同理。（未开始）
4. 全程 config 开关灰度，headless 与 in-host 并存可回退；每步全量测试 + 独立审计。

## 7. 与现有组件的关系

- 复用：`core/llm`、`memory/llm-call`、`memory/extract`(防编造)、`memory/export`(候选)、`phases/normalize`(归一)、`lint` facade(frontmatter 解析)、safety-net 编排范式。
- 新增：`lib/wiki/{frontmatter,schema,pipeline,index}.js`、`lib/lint/pipeline.js`（代码编排）+ 各自 schema。
- 分层：归 components，依赖 core/facade，import-graph 护栏照旧（wiki → lint/memory 只经 facade；无环）。
- phase 服务保留作回退；in-host 管线由 **phase cron 到期**（lint 周日 22:30 / wiki 周日 22:00，
  按 REGISTRY.time_zone 墙钟）直接调 runner（不 spawn、不弹 session；照 lint 试点的串行槽/审计/
  M4 跳过口径）。**不是** mount 触发、**不是** ingest 后触发——那是事实安全网的触发口径。

## 8. 风险与开放项

- 工作量中等偏大（wiki 协议丰富）；先 lint 试点降风险。
- 冲突三分类/Gene 的语义判断质量需 LLM，schema 要设计好（参照 Graphiti Pydantic）。
- DSH 沙箱传播 bug 仍应报上去（C2 绕开它，但 bug 本身影响所有 workspace-write 子进程）。
- 明日 wiki 先用 C1/B 桥；C2 立项后渐进迁。

## 9. 验收

- lint in-host 干跑：老化/decay/白名单确定性正确，VAULT 真写入（宿主内不受沙箱限）。✅
- wiki in-host 干跑：候选→结构化判断→代码落盘，frontmatter/INDEX/LOGS 齐全，无协议漏步。✅
- 不弹 session（会话列表零新增）；token 比 headless 省。✅（裸 ctx.llm 单次调用，无 agent 回合）
- 全量测试绿 + 独立审计；headless 回退可用。✅（test/wiki-inhost.test.js 28 项 + 全量套件 455 项）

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

