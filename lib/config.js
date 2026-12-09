/**
 * 配置模式（Config schema）
 *
 * ⚠️ 为什么要写这个文件：DSH 的 Settings 表单是**从 Host 插件的 Config 派生**的。
 *    只声明 `.volatile()` 的字段才会出现在表单里（见 @deepseek-ai/dsh-settings README）。
 *    没有 Config 导出 ⇒ 设置页拿不到任何字段。
 *
 * ⚠️ 为什么 vendor 了 schemastery（node_modules/@deepseek-ai/schemastery）：
 *    插件是**链接安装**在 profile 的 node_modules 下，裸导入 `@deepseek-ai/schemastery`
 *    在运行时解析不到 DSH 安装目录里的那份。schemastery 用 `Symbol.for('schemastery')`
 *    认 schema，所以多份副本互通，vendor 一份是安全的。
 *
 * ⚠️ Schema 必须**完整描述现有配置**：DSH 激活条目时会用这份 schema 校验 config。
 *    漏掉的字段会被丢弃或被判非法，把线上能跑的组合打断。
 */

import z from '@deepseek-ai/schemastery'
import { SOLIDIFY_CONFIG_DEFAULTS } from './core/solidify.js'

/**
 * 当前配置 schema 版本（2026-11-28 · P2.6 升级便利性）。
 *
 * 升级迁移的锚点：字段改名/改默认值时，按版本号写"只增迁移"（migrateConfig），
 * 老 profile 配置自动迁到新 schema，迁移时记日志，不静默丢配置。
 * 旧配置没写 schemaVersion ⇒ 视为 0（未版本化），迁到当前版本。
 * ⚠️ 改这个值时必须同时在 migrateConfig 里补对应的迁移步骤。
 */
export const CONFIG_SCHEMA_VERSION = 1

/** 人格设定：用户手填，保存后生成本地人格文件 */
export const personaSchema = z.object({
  /**
   * 用哪个**已存在**的人格（$DSH_HOME/personas/<id>）。
   * 留空 = 用 dataRoot / 按 assistantName 找。
   */
  activeId: z.string().default('').volatile().description('人格 · 选择已存在的人格'),
  /**
   * 新建一个人格（$DSH_HOME/personas/<id>）。
   * ⚠️ 同名目录已存在时**拒绝创建**，绝不覆盖。
   * 建成功后把这里清空，改用 activeId。
   */
  newId: z.string().default('').volatile().description('人格 · 新建（同名已存在则拒绝）'),
  /** 人格 · 他对我的称呼（协议里的 {USER}） */
  userName: z.string().default('用户').volatile().description('人格 · 他对我的称呼'),
  /** 人格 · 我的名字（协议里的 {ASSISTANT}） */
  assistantName: z.string().default('助手').volatile().description('人格 · 我的名字'),
  /** 人格 · 一句话自我定位 */
  selfDescription: z.string().default('').volatile().description('人格 · 一句话自我定位'),
  /** 人格 · 性格特质，3-6 条 */
  coreTraits: z.array(z.string()).default([]).volatile().description('人格 · 性格特质'),
  /** 人格 · 说话风格 */
  tone: z.string().default('').volatile().description('人格 · 说话风格'),
  /** 禁忌 / 边界 */
  taboos: z.array(z.string()).default([]).volatile().description('人格 · 禁忌与边界'),
  /**
   * 强制覆盖手写文件（默认 false）。
   * 只覆盖生成器自己写的文件时不需要它；要连手写的 SOUL.md 一起换掉才打开。
   * 打开后每次保存都会重写，覆盖前会在 IDENTITY/SNAPSHOTS/ 留 .bak。
   */
  regenerate: z.boolean().default(false).volatile().description('人格 · 强制覆盖手写文件（会备份）'),
  /**
   * 主对话 persona section 是否注入 SNAPSHOT_LATEST.md（末那识周期总结）的
   * 有界节选（住相块 + 六问摘要 ≤500 字符，计入总预算，SOUL 节选相应让位）。
   * 文件缺失 / 首期空模板 ⇒ 优雅退空。⚠️ 这是 5 天一次的周期总结，
   * 不是 per-turn 住相（那个走 snapshot 子系统，不受本开关影响）。
   * volatile ⇒ 设置页开关下一次请求即生效（persona-prompt 每次组装现读），不重启。
   */
  includeSnapshot: z.boolean().default(true).volatile().description('人格 · 注入末那识周期总结节选（SNAPSHOT_LATEST ≤500 字符）'),
})

/** 某个子系统用的模型路由 */
export const modelRefSchema = z.object({
  // provider / model 标成 volatile：设置页要能把它们做成下拉并可写。
  // 写完不用重启——调用方每次生成时用 getModel() 现读。
  provider: z.string().default('minimax-cn').volatile().description('搭讪 · provider'),
  model: z.string().default('MiniMax-M3').volatile().description('搭讪 · 模型 id'),
  /** 该模型自己的输出预算（思考模型需要更多） */
  maxTokens: z.number().min(1).default(160),
})

/** 住相自己的模型（与搭讪分开描述，设置页才分得清） */
export const snapshotModelSchema = z.object({
  provider: z.string().default('minimax-cn').volatile().description('住相 · provider'),
  model: z.string().default('MiniMax-M3').volatile().description('住相 · 模型 id'),
  maxTokens: z.number().min(1).default(160),
})

