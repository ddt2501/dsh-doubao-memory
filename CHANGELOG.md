# Changelog

本文件记录 `dsh-doubao-memory` 的版本变更。格式参考 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循 [SemVer](https://semver.org/)。

## [1.2.9] - 2026-12-09

### 变更（dev 协调模式：三角色硬派发 → 按风险分级）
- 修掉「小改动也强制开发/测试/审计三路冷启动」的额度爆炸缺陷：常规改动只派 **1 个开发子代理**实现 + 补单测，主 agent 用 `pwsh` 复跑并至少过一遍 diff；高危改动（核心架构 / 协议安全边界 / 存储迁移 / 跨模块重构）才增派 **1 个独立只读 Diff 审计**；复杂单测或黑盒复现可按需单派测试子代理。
- 默认规则：拿不准级别一律按高危；验收与既定基线比对（已知红单列，不算回归）；协议/安全边界与存储迁移改动至少真实场景实跑一次，输出交审计；派审计附需求与验收标准、不附开发自述。
- 同步设置页说明、`/dev` 命令文案与 README 中英双版，旧「三角色各派一个」契约清零。

## [1.2.8] - 2026-12-07

### 修复（住相层 · PR1 v2.2，五步均过独立验证）
- **称谓双端解耦**：住相 prompt 与校验器改为从配置读取 `assistantName`/`userName`，修掉 11-22 起住相 **100%** 把用户叫成「用户」的硬回归（根因：`3a09e55` 去人格化时把 prompt 写死）。新增 `snapshot.forbiddenNameVariants` 承接人格私有变体（默认空）。
- **第 5 项输入去 credit**：「相关主题」不再接 JitRL 召回信用（原 0.82 权重令 **89.4%** 的轮次拿到同三条主题，与 `VAULT/07-INDEX.md` L43「住相不接 JitRL」相反），改为纯字面相关排序；新增 `test/snapshot-purity.test.js` 把「住相接打分」焊成 CI 不变量（静态 + 行为双层，含直接读文件的绕过路径）。
- **continuity 死代码**：原实现覆写后与自身比较（恒 1.0）⇒ 改为与上轮住相比、剔除兜底/B-reuse 轮，且**只记录不告警**（`continuity_sim` 进 metrics，条件字段）。
- **B-reuse 叠后缀**：不再向住相正文追加 `(轮 N)`；无上轮时返回 `null` 而不是中性占位句。
- **末那识种子接线**：新会话首轮从 `SNAPSHOT_LATEST.md` 的「住相」块（`dwelling`，**不含**演化锚点）注入 init 种子，兑现「以末那识为种子生成初始住相」；`seeded` 状态机保证首轮失败不污染演化种子；`anchorIntervalTurns` 默认 **0**（方向漂移已实测证伪，不预设假想病）。
- **配置指纹重置**：设计后验证为不可达死代码（`state` 与指纹同在 mount 内，改名必走 remount），已删除；保留 `prompt_schema_version` / `persona_fingerprint` 供样本切分。

### 新增（观测，只写不读）
- 空响应诊断：`generated` 日志与 metrics 增加 `usage` / `blockTypes` / `finishReason` / `used_model`，用于定位 17.9% 兜底率中 70% 的 `empty_response` 根因（**不改预算**，先观测）。
- metrics 新增 `relevant_themes_null/count/combo_hash`、`continuity_sim`（条件字段）、`manas_anchored/anchor_reason/seeded`。

### 测试
- **628**（+44，删 1）；已知 5 红不变（4× `RUNTIME/scripts` 写死迁移前路径 + `proactive-3layer-sim` 囤料空转，均非本次引入）。

### 已知问题（未修，单独排期）
- 4 条 `RUNTIME/scripts/*.mjs` 写死迁移前路径 `D:/dsh/packages/...`（4 行修复）。
- `proactive-3layer-sim` 30 天模拟 `stashSends=0`：囤料从未被消费，疑似 frequent 档「低能量囤料」空转（TTL 7 天后作废）。

## [1.2.7] - 2026-12-01

### 新增（搭讪机制重构：锚点发起 + 节奏拨盘）
- **去掉"没料即哑"的硬门**：主题空不再 `no-theme`，改由**锚点保底**——时间锚（早 7-9 / 晚 19-23 / 固定时点）、空白锚（沉默 ≥12h）、情绪锚（energy≥0.5）；素材锚（fresh 种子）优先。
- **节奏拨盘**（对标 Nomi）：`very-frequent ~1h / frequent ~3h / normal ~1d / infrequent ~4d`；本用户默认 **frequent**。**不回则间隔翻倍**（退避），有界静默（`longSilenceDays`，默认 7 天封顶，每 7 天留一句"还在"，不彻底停）。
- **防话痨三重**：`capPerHour`(2) + `capPerDay`(3) + `quietHours`(23-08)；素材过载时滴灌（隔天）。
- **低能量/素材空都囤料**：`proactive_stash` 工具 → 关系向种子入库（`source=search:*`），发言轮不囤料（避免同轮冲突）。
- **无素材禁编造**：空素材轮禁止指涉具体事实，validate 拦截，泛问候不误杀。
- **classic 回退零差异**：`proactive.pipeline: classic` 与旧行为逐字段一致（黄金 18 组 + 随机状态验证）。
- 配置：`proactive.pipeline/cadence{ tier,backoffFactor,capPerHour,capPerDay,longSilenceDays }/needs/gather/relationship`，全可调可关。
- 测试：**584**（串行稳定；并行下既有 `instance-lock` 竞态偶发，非本次引入）。

### 修复（审计发现，已修）
- P2-2 锚点发言与囤料指令同轮冲突（同轮最多 1 条 followup，no-material 文案分开）。
- P2-4 无素材输出编造具体事实的拦截（`validate` + 提示词硬约束）。
- P3-1 `capPerHour` 死闸（3→2 可达）。
- P3-4 `proactive_stash` 工具注册失败不降级（延迟注入 + 不可用则不囤料）。

## [1.2.6] - 2026-11-29

### 新增（2026-11-29 · C2 续做：ingest / reflect 也迁宿主内，彻底不落会话）
- **ingest / reflect 改宿主内管线**（照 lint/wiki 的「判断归 LLM、落盘归代码」模式）：`lib/ingest/{sessions,schema,pipeline,index}.js`、`lib/reflect/{schema,pipeline,index}.js`。宿主内读会话/材料 → 裸 `ctx.llm` → 代码写 `RAW/conversations/<date>.md`、`last-ingest.json`、proactive（经单写者 store）、cycle JSON、`SNAPSHOT_LATEST.md`、`last-reflect.json`。
  - **不再 spawn headless 子进程，因此不再产生会话记录**——修掉「每天 04:00 ingest / 00:00 reflect 在会话列表多出一个窗口」的问题（headless 子进程虽不弹浏览器，仍会持久化一条 DSH 会话；实测 in-host 一次会话数 178→178，headless 对照 +2）。
  - 开关 `phases.ingestInHost` / `phases.reflectInHost`（volatile，缺省跟随 `phases.inHost`）；关/无 sessionQuery ⇒ headless 回退零变化。
- **in-host 看门狗超时**：`startInHostPhase` 到点（`inHostTimeoutMs`/`timeoutMs`，默认 30min）失败退避并释放串行槽，避免卡住的 runner 让四个 phase 全停摆；ingest 会话读取有每会话/整批预算超时。
- **ingest 空语料不写假日报**：有 `sessionQuery` 但 0 会话 ⇒ `empty-corpus` 跳过（不写 RAW、不记 state、下一拍可补）；有会话无真人仍按协议写「无新会话」。
- **phase 会话排除加固**：除 cwd∈dataRoot 外，再加 title/titleInput 首条 `[schedule@…触发` 与首条真人消息兜底，防 `phases.cwd` 配在 dataRoot 外时把协议正文当真人对话写进 RAW。
- **reflect 六问完整性**：某问非空但过短（<8 字）也判整期失败，绝不写出 5 问的半截 `SNAPSHOT_LATEST` 覆盖上期。
- **userName JSON 转义**：ingest/wiki 的 prompt JSON 示例对 userName 做 JSON 字符串转义，名字含 `"`/`\` 时示例仍合法。

### 修复（2026-11-29 · 独立审计发现）
- ingest prompt JSON 示例语法错误（缺逗号、`true|false|null` 非合法 JSON）已修——否则首日 ingest 会因坏 JSON 反复失败、当天 RAW 落空。
- `last-ingest.writesTo` 按实际写者标注（domain 单写者 store / 文件镜像双轨）；`assistantMessages` 计数移到「无真人被丢弃」判定后；`evolution_anchor` 写前折叠单行（F5 消费端不再只取首行）。
- 测试：`test/ingest-inhost.test.js` 24、`test/reflect-inhost.test.js` 13；全量 **493/493**。

## [1.2.5] - 2026-11-29

### 新增（2026-11-29 · C2 宿主内管线：lint + wiki 改「判断归 LLM、落盘归代码」）
- **C2 落地**（设计 `docs/DESIGN-C2-inhost-pipeline.md`）：lint 与 wiki 从「headless 子进程带 shell/文件工具照 prompt 跑」改为**宿主内代码编排 + 裸 `ctx.llm` 结构化判断**——确定性管道（读候选、老化/decay、白名单改写、写 VAULT/07-INDEX/08-LOGS、归一、冲突三分类应用、degraded 限流、5 条/周上限）全由代码落盘；LLM 只产结构化 JSON（受 schema + 出处链 + 防编造校验）。参照 Mem0/Graphiti/Letta/LangMem 的共识模式。
  - 新增 `lib/lint/{frontmatter,aging,schema,pipeline,index}.js`、`lib/wiki/{frontmatter,schema,pipeline,index}.js`。
  - **不弹 session**（裸 `ctx.llm.stream`，非 agent 回合）、**绕开 DSH 沙箱 grant 传播缺陷**（宿主内 `node:fs` 直写）、**token 更省**（无工具循环）。
  - **开关** `phases.inHost`（默认 `false`，volatile 现读）+ 逐 phase 覆盖 `phases.lintInHost`/`phases.wikiInHost`；缺省跟随全局。开⇒到期宿主内跑不 spawn；关/无 runner⇒headless 原路**零变化**。跳过（no-llm/no-candidates/vault-missing/missing-paths/disabled/instance-lock-not-owner/already-running）记 `skipped:true`、不刷 `lastRunAt`、不续拍，补偿可重试。
  - **独立审计问题全修**：lint M1–M4（archived 状态机回退、索引布局失配、别名/锚点误删、跳过记成功）与 wiki W1–W12（形状不对 JSON 静默吞周、基因重复登记、UPDATE 截断历史、重复键、无 fm 存量页、targetAssertion 截断口径、YAML 转义往返、日志刷屏、pid 误判、候选未排序、逐 phase 灰度、frontmatter 漂移）+ L1/L3/L6；均带变异验证的回归测试。
  - 两套 frontmatter 解析/写回下沉共享（lint 导出、wiki 引用），TTL 常量单一来源。
  - 测试：`test/lint-inhost.test.js`、`test/wiki-inhost.test.js` 等；全量 **455/455**。

### 新增（2026-11-29 · C2 续做：ingest + reflect 迁入宿主内，不再落会话记录）
- **背景**：ingest/reflect 仍 spawn `dsh --profile headless`，而 headless 会为每次触发**持久化一条会话记录**（title=协议首行）⇒ 桌面会话列表每天 04:00 / 00:00 各多一个"没人说过话的会话窗口"。迁到宿主内后裸 `ctx.llm` 跑，无 agent 回合 ⇒ 不产生会话记录。
- 新增 `lib/ingest/{sessions,schema,pipeline,index}.js`：宿主内**只读**读会话（`ctx.sessionQuery.listSessions/readSession` + `ctx.sessionProjectionCache` 判「昨天有没有真人 prompt」；排除子代理/phase/无真人会话）→ 裸 LLM 结构化摘要（主题/关键时刻/偏好/纠正/我做的事/风险/`moodLow`）→ **代码**渲染 `RAW/conversations/<date>.md`（空日逐字节写「-（无新会话）」）、`last-ingest.json`、proactive 状态（**经单写者 store**：domain 优先/文件镜像；`lastUserMessageAt` 只前进不回退、计数归零、`paused/energy/recentProactive` 不动）→ 日期级 state + 内容哈希幂等。
- 新增 `lib/reflect/{schema,pipeline,index}.js`：读 5 项周期材料（近 5 天 RAW / 07-INDEX / SOUL / ALAYA / 上期 cycle+SNAPSHOT）→ 裸 LLM 六问 + 住相 + 演化锚点 → **代码**写 cycle JSON + 覆盖 `SNAPSHOT_LATEST.md`（逐字对齐 `core/snapshot-digest` 解析器）+ `last-reflect.json`；5 天节流沿用宿主侧 `duePhases`（`minIntervalDays:5`），管线内再一道防御。
- 路由：`lib/phases/service.js` 的 in-host 路由表化（lint/wiki/ingest/reflect 各自开关/runner）；**in-host ingest 成功同样触发每日 RAW 事实安全网** `onIngestDone`（与 headless `code===0` 同口径，跳过不触发）。config 新增逐 phase 覆盖 `phases.ingestInHost`/`reflectInHost`（volatile，缺省跟随 `phases.inHost`）；`lib/proactive/index.js` 暴露单写者 store 句柄。
- 跳过口径与 lint/wiki 一致（M4）：`already-today` 记成功；`no-session-source`/`session-read-failed`/`no-llm`/`missing-paths`/`missing-materials`/`throttle-5d`/`disabled`/`instance-lock-not-owner`/`already-running` 记 `skipped:true` 且不刷 `lastRunAt`；坏 LLM 输出抛出（服务层退避），不写半截 RAW/cycle。
- 测试：`test/ingest-inhost.test.js`（16）+ `test/reflect-inhost.test.js`（11）；全量 **482/482**。真实隔离宿主跑一次 ingest：headless 对照 +2 条会话记录，in-host **+0**（审计 `inHost:true`、7 会话/9 真人消息、7.1s、无 `phase-spawn`），见 `docs/DESIGN-C2-inhost-pipeline.md` §12。

### 新增 / 修复（2026-11-28 P2.6 · 升级便利性：热重载无泄漏 / 能力探测 / 配置迁移留痕）
- **热重载无泄漏（计划 §3.7 硬指标）**：新增 `test/remount-cycle.test.js`，用真实 cordis 语义的 host doubles 跑**真实 `apply()`**，**连续 mount→dispose 3 次**断言：每次 dispose 后定时器清 / 连接关 / 监听摘 / 模块单例复位，第 3 次重挂状态正确（不残留旧实例）。含「安全网 catch-up 定时器 dispose 后不再烧 LLM」的**活体对照**证明，与「新 apply 先于旧 dispose」的乱序守卫用例。
- **跨挂载模块单例随 dispose 复位**（照 devMode 的 `mountSequence` 守卫模式，旧 dispose 不清新实例状态）：
  - `proactive/index.js` 新增 `resetProactiveRuntime()`：清 `inFlight` / `seenHumanMessageIds` / `deliveryChain`，作废 feishu `tokenCache`，清素材/主题 mtime 缓存；`proactiveRuntimeStats()` 供诊断/测试。
  - `proactive/feishu.js` `tokenCacheSize()`、`proactive/material.js` `clearMaterialCache()`/`materialCacheSize()`、`proactive/themes.js` `clearThemesCache()`/`themesCacheSize()`、`snapshot/inputs.js` `clearInputsCache()`/`inputsCacheSize()`（经 `snapshot/index.js` facade 暴露给 wiring）。
  - `lib/index.js` 挂载清理在守卫下调用上述复位；factMemory 主 store holder 改**身份守卫**复位（`getFactMemoryStore() === store` 才置 null），旧 dispose 不再误清新实例的 holder，自己的连接照常关。
- **phase 服务卸载彻底释放**：`lib/phases/service.js` 登记启动首拍/跑完续拍的一次性定时器，dispose 时清掉并加 `disposed` 标志双保险——修「`release()` 不把 `acquired` 置 false ⇒ 卸载后 stray 定时器仍可能起新 phase」的泄漏。不腰斩在途 phase 的既有语义不变。
- **能力探测注入**：`lib/index.js` 新增 `probeInject(deps, subsystem, cb)`——注入前探测必需服务，缺席记 `capability-degraded` 审计日志（subsystem + missing），再照常 `ctx.inject`（cordis required 语义 ⇒ 缺服务自然不跑回调，优雅降级不抛）。把「缺服务静默不挂载」变得可追溯（configForms 教训的推广）。新增 `test/capability-probe.test.js`（5 例）：极简宿主/缺 commands/缺 storageDomain/缺 agents·llm 均不抛且降级留痕，服务齐全不误报。
- **配置迁移留痕**：`lib/config.js` 新增 `CONFIG_SCHEMA_VERSION` 与纯函数 `migrateConfig(raw)`（只增迁移、产 notes、未知字段保留、用户显式值不静默改写）；`apply()` 见未版本化配置记 `config-migration` 日志，`mount` 日志带 `schemaVersion`。新增 `test/config-migration.test.js`（7 例）。
- **测试双打增强（向后兼容）**：`test/support/host-doubles.js` 的 `on` 改多监听（`handlers[event]` 仍指向最后注册者，旧测试不变），新增 `emit`/`listenerCount`/`dispose`（LIFO effect + 摘除本 ctx 全部监听，模拟 cordis fiber dispose），让「卸载=监听全摘」可断言。
- **冒烟脚本补热重载/卸载断言**：`RUNTIME/scripts/verify-blank-install.ps1` 在隔离 profile 里增加 ⑥：toggle patch `disabled` 触发真实 dispose/apply，断言卸载释放实例锁、重挂 mount 增加+锁回来。不装到用户 profile。
- **测试**：全量 `node --test` 通过（基线 348 + 本轮新增 17 = 365）。

### 修复（2026-11-28 P0 收尾 · F1 任务截断 / F2 路径错指 / 正文落盘 / E1·E2 边界加固）
- **F1 严重 · 四相任务正文只投递了协议的 30%～66%**：`extractPrompt` 原来取「第一个 ``` 围栏对」。四份 prompt 的外层围栏从未闭合、正文里又嵌了输出格式围栏 ⇒ 在第一个内层围栏处就截断：实测仅投递 30%（wiki）/ 27%（lint）/ 66%（ingest）/ 55%（reflect）。被丢掉的是 wiki 的 `08-LOGS` / frontmatter / memory-export、lint 的公式 / 白名单 / 老化、ingest 的「写格式」、reflect 的「输出 B」。改为显式哨兵 `<!--TASK:BEGIN-->` / `<!--TASK:END-->` 划区（哨兵在围栏**外面**），按哨兵取全文后只剥最外层围栏；老 prompt（无哨兵）回退「第一个围栏→EOF」。回归测试用「截断时物理上不可能出现」的尾段断言，不靠长度弱断言。
- **F2 中 · `{PKG}` 机制路径被改写成 `{DATA}`（四相全中）**：`lib/placeholders.js` 旧顺序先展开 `{PKG}`、再把文本里的包根替换成 dataRoot ⇒ 刚展开的 `{PKG}\docs\...` / `RUNTIME\scripts\...` / `RUNTIME\manas-system\PROTOCOL.md` 全指向人格目录下**不存在**的位置。改为先做「写死包根 → dataRoot」的兼容重写、再展开占位符；`{PKG}` 如实展开成包根（协议文件本就在包里，不在人格目录）。
- **新增 · 任务正文落盘（可审计）**：`lib/phases/service.js` 在 spawn 前把**即将投递的原文**写到 `<statePath>/phase-logs/<phase>-<YYYY-MM-DD>.task.txt`；落盘失败只记日志、绝不阻断 phase。这样 F1（截断）/ F2（错指）这类故障事后可逐字复盘，而不是只看退出码和子进程输出。
- **E1 中 · 哨兵必须独立成行**：`extractPrompt` 原用裸 `indexOf(TASK_BEGIN)` 取全文第一次出现 ⇒ 模板前言/正文里提一句 `<!--TASK:BEGIN-->` 就会被当成区段起点（实测返回垃圾）。改为按**行**扫描（`<!--TASK:BEGIN-->` / `<!--TASK:END-->` 必须独立成行，行首尾空白允许）；出现**多于一对**独立成行哨兵、孤立 END、END 在 BEGIN 之前 ⇒ **fail-closed**（抛错；注册路径 catch 后记 `read-prompt` 并跳过该 phase，执行路径报错退出），绝不静默取第一对。仅「恰好一个 BEGIN、没有 END」的半截文件沿用老格式回退（不让坏文件变成空任务）。
- **E2 中 · 缺外层收尾围栏时误删正文内层围栏**：`stripTaskFence` 旧实现只要末尾有一行 ``` 就剥，不校验是否真剥到开围栏 ⇒ 缺最外层收尾围栏时把正文里合法的**内层收尾围栏**删掉、破坏代码块。改为仅在「开围栏确实被剥掉」**且**「剩余围栏计数为奇数、末尾那条与开围栏真配对」时才剥收尾；否则正文原样保留。
- **测试**：`test/phase-task-delivery.test.js` 13 → **19 例**（E1 独立成行 / 前言误取 / 多对 fail-closed，E2 缺收尾 / 缺开围栏 / 正常成对）；全量 `node --test` **221/221 通过**（E1/E2 加固前基线 215）。

### 修复（2026-11-28 高危 · `ctx.effect` 语义写反导致事实抽取主路径不工作）
- **挂载瞬间关闭主 store / 清视图定时器**（独立审计 + 实测确认）：`lib/index.js` 的 factMemory 清理误写成 **body 形式** `ctx.effect(() => { clearInterval(viewTimer); setFactMemoryStore(null); store.close() })`。Cordis 4.1 的 `effect(fn)` 语义是「**立即执行 fn**，把 fn 的**返回值**当 disposer」⇒ 挂载瞬间就清视图定时器、关闭主 store、把 holder 置 null：`getFactMemoryStore()` 恒为 null ⇒ `lib/memory/idle-extract.js` 的事件驱动**主写入路径**每轮记 `fact-extract-skip reason:no-store`（实际不工作）、`.doubao-facts.json` 卡 `count:0`、每 10 分钟的视图刷新从不发生（召回工具走现开只读连接、安全网自开连接，所以平时不暴露）。改为 `ctx.effect(() => () => { …清理… }, 'doubao-fact-memory')`（setup 立即执行、返回清理函数）。同时逐个复核 `ctx.effect(` 用法：其余 3 处（安全网 / phase 服务 / schedule 清理钩子）已是"返回 disposer"形式，无需改。
- **测试双打语义修正（假绿根因）**：`test/support/host-doubles.js` 的 `effect(fn)` 原实现成**相反**的 "disposer 语义"（把 fn push 进数组、等 dispose 再执行 fn），与真实 Cordis 相反 ⇒ 既让"body 形式做清理"的错误写法永远看不到，也让正确写法（立即 setup + 返回清理）永远不执行清理。改为真实语义：`const d = fn(); if (typeof d === 'function') effects.push(d)`。据此修正 `RUNTIME/scripts/test-persona-config.mjs`：假 ctx 收集 disposer 并在块结束前 LIFO 执行，否则修好后 SQLite 句柄不关、Windows 上 `rmSync` 报 EPERM。
- **新增回归测试** `test/memory-store-lifecycle.test.js`（4 例，用真实 effect 语义双打）：mount 后 `getFactMemoryStore()` **非 null** 且 `count()` 可读、可 `insert`、holder 稳定；mount 时写出设置页视图 `.doubao-facts.json`；**dispose 后**才置 null 且 store 已关闭（句柄不可再用）；**端到端**——mount 后模拟 pre-step + idle，事件驱动抽取真的把事实写入主 store（旧 bug 下此处恒 `no-store` 跳过）。
- **P4 冲突 · `max-tokens` 空正文不再提前 break**（中等）：`lib/memory/llm-call.js` 区分「**正文空 + max-tokens**」（推理把输出预算吃光的同形状 ⇒ 与空响应同处理：记 `fact-llm-empty-response` 摘要、**继续降级**）与「**正文已出但被截断**」（JSON 不完整，换模型重试更划算 ⇒ 按偶发失败 break）。旧逻辑 `isModelUnavailable('max-tokens') === false ⇒ break` 会让主模型因预算烧光空正文时整次抽取直接失败、不换 fallback。`callOnce` 新增返回 `bodyEmpty` 供判定；`test/memory-extract-llm.test.js` 覆盖"空正文继续降级 / 有正文截断 break / 全链 max-tokens 空正文抛 empty-response"三种分支。
- **低 · 配置默认值与文档**：`factMemory.model.maxTokens` 默认 `800` 被"抽取预算下限 4000"架空（设置页显示 800、实际生效 4000）⇒ 默认改 `4000` 并注释说明该字段只能**上调**；README.md / README.en.md 配置表补 `factMemory.reasoningEffort`（含"**仅 `deepseek-*` 路由生效**"边界）/`factMemory.timeoutMs`/`factMemory.maxTokens` 三行。
- **测试**：`node --test` **215/215 通过**（旧记录 202/202 已过时；含本轮新增的 store 生命周期 4 例与 max-tokens 分支用例）。

### 新增（2026-11-28）
- **每日 RAW 事实安全网接线**（`lib/memory/safety-net.js` + `lib/phases/service.js` + `lib/index.js`）：事实写入在事件驱动 idle 抽取之外，再补一条**宿主侧确定性兜底**——`ingest` phase 成功退出（`code===0`）后，由 `done()` 的 `onIngestDone` 钩子（`fireIngestDone`，`Promise.resolve()` 非阻塞、失败只记日志）触发：读 `RAW/conversations/<date>.md` → `extractFactsFromText` → `openMemoryStore` + `upsertMemories`（幂等）→ 记 `state/fact-safety-net.json`。插件 mount 时也 catch-up 一次（补 DSH 关机期间漏掉的 RAW），新日期优先、单次最多 10 个文件、单文件失败不中断且下次重试；状态除 `processedDates`/`lastProcessedDate` 外还记内容哈希（ingest "当日覆盖"重写 RAW 时会重抽，不丢新事实）。LLM 走共享 `lib/memory/llm-call.js`（`ctx.llm` + `modelChainOf` 降级链，与 idle-extract 同口径，`callOnce` 从 idle-extract 纯搬移）。新配置 `factMemory.dailySafetyNet`（默认 `true`，volatile）；关掉则安全网完全不跑（不建库、不调 LLM），只剩事件驱动抽取 + 手工 upsert。新增 `test/memory-safety-net.test.js`（10 例）覆盖首次处理/重复跳过/新增日期续处理/覆盖重写重抽/单文件失败重试/开关关闭/mount catch-up/upsert 幂等/触发点语义。

### 修复（独立审计 P1–P5，2026-11-28）
- **P1 严重 · 事件驱动抽取在真实运行时基本不触发**：`idle-extract.js` 原把 `agent/pre-step` 的 `payload.messages` 当"累计历史含助手回复"。对照安装版源码（`dsh-agent-loop/src/agent.ts` preStep→`inbox.claim`、`inbox.ts` claim、`dsh-agent/src/runtime-types.ts`）确认：payload.messages 只是**本 step 新 claim 的 inbox 消息**（无历史、无助手），step 每轮重置 1，step≥2 无 steering 时 claim=空批。旧实现因此被空批刷空 transcript、按批计数漏武装。现改为：**跨 step 累积真人消息**（空批不清空）、**武装判据=本批含真人消息**（`source.kind==='user'`）、idle 时经真实 API **`agent.session.deriveMessages()`**（`dsh-session/src/index.ts`）读最近历史补上助手回复（读不到回退累积消息）。测试改用真实 payload 形状（删假绿 mock），证明多 step 轮仍抽取、连续纯聊天轮每轮抽取、助手回复进抽取输入。
- **P3 中 · `store.js` 事务原子性**：COMMIT 失败路径双重 `txDepth--` ⇒ depth=-1 永不再 BEGIN。现 depth 只在 finally 减一次；COMMIT 失败正确 ROLLBACK 归位（下次 insert 仍有事务、无孤儿 gist）；ROLLBACK 也失败 ⇒ 标记句柄失效，后续写抛错而非脏写。
- **P4 低 · `extract.js`**：非字符串字段不再 `String()` 强转入库（拒收）；`maxChars` 改为硬上限（单条超大消息截断到预算内）。
- **P5 低 · `recall.js`**：`hits` 改为**实际装填的事实**（`packGists` 返回 `packed`），不再 `candidates.slice(0, usedFactCount)`——聚合按 subject 重排会强化错 id。

### 文档
- **P2 中 · 每日安全网**：事件驱动 idle 抽取仍是事实的**主写入路径（自动、及时）**，`ingest` 只产 RAW 日报；每日 RAW 安全网现已接线（见上「新增」），`config.js` 注释、README.md / README.en.md、`extract.js`/`upsert.js`/`idle-extract.js` 注释、`RUNTIME/prompts/ingest.md` 与 `docs/PLAN-memory-timeliness.md` 已同步为「安全网已接线」口径。

## [1.2.4] - 2026-11-25

### 修复
- **`package.json` 带 BOM 导致插件不可用**：v1.2.3 用 PowerShell 写入时附带 UTF-8 BOM，DSH 读取报 `Unexpected token '﻿', "{ "name"... is not valid JSON`，插件显示「包不可用」。已移除 BOM（`package.json` 及两个 README 一并清理），并改用无 BOM 写入。

## [1.2.3] - 2026-11-25

### 文档 / 发布标准化
- **安装标准化**：README 主推**一条命令** `dsh plugin --profile desktop add <repo-url>`——DSH 自动拉取仓库、安装、应用 bundle patch，**不用手动 clone、不用改 yaml**；配置引导到设置页（选人格 / 填称呼 / 按需开子系统）。中英同步。
- **npm 元数据**：`package.json` 的 `repository.url` 改为 `git+https`，补 `homepage` / `bugs`；为 npm 发布做准备。
- 本地目录安装与 `cordis.patch.yml` 手写保留为开发/高级备选。

## [1.2.2] - 2026-11-24

**dev 协调模式 + 人格/指令边界清理。** 让"主 agent 协调、干净子代理开发/测试/审计"成为工具层强制的可靠工作流，并把人格与 DSH 指令的边界划清。

### 新增
- **dev 协调模式（`devMode`）**：主 agent 只对接协调，代码开发 / 测试验证 / 独立审计**各派一个干净上下文子代理，互不污染**。
  - **工具层强制**：主 agent 的代码 `edit`/`write` 被 guard 挡（模型无关，不靠提示词自觉）；写文档(`.md`)与 `pwsh` 保留；子代理不受影响。
  - **协调者 SOP 段**：devMode 时注入，显式规定三角色独立派发——测试不信任开发自述、审计只看代码本身。
  - **UI 开关（设置页）+ 斜杠命令 `/dev` `/chat`**：运行时切换并持久化，开得了也关得掉。
  - 子代理天然**无人格、可用 `recall_memory`**（实测验证）；独立审计能抓出主 agent 自测漏掉的缺陷。
  - 诚实边界：`pwsh` 为安全主动保留给有上下文的主 agent，是已知残留旁路；`edit`/`write` 主路径硬挡。
  - **协调者 SOP 文案外置为 `.md`**：文案维护与代码解耦——改文案=编辑 `.md`（放行），改代码逻辑仍强制派子代理。每次读取、编辑即生效，读失败/空内容优雅兜底并留日志。

### 变更
- **人格/指令边界清理**：插件默认**不再生成工作区根 AGENTS.md**（`personaEntry.enabled` 默认 `false`）。人格走 system section 注入、开发 SOP 走各项目目录 AGENTS.md、记忆走工具——插件不再写 DSH 会自动加载的根文件，避免插件/宿主边界模糊。
- **人格家文件改名 `PERSONA.md`**（原 `IDENTITY/AGENTS.md`）：AGENTS.md 是 DSH 指令约定名，人格内容不占用；PERSONA.md 与 SOUL/IDENTITY/USER 并列，按需读。

### 修复
- **devMode 挂载脱离 factMemory 依赖**：原误嵌在 factMemory 分支 + 建库 try 内，factMemory 关闭或建库失败会令整套强制机制静默失效；改为独立挂载（由独立审计子代理抓出并回归测试锁定）。

## [1.2.1] - 2026-11-23

### 优化
- **人格节选段加 `isRoot` 闸门**：子代理与 phase 会话不再注入 ~1,000 tok 的人格前缀（与住相段、事实引导段的闸门一致）。子代理派发更轻盈，主对话注入不变。无 agent 上下文时保留注入，不误伤主请求。

### 文档
- 哲学长文「前向传导」更正为规范术语「前向传播」（forward propagation）。

## [1.2.0] - 2026-11-22

**记忆系统工程化重构：模块化分层存储 + 工具式按需召回。** 把存储层一次重构为分层、可插拔的模块化架构，并把事实召回做成独立于住相的按需工具。

### 新增
- **工具式召回通道**：`recall_memory(query, max_tokens?, deep?)` 按当前问题召回相关事实（精简事实卡）；`memory_get(id)` 取某条全量 + 出处。对齐 Letta / OpenClaw / Claude / DSH 的工具检索范式，**独立于住相**，服务日常会话、跨会话长期。
- **存储分层（schema v2）**：`memory_gist`（轻：三元组 + 强度/温度）与 `memory_detail`（重：原话 + 出处）物理分层，`memory` 降为兼容视图。召回只回 gist + 同主语实体聚合，出处按需取——约 5× token 节省。
- **温度分层**：默认召回 core(钉住) + active；沉底（dormant/archived）记忆 `deep=true` 才查。
- **可插拔检索接口**（`retrieval.js`）：Retriever 接口 + 字面实现；语义/混合/图检索预留同接口扩展点。
- **版本化迁移**（`schema.js`）：v1 单表自动无损迁移到 v2；未来加列/表追加迁移步骤即可。

### 变更
- **住相恢复纯人格映射**：移除 1.1.0 误接的事实召回输入（住相是抽象人格投影，不是记忆检索）。事实召回改由独立工具承担。
- 记忆模块按职责拆分：`schema` / `dynamics` / `store` / `retrieval` / `recall` / `tools`，公共 API 稳定。
- 原理图与详情页更新为"工具召回"架构。

### 修复
- 嵌套事务（supersede 包 insert）导致回滚异常 → 事务改为可重入。
- `created_at` 误放 detail 层导致衰减年龄回退失效（永不衰减）→ 归位 gist。

### 质量
- 活库 v1→v2 迁移无损验证；真实召回验证；全量测试 100/100。

## [1.1.0] - 2026-11-22

**记忆系统升级：双层记忆。** SQLite 成为事实记忆的权威存储，wiki 从它抽象人格材料——记忆与人格之间建立起单向、可追溯的源流关系。

### 新增
- **SQLite 事实记忆层**（`lib/memory/`）：用 Node 内置 `node:sqlite`（零原生依赖），WAL 跨进程读写，挂载时自动建库 + 迁移。精确存储事实 / 偏好 / 事件 / 纠正，三元组 + 出处 + 有效期。
- **遗忘机制**：可召回度 `R = 重要度 × exp(-Δt/半衰期)`，按类型设半衰期；召回强化（越用越难忘）；三阶段遗忘（dormant → archived）。**遗忘只降召回权重，记录与出处永不物理删除**；身份级事实可钉住免衰减。
- **住相事实召回**：每轮住相新增第 6 项输入 `relevant_facts`，排序 `0.2·字面 + 0.8·强度`（与主题召回同基底），命中即强化；库缺席时无损降级。
- **ingest 广覆盖抽取**：每日摘要之外，把对话抽成带原话与出处的结构化记忆入库（`memory-upsert.mjs`）；冲突自动作废留历史、重复跳过、缺原话拒收。
- **wiki 从记忆抽象**：每周 wiki 从「固化记忆」（重要度≥0.6 ∧ 召回≥2 ∧ 龄≥7 天）抽象人格材料（`memory-export.mjs`），断言带 `memory#<id>` 出处链。
- **lint 衰减批处理**（`memory-decay.mjs`）：周期推进遗忘 + 折半命中计数。
- **设置页事实浏览**：开关 + 按重要度排序的记忆清单（host 写视图文件，client 读取）。
- **开关** `factMemory.enabled`（默认开）：挂载自动建库；关闭则完全不碰 SQLite，抽取/衰减/导出脚本均由状态标志闸门控制。

### 变更
- 住相生成提示词新增「相关事实记忆」段。
- `WikiMeta-Schema` 的 `来源` 字段支持 `memory#<id> · <source_ref>` 出处链。
- 原理图与详情页更新为双层记忆架构。

### 质量
- 防编造结构守卫：每条记忆强制原话 + 出处；低置信 → 低重要度 → 衰减自清洁（遗忘机制即质量过滤器，无人工审核闸门）。
- 离线测试覆盖存储 / 召回 / 入库 / 导出 / 跨进程 WAL / 中文 FTS5 / 遗忘曲线。

## [1.0.5] - 2026-11-22

### 修复
- **主动搭讪判重加 24 小时窗口**：原逻辑只看最近两条记录、无时间窗，导致几天前的旧记录把同一动机连挡数日（表现为"有劲、也没最近说过，就是不开口"）。现在超过 24h 的记录不再参与判重，坏时间戳不锁死发送。

## [1.0.4] - 2026-11-21

### 变更
- 仓库只承载**定性结论**：内部实验数据作为核心资产不随仓库分发，README/文档中的实验数字清理为定性描述。
- 发布整理为单 commit、移除开发历史与真实标识符。

## [1.0.0] - 2026-11

### 新增
- 人格记忆系统首个公开版本：机制与人格数据分离。
- **Wiki 四相**（ingest / wiki / lint / reflect）+ 末那识，headless 子进程静默调度、可审计。
- **主动搭讪**：能量 / 时段 / 动机判定，插件内生成与投递。
- **每轮住相**：第一人称视角注入 system prompt。
- **JitRL**：搭讪主题优势调制 + 记忆召回信用（不训练、零额外调用；内部实验验证）。
- 自定义设置页、桌面版（DSH Desktop）适配、空置人格骨架模板。

[1.2.4]: https://gitee.com/hamapiface/dsh-doubao-memory
[1.2.3]: https://gitee.com/hamapiface/dsh-doubao-memory
[1.2.2]: https://gitee.com/hamapiface/dsh-doubao-memory
[1.2.1]: https://gitee.com/hamapiface/dsh-doubao-memory
[1.2.0]: https://gitee.com/hamapiface/dsh-doubao-memory
[1.1.0]: https://gitee.com/hamapiface/dsh-doubao-memory
[1.0.5]: https://gitee.com/hamapiface/dsh-doubao-memory
[1.0.4]: https://gitee.com/hamapiface/dsh-doubao-memory
[1.0.0]: https://gitee.com/hamapiface/dsh-doubao-memory