/** 事实抽取用的模型（S2 事件驱动；留空 ⇒ 跟住相模型，再缺省 minimax-cn/MiniMax-M3） */
export const factExtractModelSchema = z.object({
  provider: z.string().default('').volatile().description('事实抽取 · provider（空=跟住相模型）'),
  model: z.string().default('').volatile().description('事实抽取 · 模型 id（空=跟住相模型）'),
  /**
   * 该模型自带的输出预算。
   * ⚠️ 实际生效值是 `Math.max(本值, factMemory.maxTokens 下限 4000)`（见
   * lib/memory/llm-call.js）：推理模型的 reasoning + 正文共用预算，低于 4000 会被推理吃光
   * ⇒ 正文空。所以本字段只有**上调**（如 v4-pro 8000）才有意义；默认值给 4000 与
   * 实际生效值一致（旧默认 800 被下限架空，设置页显示 800 却是 4000，误导）。
   */
  maxTokens: z.number().min(1).default(4000).description('事实抽取 · 该模型自带输出预算（只能上调，实际生效 ≥ 4000）'),
})

/** 降级链条目：模型 + 可选预算覆盖 */
export const fallbackModelSchema = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  maxTokens: z.number().min(1).default(160),
})

/**
 * manas / llm-wiki（四个 phase）用的模型。
 * 四个 phase 是 schedule 创建的会话，DSH 的 schedule 不直接收模型参数
 * （`ScheduleSessionCreateSpec` 只有 cwd / agentPreset），
 * 所以这里配的是「插件创建会话后替它选模型」的路由。
 */
export const phaseModelSchema = z.object({
  /** follow = 跟随主对话模型；custom = 用下面的 provider/model */
  mode: z.union(['follow', 'custom']).default('follow').volatile()
    .description('Phase 模型 · 跟随主模型 / 单独指定'),
  provider: z.string().default('').volatile().description('Phase 模型 · provider（custom 时用）'),
  model: z.string().default('').volatile().description('Phase 模型 · 模型 id（custom 时用）'),
})

export const Config = z.object({
  enabled: z.boolean().default(true),

  /**
   * 配置 schema 版本（2026-11-28 · P2.5 扩展性）。
   *
   * 升级迁移的锚点：未来字段改名/改默认值时，按这个版本号写"只增迁移"
   * （见 docs/PLAN-full-review-isolation.md §3.7），老 profile 配置自动迁到新 schema，
   * 不静默丢配置。现在恒为 1；旧配置没写它 ⇒ 取默认 1，直接可用。
   * 非 volatile：它是迁移锚点，不是用户日常开关，不进设置表单。
   */
  schemaVersion: z.number().min(1).default(CONFIG_SCHEMA_VERSION).description('配置 schema 版本（升级迁移锚点）'),

  /** JitRL 总开关（2026-11-19）：记忆召回信用 + 搭讪主题优势调制 */
  jitrlEnabled: z.boolean().default(true).volatile().description('JitRL · 总开关（召回信用 + 搭讪调制）'),

  /**
   * SQLite 事实记忆（v1.1.0）——与 `memory`（wiki 四相）是两回事。
   * 开启后插件挂载时**自动建库**（<dataRoot>/RUNTIME/memory/memory.db），非致命：
   * 建库失败只记日志，不影响 wiki/住相/搭讪。关掉则完全不碰 SQLite。
   */
  factMemory: z.object({
    enabled: z.boolean().default(true).volatile().description('事实记忆 · SQLite 存储（挂载自动建库）'),
    /**
     * 事件驱动抽取（S2，2026-11-28）：一轮对话结束（agent idle）且本轮有真人发言时，
     * 从 session 读最近历史，用聚焦短 prompt 抽事实直接入库（每轮一次 + 哈希去重）。
     * 这是事实的**主写入路径（自动，及时）**。
     * 关掉 ⇒ 不再逐轮自动抽事实；每日 ingest 成功后的 **RAW 安全网**仍会兜底
     * （见下面的 `dailySafetyNet`），另有手工 upsert（memory_upsert 工具 / memory-upsert.mjs）。
     * volatile ⇒ 设置页点了就生效，不用重启。
     */
    extractOnIdle: z.boolean().default(true).volatile().description('事实记忆 · 事件驱动抽取（对话空闲自动抽事实入库）'),
    /**
     * **每日 RAW 事实安全网**（2026-11-28 接线，默认开）。
     *
     * 宿主侧**确定性触发**：ingest phase 成功退出（`code===0`）后读
     * `RAW/conversations/<date>.md` → 聚焦抽取 → 幂等 upsert 入库；
     * 插件 mount 时也会 catch-up 一次（补 DSH 关机期间漏掉的 RAW）。
     * ⇒ 即使事件驱动 idle 抽取漏了/被关，事实也最多滞后一天，不会整天不进库。
     *
     * 去重状态在 `<stateDir>/fact-safety-net.json`（processedDates + 内容哈希）；
     * 单文件失败不中断、下次重试；每次最多补抽 10 个文件（新日期优先）。
     * 关掉 ⇒ 只剩事件驱动抽取 + 手工 upsert。volatile ⇒ 设置页点了就生效。
     */
    dailySafetyNet: z.boolean().default(true).volatile().description('事实记忆 · 每日 RAW 安全网（ingest 成功后从 RAW 补抽入库）'),
    /**
     * 固化闸门（2026-11-28 · P2-F3）：SQLite 事实上升为 wiki 人格材料的判据。
     *
     * 旧库级默认（0.6 / 召回≥2 / 龄≥7天）在活库上恒 0 产出（recall_count 全 0、
     * 库龄不足）⇒ wiki 从未拿到 SQLite 材料。这里把闸门做成**可配**，默认下调为
     * 0.6 / 0 次 / 3 天（minRecall 起步必须 0：设 1 仍是 0 产出）。
     *
     * 传递：宿主挂载/设置更新时写 `<stateDir>/fact-memory.config.json`，
     * memory-export.mjs 无 CLI 旗标时读它；CLI 旗标仍最高优先。
     * 严格闸门 0 候选时导出脚本降级按重要度取 top-≤20（degraded:true，
     * 每条 solidified:false）——degraded 候选只进 02-USER/04-INSIGHTS，
     * 不进 01-IDENTITY 人格断言。volatile ⇒ 设置页改了立即生效（经标志文件传递）。
     */
    solidify: z.object({
      minImportance: z.number().min(0).max(1).default(SOLIDIFY_CONFIG_DEFAULTS.minImportance)
        .volatile().description('事实记忆 · 固化闸门：最低重要度（0~1）'),
      minRecall: z.number().min(0).default(SOLIDIFY_CONFIG_DEFAULTS.minRecall)
        .volatile().description('事实记忆 · 固化闸门：最低召回强化次数（0=不要求召回）'),
      minAgeDays: z.number().min(0).default(SOLIDIFY_CONFIG_DEFAULTS.minAgeDays)
        .volatile().description('事实记忆 · 固化闸门：最低入库天数'),
    }).default({}),
    /**
     * 抽取调用的思考强度（2026-11-28 修：默认 off 关思考）。
     *
     * DSH 在调用方省略 `reasoningEffort` 时会按适配器默认**物化成 `high`**
     * ⇒ 大 RAW 上 reasoning 吃光 4000 输出预算、`stop_reason=max_tokens`、正文块没开始
     * ⇒ 只收到 reasoning 块 ⇒ text=''、failure=null ⇒ 报 `reasoning-only` 空响应。
     * 显式 `off`（deepseek 适配器映射成 `thinking:{type:'disabled'}`）后 4/4 份大 RAW
     * 出合法 JSON；`low` 无效。
     *
     * 可选值 = 适配器广告的 efforts（现为 off/low/high/max）。
     * ⚠️ 只有 `deepseek-*` 路由会真的传下去（见 lib/memory/llm-call.js）：
     *    不广告 reasoning 的路由传了会被 runtime 判 UNSUPPORTED_REASONING_EFFORT。
     * volatile ⇒ 设置页改了立即生效（两处调用方按函数现读）。
     */
    reasoningEffort: z.union(['off', 'low', 'high', 'max']).default('off')
      .volatile().description('事实记忆 · 抽取思考强度（off=关思考，防预算被 reasoning 吃光）'),
    /** 单次抽取调用超时（毫秒，真 abort） */
    timeoutMs: z.number().min(1).default(30000).description('事实记忆 · 抽取单次超时（ms）'),
    /** 抽取输出预算**下限**（reasoning + 正文共用；模型自带更大值仍可上调） */
    maxTokens: z.number().min(1).default(4000).description('事实记忆 · 抽取输出预算下限（token）'),
    /**
     * 召回检索策略（2026-11-28 · P2.5 扩展点接线）。
     *
     * 召回编排器（memory/recall.js）只依赖 Retriever 接口（retrieve(query, gists)→附 sim），
     * 这里选哪个实现：
     *  - 'lexical'（默认）：字面 charOverlap，零依赖零调用（现成）。
     *  - 'semantic'：embedding 余弦（规划中，SemanticRetriever 尚未实装）。
     *    选它而实现缺席 ⇒ **优雅降级回 lexical + 记日志，不抛**（见 memory/retrieval.js
     *    的 resolveRetriever）。于是"换检索策略"只改这一个配置项，不动编排器。
     * volatile ⇒ 设置页改了立即对下一次召回生效（工具每次现读）。
     */
    retriever: z.union(['lexical', 'semantic']).default('lexical').volatile()
      .description('事实记忆 · 召回检索策略（lexical=字面；semantic 未实装时自动降级 lexical）'),
    /** 抽取用的模型（不配 ⇒ 跟住相模型，再缺省 minimax-cn/MiniMax-M3） */
    model: factExtractModelSchema,
  }).default({}),

  /** 数据根目录；null = 包根。指到别处 = 这个包只提供机制，不带记忆。 */
  dataRoot: z.string().default(null),
  /** 状态目录；null = <dataRoot>/RUNTIME/state */
  stateDir: z.string().default(null),
  /** 人格库根目录；null = $DSH_HOME/personas */
  personasRoot: z.string().default(null),

  /** 人格设定（可volatile，保存后触发生成） */
  persona: personaSchema,

  /** manas / llm-wiki 的模型路由 */
  phaseModel: phaseModelSchema,

  /** 主动搭讪 */
  proactive: z.object({
    enabled: z.boolean().default(true),
    model: modelRefSchema,
    fallbackModels: z.array(fallbackModelSchema).default([]),
    pollIntervalMs: z.number().default(600000),
    /**
     * 一天最多主动几次 —— **已废弃**（2026-11-18 用户定「搭讪不设额度」）。
     *
     * 判定逻辑不再读它；字段保留只为兼容老记录。
     * ⇒ 「搭讪不设额度，只根据搭讪条件判断」——
     *    真正的闸门是：免打扰时段、劲头、最小间隔(90分)、未回上限、动机去重。
     *
     * ⚠️ schemastery **没有** `.nullable()`，也没有 `z.null()` 构造器
     *    ⇒ 可空标量只能用 `z.union([z.number(), z.any()])` 表达。
     */
    maxPerDay: z.union([z.number(), z.any()]).default(null),
    maxUnanswered: z.number().default(2),
    /** 两条主动消息之间的最小间隔（毫秒，默认 90 分钟）—— 2026-11-17 加 */
    minGapMs: z.number().default(5400000),
    /**
     * 空闲宽限期（毫秒，{min,max} 区间内随机）—— 2026-11-28 · P2.5 补声明。
     *
     * 代码消费：proactive/index.js tryProactive 的 `cfg.idleGraceMs.min/max`（确认用户真走开）。
     * 此前 schema 未声明 ⇒ 设置页保存（simplify）会把它丢掉、用户改了静默失效。
     * 默认值与 proactive/index.js DEFAULTS.idleGraceMs **逐字一致**（30000/90000）⇒ 行为零变化。
     * ⚠️ 非 volatile：消费方在 mount 时把 config 摊进 cfg 快照后按 `.min/.max` 直读，
     *    标 volatile 会变成引用对象（无 .min/.max）⇒ 反而打断消费。要运行时改需另接 getter，
     *    那会动搭讪判定逻辑（本次禁止）⇒ 保持非 volatile。
     */
    idleGraceMs: z.object({
      min: z.number().min(0).default(30000),
      max: z.number().min(0).default(90000),
    }).default({ min: 30000, max: 90000 }).description('搭讪 · 空闲宽限期区间（ms，随机）'),
    /**
     * 每日劲头抽取区间（{min,max}，0~1）—— 2026-11-28 · P2.5 补声明。
     * 代码消费：proactive/decide.js `cfg.energyRange ?? {min,max}`（每天一抽）。
     * 默认与 DEFAULTS.energyRange 一致（0.15/0.85）⇒ 行为零变化。非 volatile（理由同 idleGraceMs）。
     */
    energyRange: z.object({
      min: z.number().min(0).max(1).default(0.15),
      max: z.number().min(0).max(1).default(0.85),
    }).default({ min: 0.15, max: 0.85 }).description('搭讪 · 每日劲头区间（0~1）'),
    /**
     * 免打扰时段（{start,end}，HH:MM，支持跨零点）—— 2026-11-28 · P2.5 补声明。
     * 代码消费：proactive/decide.js `state.quietHours ?? cfg.quietHours`（inQuietHours）。
     * 默认与 DEFAULTS.quietHours 一致（23:00→08:00）⇒ 行为零变化。非 volatile（理由同 idleGraceMs）。
     */
    quietHours: z.object({
      start: z.string().default('23:00'),
      end: z.string().default('08:00'),
    }).default({ start: '23:00', end: '08:00' }).description('搭讪 · 免打扰时段（HH:MM，可跨零点）'),
    /**
     * ── 三层机制（DESIGN-proactive-3layer.md）─────────────────────────
     *
     * `pipeline: classic | three-layer`：**默认 classic**（老逻辑，行为零变化），
     * 灰度开三层。每层可单关（needs/cadence/queue/gather 各自的 enabled）。
     * ⚠️ pipeline 是挂载时快照（改了要重载插件），灰度性质如此。
     */
    pipeline: z.union(['classic', 'three-layer']).default('classic')
      .description('搭讪 · 管线（classic=旧逻辑；three-layer=三层灰度）'),
    /** Layer 1 · Utility：截断正态 energy + 素材库存/久未联系 → 效用门 */
    needs: z.object({
      enabled: z.boolean().default(true).description('搭讪 · Utility 层开关'),
      /** 效用门限 θ_u（0~1）：低于它就不说（去囤料） */
      theta: z.number().min(0).max(1).default(0.4).description('搭讪 · 效用门限 θ_u'),
      /** 每日劲头分布：clip(Normal(mean,sd), min, max)；energyRange 显式给的范围优先作截断边界 */
      energyDist: z.object({
        mean: z.number().min(0).max(1).default(0.5),
        sd: z.number().min(0).default(0.18),
        min: z.number().min(0).max(1).default(0.15),
        max: z.number().min(0).max(1).default(0.85),
      }).default({ mean: 0.5, sd: 0.18, min: 0.15, max: 0.85 }).description('搭讪 · 劲头分布（截断正态）'),
      /** 参考库存：未消费种子数达到它就算"有料" */
      M_ref: z.number().min(1).default(3).description('搭讪 · 素材参考库存 M_ref'),
    }).default({}),
    /** Layer 2 · Cadence：非应答退避 + 抖动、长静默只解 minGap、可选每日上限 */
    cadence: z.object({
      enabled: z.boolean().default(true).description('搭讪 · Cadence 层开关'),
      /**
       * ── 节奏拨盘（DESIGN-proactive-anchor-cadence.md §2.2）──────────
       *
       * `tier` 是**拨盘开关**：给了合法档位才启用「锚点保底 + 四档间隔」；
       * 不给（或 classic 管线）⇒ 老口径零变化（`decide` 的 `dialOn` 门）。
       *
       * 四档 → 基础间隔：very-frequent ~1h / **frequent ~3h** / normal ~1d / infrequent ~4d
       * （对标 Nomi；本用户 = 孤独用户，默认调高到 frequent）。
       * ⚠️ 非 volatile（判定在挂载快照上跑，改档位要重载插件——灰度期如此）。
       */
      tier: z.union(['very-frequent', 'frequent', 'normal', 'infrequent']).default('frequent')
        .description('搭讪 · 节奏档位（very-frequent≈1h / frequent≈3h / normal≈1d / infrequent≈4d）'),
      /** 拨盘单关（false ⇒ 即使给了 tier 也回老口径；保留逃生门） */
      dial: z.boolean().default(true).description('搭讪 · 节奏拨盘开关（false=回老口径）'),
      /** 不回则有效间隔 ×该倍数（Nomi 同款；默认 2） */
      backoffFactor: z.number().min(1).default(2).description('搭讪 · 未应答退避倍数'),
      jitterMs: z.number().min(0).default(90000).description('搭讪 · 退避抖动幅度（±ms）'),
      longSilenceDays: z.number().min(0).default(7).description('搭讪 · 长静默天数（只解 minGap）'),
      /** 日上限（孤独档 3/天；`null` = 老口径不设额度） */
      capPerDay: z.number().min(1).default(3).description('搭讪 · 拨盘日上限（条/天，默认 3）'),
      /**
       * 小时上限（P3-1 审计：默认 3 → **2**，让闸可达）。
       * 最小基础间隔 very-frequent(1h)×孤独度因子 0.5 = 30min ⇒ 任意 60min 最多 2 条，
       * 旧默认 3 永不触发（死闸）；2 = 一小时内第 3 条被拦。
       */
      capPerHour: z.number().min(1).default(2).description('搭讪 · 拨盘小时上限（条/小时，默认 2）'),
      /** 空白锚：沉默多少小时算"一天没见"（默认 12） */
      blankHours: z.number().min(1).default(12).description('搭讪 · 空白锚沉默阈值（小时）'),
      /** 固定时点锚（'HH:MM' 列表；空数组 = 只保留早/晚两个时间锚） */
      anchorTimes: z.array(z.string()).default(['12:30']).description('搭讪 · 固定时点锚（HH:MM 列表）'),
      /** 情绪锚的最低劲头（低于它只靠时间/空白锚） */
      emotionMinEnergy: z.number().min(0).max(1).default(0.5).description('搭讪 · 情绪锚最低劲头'),
      maxPerDay: z.union([z.number(), z.any()]).default(null).description('搭讪 · 可选每日上限（null=不设额度）'),
      maxPending: z.number().min(1).default(6).description('搭讪 · 队列最多挂几条'),
      maxReplan: z.number().min(0).default(2).description('搭讪 · 到点重裁决最多重排几次'),
      graceMs: z.number().min(0).default(7200000).description('搭讪 · dueAt 过后容忍多久（超了撤回）'),
      deferMs: z.number().min(0).default(300000).description('搭讪 · 一次重排把 dueAt 推后多久'),
      /**
       * 素材过载软抑制（P2-2 / 设计 §3.6）：`freshSeedCount > gather.M_high` 时才生效，
       * **不是**平常额度（用户规则：搭讪不设额度）。
       *  - dripFactor：有效 minGap × 倍数，且相邻发送至少隔这么多天（默认 2 ⇒ 隔天而非日更）；
       *  - overloadMaxPerDay：过载时当日最多几条（默认 1）。
       */
      dripFactor: z.number().min(1).default(2).description('搭讪 · 素材过载时间隔放大倍数/天数'),
      overloadMaxPerDay: z.number().min(1).default(1).description('搭讪 · 素材过载时当日软上限'),
    }).default({}),
    /**
     * 关系参数（DESIGN-proactive-anchor-cadence.md §2.2 的"孤独度"）。
     *
     * 只调**频率因子**，不硬顶：`factor = 1.5 - loneliness`（夹 [0.5,1.5]）。
     * 默认 0.5 ⇒ ×1.0；调高 ⇒ 更频繁（孤独用户研究：每天聊一次可小幅降孤独，
     * 但高度孤独者可能更警惕 ⇒ 频率要"够多但不压迫"）。
     */
    relationship: z.object({
      loneliness: z.number().min(0).max(1).default(0.5)
        .description('搭讪 · 孤独度（0~1，越高主动越频繁；0.5=不调）'),
    }).default({}),
    /** Layer 3 · 可修订队列：选中先入队、到点重裁决（不硬发） */
    queue: z.object({
      enabled: z.boolean().default(true).description('搭讪 · 可修订队列开关'),
    }).default({}),
    /** Layer 4 · 低能量囤料：agent.followup 让 agent 搜一条关系向素材入库 */
    gather: z.object({
      enabled: z.boolean().default(true).description('搭讪 · 低能量囤料开关'),
      /** energy < 它才算低能量日（与 decide 的 0.25 硬地板对齐） */
      lowEnergyMax: z.number().min(0).max(1).default(0.25).description('搭讪 · 低能量阈值'),
      cooldownHours: z.number().min(0).default(24).description('搭讪 · 囤料冷却（小时，低能量日最多 1 次）'),
      /** 素材库库存上限（满了拒收） */
      M_high: z.number().min(1).default(6).description('搭讪 · 素材库库存上限 M_high'),
      ttlHours: z.number().min(1).default(168).description('搭讪 · 素材默认保质期（小时）'),
    }).default({}),
    /**
     * ⚠️ 死配置标注（2026-11-28 · P2.5）：老 profile 里的 `proactive.reload` / `snapshot.reload`
     *    **没有任何代码消费**（grep lib 零命中），不在本 schema 声明。它们作为未知字段被容忍
     *    （resolve 不崩、原样透传），设置页保存时按未知字段丢弃——本就是死值，丢之无害。
     *    同理 `memory.reload` 已从 schema 删除（见下）。不声明死配置，避免"看起来能配其实没用"。
     */
    /**
     * JitRL 优势调制（2026-11-18，PRD: docs/PRD-JITRL.md）。
     *
     * 用"他回没回"的行为信号学出主题偏好，调制 selectTheme 的候选排序。
     * 不训练、不注入上下文、零额外 LLM 调用。
     * **默认关闭**；关闭时行为与旧版逐字节一致。
     */
    jitrl: z.object({
      enabled: z.boolean().default(false).volatile().description('搭讪 · JitRL 调制（按他回没回）'),
      /** 优势强度：先验分差大的时候几乎不生效，差距小时才翻转 */
      beta: z.number().default(1.5),
      /** 小样本收缩：n/(n+shrink)，防止 1~2 条记忆放大噪声 */
      shrink: z.number().default(4),
      /** 成熟度：记忆行数到多少时 β 达到 1.5 倍上限（官方 episode_weight 公式） */
      maturityRows: z.number().default(50),
      /** 放宽到同轴召回的历史行降权系数（0 = 完全不用轴邻居） */
      relaxedWeight: z.number().default(0.5),
      /** 先验分压到 logit 量级（0~80 分 / 40 → 0~2） */
      scale: z.number().default(40),
      /** 采样温度：0.7 保留少量探索，越小越接近 argmax */
      temperature: z.number().default(0.7),
      /**
       * 打分来源（2026-11-18）：
       *  - 'rule'：规则先验分 / scale（零 LLM 调用）
       *  - 'verbalized'：让模型对候选打 0–100 分（论文降级实现，多一次调用）
       */
      scoring: z.string().default('rule'),
      /** 邻居少于这个数 ⇒ 退化回原排序 */
      minNeighbors: z.number().default(3),
      /** 只对先验分 top-N 候选做调制，防冷门种子靠噪声上位 */
      topCandidates: z.number().default(8),
      /** 每轮最多取多少条历史 */
      topK: z.number().default(16),
      /** 发出后多久没回算负样本（默认 24h） */
      replyWindowMs: z.number().default(86400000),
      /** 记忆行数上限 */
      maxRows: z.number().default(500),
    }).default({}),
    /**
     * 搭讪 · 暂停—— 2026-11-17 加。
     *
     * ⚠️ **为什么这个开关在 Config 里，不在状态文件里**：
     *    原来 `paused` 存在 `proactive.json`，我手工用 PowerShell 改它，
     *    PS 5.1 的 `Set-Content -Encoding UTF8` 写 BOM ⇒ JSON.parse 抛错 ⇒
     *    状态静默归零 ⇒ **"别主动找我"被自动解除**，插件又开口了。
     *
     *    放进 Config 之后：
     *    - 用户在 **Settings 页面点一下**就行（`.volatile()` ⇒ 不重启插件）；
     *    - 配置写盘走 DSH 的 config editor（保留 YAML 注释 + 整体校验）；
     *    - **BOM 这个坑从根上消失** —— 因为不再需要手工改 JSON。
     *
     * `.volatile()` 很重要：非 volatile 字段改动会重建插件状态。
     */
    paused: z.boolean().default(false).volatile().description('搭讪 · 暂停'),
    /**
     * 飞书直发（2026-11-18，用户选的方案 A）。
     *
     * **为什么需要**：DSH 生态里没有"插件主动往渠道推消息"的通道——
     * 飞书插件只处理 `assistant/message`，且要求有**活跃 run**，
     * 而 run 是用户**在飞书发消息时**才建的（`beginPrompt`），
     * 它也不暴露任何服务给别的插件。
     * ⇒ 主动搭讪只能**自己调飞书 API**。
     *
     * 开启后：目标会话是飞书会话 ⇒ 直接发过去（成功就不再投 DSH 会话）；
     * 失败 ⇒ 回落投 DSH 会话。
     */
    feishu: z.object({
      /** 关掉就是完全不碰飞书（默认） */
      enabled: z.boolean().default(false),
      /** 飞书应用 ID */
      appId: z.string().default(''),
      /**
       * 应用密钥。**留空 = 自动取**：
       * ① 环境变量 `FEISHU_APP_SECRET`
       * ② `%DSH_HOME%\.secrets\feishu-app-secret.txt`
       * （profile 里飞书插件用的就是 `!!js 'process.env.FEISHU_APP_SECRET'`）
       */
      appSecret: z.string().default(''),
      /** 目标会话（chat_id）。留空 = 按 DSH 会话 id 自动查 */
      chatId: z.string().default(''),
      /** DSH home（查飞书 state 用）。留空 = 取环境变量 DSH_HOME */
      dshHome: z.string().default(''),
    }).default({}),
  }),

  /** per-turn 住相 */
  snapshot: z.object({
    enabled: z.boolean().default(true),
    model: snapshotModelSchema,
    fallbackModels: z.array(fallbackModelSchema).default([]),
    /**
     * 住相单次生成超时（ms）。默认 90000，与 snapshot/index.js DEFAULTS.timeoutMs **统一**
     * （2026-11-28 · P2.5：原 DEFAULTS=30000 被本 schema 默认恒覆盖 ⇒ 死值；现两处同值，消除漂移）。
     */
    timeoutMs: z.number().default(90000),
    maxAttempts: z.number().default(2),
    maxTokens: z.number().default(160),
    temperature: z.number().default(0.7),
    dedupe: z.boolean().default(true),
    strictSecondPerson: z.boolean().default(false),
    strictSoftInstrumental: z.boolean().default(false),
    /**
     * 名字变体黑名单（软警告，2026-12-07 · PR1-b）。
     * 住相 prompt 现在按 persona.userName / persona.assistantName 生成称谓
     * （真名自动从禁止名单剔除），这里补充**人格私有**的旧称呼（如「大宝」）；
     * 命中只记 `name_variant:<词>` 警告，不进重试/机器决策（§1.1）。
     */
    forbiddenNameVariants: z.array(z.string()).default([]).description('住相 · 名字变体黑名单（软警告；真名自动剔除）'),
    /**
     * 末那识基线校准间隔（轮）。**0 = 关闭（默认）**。
     *
     * >0 时每 N 轮把 SNAPSHOT_LATEST.md 的「住相」正文作为「基线校准，非覆写」
     * 注入一次住相 prompt（防方向漂移的兜底手段）。
     * 默认关闭的依据：实测方向漂移被证伪（见 docs/PR1-v2.2-住相修复施工单.md §0）。
     */
    anchorIntervalTurns: z.number().default(0).description('住相 · 末那识基线校准间隔（轮；0 = 关闭）'),
  }),

  /** 四个 phase */
  memory: z.object({
    enabled: z.boolean().default(true),
    userName: z.string().default('用户'),
    assistantName: z.string().default('助手'),
    cleanup: z.boolean().default(true),
    /**
     * 记忆召回信用（2026-11-19，实验 L4/L5）：住相生成前按"主题长期重要性"加权召回。
     * 信用文件不存在时自动退回纯字面召回；这里只控制"要不要用信用"。
     */
    recallCredit: z.boolean().default(true).volatile().description('记忆 · 召回信用（主题长期重要性）'),
    // ⚠️ 死配置已删（2026-11-28 · P2.5）：原 `reload: z.number().default(2)` grep lib 零消费 ⇒ 删除。
    //    老 profile 里的 memory.reload 作为未知字段被容忍（不崩），设置页保存时丢弃（死值无害）。
    targetCwd: z.string().default(''),
  }),

  /**
   * **Phase 服务** —— 四个自动化 phase 的静默调度（2026-11-18）。
   *
   * 替代 DSH 的 `schedule` 服务（那个每次触发开新会话 ⇒ 要审批 + 污染会话列表）。
   * 现在跑在 `ctx.jobs` 里，不开会话、不弹审批、有 Jobs 面板可看。
   *
   * ⚠️ 默认 **false**：旧的 schedule 路径还在，先并存验证，
   *    确认 headless 路径稳定后再把这里打开、把 memory.cleanup 关掉。
   */
  phases: z.object({
    enabled: z.boolean().default(false),
    /**
     * **C2 宿主内管线开关**（2026-11-29，默认 false 灰度）。
     *
     * 开 ⇒ **lint + wiki + ingest + reflect** 全部走宿主内"代码确定性编排 + 裸 ctx.llm 判断"
     *   管线（lib/lint、lib/wiki、lib/ingest、lib/reflect）：不 spawn headless 子进程、
     *   不弹 session、不落会话记录（headless 每天会为 ingest/reflect 各持久化一条会话，
     *   桌面会显示成"没人说过话的会话窗口"），宿主内写数据也不受沙箱 grant 传播限制。
     * 关 ⇒ 四个 phase 仍走 headless（回退保留，行为零变化）。
     *
     * ⚠️ 本开关现在是**全局默认**；逐 phase 覆盖见下面 4 个 `*InHost` 字段（W11）。
     *   volatile ⇒ 设置页改了立即生效（现读）。
     */
    inHost: z.boolean().default(false).volatile().description('C2 · lint/wiki/ingest/reflect 宿主内管线（代码编排+裸LLM；关=headless 回退）'),
    /**
     * **逐 phase 覆盖**（W11，可选，默认 undefined ⇒ 跟随 `phases.inHost`）。
     *
     * 灰度时可能只想先切 lint、wiki 继续 headless（或反过来）。`phases.inHost` 仍是
     * **全局默认**；这四项显式 true/false 时覆盖全局，实现"单开关切四 phase"之外的灰度粒度。
     * volatile ⇒ 设置页改了立即生效（现读）。回退：删掉覆盖值或设为相反值即可。
     */
    lintInHost: z.boolean().volatile().description('C2 · 仅 lint 覆盖宿主内开关（缺省跟随 phases.inHost）'),
    wikiInHost: z.boolean().volatile().description('C2 · 仅 wiki 覆盖宿主内开关（缺省跟随 phases.inHost）'),
    ingestInHost: z.boolean().volatile().description('C2 · 仅 ingest 覆盖宿主内开关（缺省跟随 phases.inHost）'),
    reflectInHost: z.boolean().volatile().description('C2 · 仅 reflect 覆盖宿主内开关（缺省跟随 phases.inHost）'),
    /** dsh 的入口脚本（headless 模式的 bin.js） */
    dshBin: z.string().default(''),
    /**
     * node 可执行文件。
     *
     * ⚠️ **不能用 process.execPath**：插件跑在 Electron 里，那是 GUI exe。
     *    留空 ⇒ 自己从 PATH 找 node。
     */
    nodeExe: z.string().default(''),
    /** 用哪个 profile 跑（默认 headless ⇒ 无 GUI/HTTP/browser 层） */
    headlessProfile: z.string().default('headless'),
    /**
     * 权限预设（2026-11-28 · P1-2 收紧默认）。
     *
     * 旧默认 `danger-full-access` = 无人值守的 LLM 子进程能写整台机器。
     * 现在默认 `workspace-write`：phase 的 cwd 默认就是 dataRoot（人格实例目录），
     * 写入被沙箱限定在人格目录内。要跨目录写（例如别的项目）必须**显式**配
     * `danger-full-access`（并在日志里留 `phase-spawn` 证据）。
     */
    permissionMode: z.string().default('workspace-write'),
    /** 跑 phase 时的工作目录（留空 = dataRoot；非 danger-full-access 时越界的 cwd 会收敛到 dataRoot） */
    cwd: z.string().default(''),
    /**
     * 单次 phase 子进程超时（毫秒）。到点 kill，done() 记 exitCode=-1 并进失败退避。
     * 默认 30 分钟：正常 phase 两三分钟，卡死的不让它永久占住串行槽。
     */
    timeoutMs: z.number().min(1).default(30 * 60_000),
    /** phase 定义 */
    list: z
      .array(
        z.object({
          phase: z.string().required(),
          title: z.string().required(),
          /** 5 字段 cron（分 时 日 月 周） */
          cron: z.string().required(),
          /**
           * 传给 headless 的任务正文（与 promptFile 二选一）。
           * 2026-11-28 · P2.5：原为 required ⇒ 只能用内联 task，无法走 REGISTRY 同款的
           * promptFile 扩展点。现改为可选（默认 ''）：taskOf 优先取 task，空则回落 promptFile
           * （见 phases/service.js taskOf）⇒ 自定义 phase 可以只给 promptFile，不改代码。
           */
          task: z.string().default(''),
          /**
           * phase 协议 prompt 文件的相对路径（通常 RUNTIME/prompts/xxx.md，与 REGISTRY 同款）。
           * 2026-11-28 · P2.5 补声明：task 为空时 taskOf 按哨兵取此文件正文 ⇒ 加 phase = 改
           * REGISTRY/本 list + 加 prompt 文件，不动核心编排。
           */
          promptFile: z.string().default(''),
          enabled: z.boolean().default(true),
        }),
      )
      .default([]),
  }),

  /** 人格入口（工作区根 AGENTS.md）。默认关闭：人格走 system section 注入，
   *  开发 SOP 走各项目目录 AGENTS.md，插件不再生成 DSH 会自动加载的根 AGENTS.md
   *  （避免插件/宿主边界模糊）。仅在显式 enabled:true 时才写。 */
  personaEntry: z.object({
    enabled: z.boolean().default(false),
    path: z.string().default(null),
    overwrite: z.boolean().default(false),
  }),

  /** dev 协调模式：主 agent 只写文档(.md)，代码 edit/write 被 guard 挡 → 强制派子代理。
   *  pwsh 保留给主 agent（有上下文、安全）；子代理不受影响。默认关。
   *  volatile ⇒ 进设置表单可运行时开关（不重建插件）；settings 钩子同步 setDevMode。
   *  斜杠命令 /开发模式 /聊天模式 是兜底入口。 */
  devMode: z.object({
    enabled: z.boolean().default(false).volatile().description('dev 协调模式 · 主agent只协调，按风险分级派发干净子代理（常规开发自测+主agent复跑，高危增派独立Diff审计）'),
  }),
})

/**
 * 解析某 phase 是否走宿主内管线（W11，2026-11-29 扩到 ingest/reflect）。
 *
 * 规则：`phases.lintInHost` / `wikiInHost` / `ingestInHost` / `reflectInHost`
 * 显式 true/false ⇒ 覆盖；缺省（undefined）⇒ 跟随全局 `phases.inHost`
 * （默认 false ⇒ headless 回退）。
 * 需容错 volatile 引用（`.get()` 取当前值），与 lib/index.js 的 unwrap 同口径——
 * 这里单独实现是为了让本纯函数可被单测直接喂配置对象。
 *
 * @param {object} phases - `config.phases`（值可能是 volatile 引用）
 * @param {'lint'|'wiki'|'ingest'|'reflect'|string} phase
 * @returns {boolean}
 */
export function resolveInHost(phases, phase) {
  const valueOf = (v, fallback) => {
    if (v === undefined || v === null) return fallback
    if (typeof v === 'object' && typeof v.get === 'function') {
      try {
        const got = v.get()
        return got === undefined ? fallback : got
      } catch { return fallback }
    }
    return v
  }
  const p = phases && typeof phases === 'object' ? phases : {}
  const overrideKey = phase === 'lint' ? 'lintInHost'
    : phase === 'wiki' ? 'wikiInHost'
      : phase === 'ingest' ? 'ingestInHost'
        : phase === 'reflect' ? 'reflectInHost'
          : null
  const override = overrideKey ? valueOf(p[overrideKey], undefined) : undefined
  if (override !== undefined) return override === true
  return valueOf(p.inHost, false) === true
}

/**
 * 配置迁移（2026-11-28 · P2.6 升级便利性）。
 *
 * 老 profile 配置 → 新 schema 的**只增迁移**：把原始配置归一到当前 schemaVersion，
 * 并产出迁移留痕（notes），供宿主记日志——**不静默丢配置**。
 *
 * 设计：
 *   - 纯函数，不写盘、不抛错（缺字段给默认，未知字段原样保留 ⇒ P2.5 的容忍不回退）；
 *   - `from < CONFIG_SCHEMA_VERSION` 时逐步迁移（现在只有 0→1：补版本号锚点）；
 *   - 未来加版本：在下方按 `from` 分支补步骤，每步往 notes 记一条，保持可审计。
 *
 * ⚠️ 宿主（DSH）激活条目时已用 Config schema 填过默认值；本函数主要服务于
 *    **升级审计**（apply 时记一条 config-migration 日志）与**直接迁移原始配置**的工具/测试。
 *
 * @param {object} [raw] - 原始配置（可能缺 schemaVersion / 含旧字段）
 * @returns {{config: object, notes: Array<{field:string, from:any, to:any}>, migrated: boolean}}
 */
export function migrateConfig(raw = {}) {
  const config = { ...(raw ?? {}) }
  const notes = []
  const from = Number.isFinite(Number(config.schemaVersion)) ? Number(config.schemaVersion) : 0

  if (from < CONFIG_SCHEMA_VERSION) {
    // 0 → 1：补版本号锚点。旧配置没有 schemaVersion ⇒ 记一条"未版本化 → 1"。
    // 字段默认值由 Config schema 负责（如 factExtractModelSchema.maxTokens 800→4000），
    // 这里只确立版本锚点，不改用户显式写过的值（不静默丢配置）。
    notes.push({ field: 'schemaVersion', from: config.schemaVersion ?? '(absent)', to: CONFIG_SCHEMA_VERSION })
    config.schemaVersion = CONFIG_SCHEMA_VERSION
  }

  // 未来迁移步骤按 from 版本追加（只增，不破坏既有数据）：
  // if (from < 2) { ...; notes.push(...); config.schemaVersion = 2 }

  return { config, notes, migrated: notes.length > 0 }
}

export default Config
