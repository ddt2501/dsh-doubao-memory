/**
 * 助手主动搭讪
 *
 * 核心语义：**只在会话真空闲（idle）时才考虑主动开口**。
 * - 判定与生成走 `agent.runMaintenance()`（non-turn maintenance task）：
 *   会话忙时不触发、不排队、不打断；生成期间到达的用户消息留在 inbox。
 * - 投递走 `agent.followup()`：DSH 里没有"agent 自己开口"的 API，
 *   主动消息只能作为 user 角色消息进对话（与 schedule 投递同构）。
 *
 * 设计文档：DESIGN/PROACTIVE-PLUGIN-IMPLEMENTATION.md
 * 诊断日志：<dataRoot>/RUNTIME/state/proactive.log
 */

import { randomUUID } from 'node:crypto'
import { readdirSync, statSync, existsSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readThemeStates, writeThemeState } from './state.js'
import { createProactiveStore } from './store.js'
import { decide, computeMaterialNeed, inQuietHours } from './decide.js'
import { generateMessage, buildTriggerMessage } from './llm.js'
import { log } from '../log.js'
import { isRootAgent, trackRootAgents } from '../agent-utils.js'
import { isPhaseAgent, rememberFirstSourceKind, rememberHumanSpoke, humanSpoke, lastHumanAt } from '../phase-detect.js'
import { resolvePaths } from '../paths.js'
import { collectMaterial, clearMaterialCache } from './material.js'
import { openProactiveDomain, STATE_KEY } from './storage.js'
import { trySendToFeishu, readAppSecret, readFeishuAppId, invalidateToken, tokenCacheSize } from './feishu.js'
import {
  collectSeeds, selectTheme, scoreThemes, expandTheme, snapshotGuidance, advanceTheme,
  clearThemesCache, freshSeedCount,
} from './themes.js'
// 三层机制（DESIGN-proactive-3layer.md）：Layer 3 可修订队列 + Layer 4 低能量囤料
import {
  makePendingEntry, findDuePending, evaluatePending, withoutPending, pruneInvalidPending,
  pendingDueAt, contextHash, DEFAULT_MAX_REPLAN, DEFAULT_PENDING_GRACE_MS, DEFAULT_DEFER_MS,
} from './queue.js'
import { gatherDecision, buildGatherInstruction, mountStashTool } from './gather.js'
import { stashFileOf } from './stash.js'
// 锚点发起 + 节奏拨盘（DESIGN-proactive-anchor-cadence.md）：
// 纯逻辑在 anchor.js（四档间隔 / 孤独度因子 / 锚点盘点 / 小时日上限），这里只接线。
import { resolveCadenceDial } from './anchor.js'
// 2026-11-28 · P2 分层解耦：jitrl 一律经 facade（index.js）取公开入口，
// 不再直取 memory/signature/score 内部文件（消 proactive→jitrl 内部边）。
import {
  selectWithAdvantage, settleOnSend, settleOnReply,
  loadMemory, saveMemory, stateSignature, scoreCandidates,
} from '../jitrl/index.js'

// ── facade 导出（2026-11-28 · P2 分层解耦）────────────────────────
// wiring（lib/index.js）只经本 facade 取 proactive 公开入口，不直取 feishu.js 内部。
export { readAppSecret } from './feishu.js'
// 单写者 store（C2 ingest 宿主内管线复用；2026-11-29）：
// ingest 要按协议更新 proactive.json/domain 状态，但**必须**走同一入口，
// 否则回到"双写者漂移"（11-26 lastUserMessageAt 回滚事故的根）。
export { createProactiveStore, laterIso, mergeMonotonic } from './store.js'

const DEFAULTS = {
  enabled: true,
  idleGraceMs: { min: 30000, max: 90000 },
  pollIntervalMs: 600000,
  quietHours: { start: '23:00', end: '08:00' },
  maxPerDay: 2,
  maxUnanswered: 2,
  /**
   * 两条主动消息之间的最小间隔（毫秒）—— 2026-11-17 加。
   *
   * 事故：08:18 和 08:59 连投两条，间隔 41 分钟，说的还是同一件事。
   * 一天 2 次的上限管不住"间隔"，而人在同一个早上不会连着开口两次。
   * 默认 90 分钟。0 = 不限制。
   */
  minGapMs: 90 * 60_000,
  energyRange: { min: 0.15, max: 0.85 },
  /**
   * ⚠️ 用 **MiniMax-M3**，不是 M3.1-Flash —— 理由见 lib/snapshot/index.js 的 DEFAULTS。
   * M3.1-Flash 强制 adaptive thinking 且关不掉 ⇒ 思考 token 吃光 max_tokens ⇒ 无输出。
   */
  model: { provider: 'minimax-cn', model: 'MiniMax-M3' },

  // ── 三层机制（DESIGN-proactive-3layer.md）─────────────────────────
  // **默认 classic**（老逻辑，行为零变化）；灰度改成 'three-layer' 才启用下面四块。
  // 每层可单关：needs.enabled / cadence.enabled / queue.enabled / gather.enabled。
  pipeline: 'classic',
  /** Layer 1 · Utility：截断正态 energy + 库存/久未联系 → 效用门 */
  needs: {
    enabled: true,
    /** 效用门限 θ_u：低于它就不说（去囤料）。默认 0.4（见 decide.js 的曲线口径） */
    theta: 0.4,
    /** 每日劲头分布：clip(Normal(mean, sd), min, max)；energyRange 显式给的范围优先作截断边界 */
    energyDist: { mean: 0.5, sd: 0.18, min: 0.15, max: 0.85 },
    /** 参考库存：未消费种子数达到它就算"有料" */
    M_ref: 3,
  },
  /** Layer 2 · Cadence：非应答退避 + 抖动、长静默只解 minGap、可选每日上限 */
  cadence: {
    enabled: true,
    /**
     * ── 节奏拨盘（DESIGN-proactive-anchor-cadence.md §2.2）──────────
     * `tier` 是拨盘开关：合法四档才启用「锚点保底 + 四档间隔」；
     * 缺省 `frequent`（本用户 = 孤独用户，调高到 ~3h/条）。
     * ⚠️ 老测试/老调用方构造的 cfg 没有 tier ⇒ dialOn:false ⇒ 行为零变化。
     */
    tier: 'frequent',
    /** 拨盘单关（逃生门：false ⇒ 即使有 tier 也回老口径） */
    dial: true,
    /** unansweredCount 每 +1，最小间隔 ×多少倍 */
    backoffFactor: 2,
    /** 等量抖动幅度（±jitterMs），防准点连发/多会话撞边界 */
    jitterMs: 90_000,
    /** 超过这么久没主动说过 ⇒ 只解除 minGapMs（不碰 energy 门） */
    longSilenceDays: 7,
    /** 显式每日上限（null = 不设额度，尊重 2026-11-18「搭讪不设额度」） */
    maxPerDay: null,
    /** 拨盘日上限（孤独档 3/天；只在 dialOn 时生效） */
    capPerDay: 3,
    /**
     * 拨盘小时上限（P3-1 审计：改 3→2，让闸**真的可达**）。
     *
     * 旧值 3 是死闸：最小基础间隔 very-frequent(1h) × 孤独度因子 0.5 = 30min，
     * 任意 60min 窗口最多 2 条 ⇒ `>= 3` 永不触发，单测只能拿不可达状态假绿。
     * 2 = 30min 档位下"一小时内第 3 条"才被拦，是可达上限。
     */
    capPerHour: 2,
    /** 空白锚：沉默多少小时算"一天没见" */
    blankHours: 12,
    /** 固定时点锚（'HH:MM' 列表） */
    anchorTimes: ['12:30'],
    /** 情绪锚的最低劲头 */
    emotionMinEnergy: 0.5,
    /** 队列最多挂几条（超了必须处理：发 or 撤回记账） */
    maxPending: 6,
    /** 到点重裁决最多重排几次（超了撤回） */
    maxReplan: 2,
    /** dueAt 过去多久还没处理 ⇒ 必须撤回记账 */
    graceMs: 2 * 3600_000,
    /** 一次重排把 dueAt 往后推多久 */
    deferMs: 5 * 60_000,
    /**
     * 素材过载软抑制（P2-2，设计 §3.6）：`freshSeedCount > gather.M_high` 时生效。
     * - dripFactor：有效 minGap × 该倍数，且相邻发送至少隔这么多天（默认 2 ⇒ 隔天）；
     * - overloadMaxPerDay：过载时当日最多几条（默认 1）。
     * ⚠️ 只在过载时生效，**不是**平常额度（用户规则：不设额度）。
     */
    dripFactor: 2,
    overloadMaxPerDay: 1,
  },
  /** Layer 3 · 可修订队列：选中先入队、到点重裁决 */
  queue: { enabled: true },
  /** Layer 4 · 低能量囤料（经 agent.followup 让 agent 搜一条关系向素材） */
  gather: {
    enabled: true,
    /** energy < 它才算低能量日（与 decide 的 0.25 硬地板对齐） */
    lowEnergyMax: 0.25,
    /** 两次囤料请求至少隔多少小时（"低能量日最多 1 次"） */
    cooldownHours: 24,
    /** 素材库库存上限（满了拒收） */
    M_high: 6,
    /** 素材默认保质期（小时） */
    ttlHours: 168,
  },
  /**
   * 关系参数（锚点/拨盘的"孤独度"）：只调频率因子，不硬顶。
   * `factor = 1.5 - loneliness`（夹 [0.5,1.5]）；默认 0.5 ⇒ ×1.0。
   */
  relationship: { loneliness: 0.5 },
}

/**
 * 读一个配置值（与 lib/index.js 的 unwrap 同口径，逐字搬迁）。
 * `.volatile()` 字段是引用，必须 `.get()` 才拿到当前值；非 volatile 是普通值。
 */
function unwrap(v, fallback) {
  if (v === undefined || v === null) return fallback
  if (typeof v === 'object' && typeof v.get === 'function') {
    try {
      const got = v.get()
      return got === undefined ? fallback : got
    } catch { return fallback }
  }
  return v
}

/**
 * 飞书直发用的 appId —— 没配就从**飞书插件那继承**。
 *
 * 同一个飞书应用、同一个机器人，没必要让用户填两遍。
 * 读法见 lib/proactive/feishu.js 的 readFeishuAppId（不引 YAML 依赖）。
 *
 * 2026-11-28 · P2 分层解耦：原 lib/index.js 的 feishuAppIdOf 下沉到 proactive facade
 * （wiring 不再直取 proactive/feishu.js 内部）。逻辑逐字搬迁，行为零变化。
 *
 * @param {object} config - 插件配置
 * @param {object|null} [profileCtx] - DSH profileContext（home/dir/patchPath/name）
 * @returns {string} appId（可能为空串）
 */
export function resolveFeishuCredentials(config, profileCtx = null) {
  const configured = String(unwrap(config.proactive?.feishu?.appId, '') ?? '').trim()
  if (configured) return configured
  try {
    // ⚠️ profile patch 路径的来源要**几个都试**（按可靠度排）：
    //    ① profileContext.patchPath（DSH 启动器给的 ⇒ 最可靠）
    //    ② config 里带的
    //    ③ paths.profilePatch（环境变量推导的，Electron 里可能是空的）
    const candidates = [
      profileCtx?.patchPath,
      unwrap(config.proactive?.feishu?.profilePatch, ''),
      resolvePaths(config).profilePatch,
    ].filter(Boolean)
    for (const patch of candidates) {
      const found = readFeishuAppId(patch)
      if (found) {
        log(unwrap(config.proactive?.logPath, ''), 'info', { where: 'feishu-appid', source: patch })
        return found
      }
    }
  } catch { /* 读不到就空着 ⇒ 飞书直发会被跳过 */ }
  return ''
}

/**
 * JitRL 开关现读（设置页 .volatile() 切换，不用重启插件）。
 * ⚠️ 必须定义在模块级：投递主循环不在 mount() 作用域内（2026-11-18 踩过：
 *    放在 mount 里 ⇒ 主循环抛 ReferenceError ⇒ 搭讪静默不投递）。
 */
function isJitrlOn(cfg) {
  return typeof cfg.getJitrlEnabled === 'function'
    ? cfg.getJitrlEnabled() === true
    : cfg.jitrl?.enabled === true
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 同一 agent 的在途判定（idle 事件与轮询可能同时命中） */
const inFlight = new Set()

// ── 真人消息去重（2026-11-28 P1-2）──────────────────────────────
//
// `agent/pre-step` 每一步都会把**当步**的 messages 递进来，同一个用户消息
// 可能在后续 step 里再次出现。我们只在**第一次看到**某条真人消息时记
// `lastUserMessageAt`，避免每个 step 都写一遍状态。
//
// 只记 id（字符串），有上限；DSH 的 message.id 在会话内唯一且持久。
const seenHumanMessageIds = new Set()
const SEEN_HUMAN_MESSAGE_LIMIT = 2000

/**
 * 从当步消息里筛出**此前没见过的**真人消息（`source.kind === 'user'`）。
 *
 * @param {object[]} messages
 * @returns {object[]} 新看到的真人消息（空数组 ⇒ 不是新一轮发言）
 */
function collectFreshHumanMessages(messages) {
  const fresh = []
  for (const m of messages) {
    const id = typeof m?.id === 'string' && m.id ? m.id : null
    if (id) {
      if (seenHumanMessageIds.has(id)) continue
      seenHumanMessageIds.add(id)
    }
    fresh.push(m)
  }
  // 防无界增长：清空后把**本批** id 放回去（它们已经算"见过"）
  if (seenHumanMessageIds.size > SEEN_HUMAN_MESSAGE_LIMIT) {
    seenHumanMessageIds.clear()
    for (const m of messages) {
      if (typeof m?.id === 'string' && m.id) seenHumanMessageIds.add(m.id)
    }
  }
  return fresh
}

/**
 * ── 全局串行闸（2026-11-17 加）─────────────────────────────
 *
 * **为什么需要**：一轮轮询会遍历**所有**顶层会话（实测 17 个），
 * 每个都独立走一遍"判定 → 生成 → 投递 → 写回状态"。
 * 而 `minGapMs`（两条主动消息至少隔 90 分钟）**拦不住同一轮里的第二条**——
 * 因为第一条的 LLM 调用要几秒，状态还没写回，
 * 第二个 agent 读到的仍是"上次是 12 小时前"⇒ 两句都通过判定。
 *
 * 实测事故：2026-11-17 21:07，两秒内投了**两条**：
 *   - "喵喵喵！上次你用这句开场，我可记到今天了。"
 *   - "喵喵喵，用户，今天抓到你的新开场了吗？"
 * 同一件事说了两遍——正是用户 11-17 上午抱怨的"别拿工作汇报烦我"的同类问题。
 *
 * **怎么修**：把"读状态 → 判定 → 生成 → 投递 → 写回"整段**串行化**。
 * 后到的 agent 拿到闸之后**重新读状态**，此时第一条已经写回了
 * `lastProactiveAt` ⇒ 它会被 `minGapMs` 正常拦下（reason: too-recent）。
 *
 * 这是**跨 agent** 的闸，不是 per-agent 的 `inFlight`（那个只防同一个 agent 重入）。
 */
let deliveryChain = Promise.resolve()

/**
 * 排队执行一段"只该发生一次"的逻辑。
 *
 * 前一个失败不影响后一个（`.then(fn, fn)` 两个分支都跑 fn）。
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withDeliveryLock(fn) {
  const run = deliveryChain.then(fn, fn)
  deliveryChain = run.then(() => undefined, () => undefined)
  return run
}

/**
 * 复位搭讪的**模块级运行时单例**（2026-11-28 · P2.6 热重载正确性）。
 *
 * `inFlight` / `seenHumanMessageIds` / `deliveryChain` / feishu `tokenCache` /
 * 素材与主题 mtime 缓存都是跨挂载存活的模块级状态。插件 dispose 后若不复位：
 *   - `seenHumanMessageIds` 残留 ⇒ 重载后同一条真人消息被当成"见过"，漏记 lastUserMessageAt；
 *   - `inFlight` 残留旧 agent 引用 ⇒ 内存泄漏 + 新实例误判"在途"；
 *   - `deliveryChain` 挂着旧实例的未决 Promise ⇒ 新实例投递被旧链拖住；
 *   - `tokenCache` 残留旧应用 token ⇒ 换飞书应用后仍命中旧 token（Invalid access token）。
 *
 * ⚠️ 由 wiring（lib/index.js）的挂载清理在 **mountSequence 守卫**下调用
 *    （照 devMode/phaseTitlePrefix 模式）：只有"最近一次 apply 还是我"时才复位，
 *    避免 cordis 先 apply 新 fiber、后 dispose 旧 fiber 时，旧 cleanup 清掉新实例状态。
 *
 * 只复位运行时态，不写任何文件、不碰 decide/生成/投递判定逻辑。
 */
export function resetProactiveRuntime() {
  inFlight.clear()
  seenHumanMessageIds.clear()
  deliveryChain = Promise.resolve()
  invalidateToken()
  clearMaterialCache()
  clearThemesCache()
}

/**
 * 诊断/测试用：搭讪运行时单例的当前规模（P2.6 复位断言）。
 * 不暴露内部集合本体，只读计数。
 */
export function proactiveRuntimeStats() {
  return {
    inFlight: inFlight.size,
    seenHumanMessages: seenHumanMessageIds.size,
    tokenCache: tokenCacheSize(),
  }
}

/**
 * 挂载主动搭讪。
 * @param {object} scope - 已注入 agents / llm 的 cordis scope
 * @param {object} config - 主动搭讪配置
 * @param {object} paths - 路径解析结果（lib/paths.js）
 */
/**
 * 代码指纹 —— 挂载时记进日志，回答"**现在跑的是哪一版代码？**"
 *
 * ⚠️ 2026-11-18 加。
 *
 * 今天被这个问题坑了两次：热重载之后没法确认新代码到底上没上线
 * （插件一切正常、日志正常、但行为还是旧的）——
 * 只能靠"改代码 → 触发重载 → 看某个新行为"间接推断。
 *
 * 指纹 = `lib/` 下所有 .js 的**最新修改时间**（毫秒）。
 * 一眼能看出：跑的是不是刚改完那版；以及**哪一版**（对比历史日志）。
 */
function codeFingerprint() {
  try {
    let newest = 0
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        const st = statSync(p)
        if (st.isDirectory()) walk(p)
        else if (name.endsWith('.js')) newest = Math.max(newest, st.mtimeMs)
      }
    }
    walk(join(dirname(fileURLToPath(import.meta.url)), '..'))
    return String(Math.round(newest))
  } catch {
    return 'unknown'
  }
}

export function mount(scope, config = {}, paths = {}) {
  const cfg = {
    ...DEFAULTS,
    ...config,
    // 三层机制的配置块是**嵌套对象**：用户只给一部分字段时不能把整块默认值顶掉
    // （例如只配 gather.cooldownHours ⇒ lowEnergyMax/M_high 仍取默认）。
    needs: { ...DEFAULTS.needs, ...(config.needs ?? {}) },
    cadence: { ...DEFAULTS.cadence, ...(config.cadence ?? {}) },
    queue: { ...DEFAULTS.queue, ...(config.queue ?? {}) },
    gather: { ...DEFAULTS.gather, ...(config.gather ?? {}) },
    relationship: { ...DEFAULTS.relationship, ...(config.relationship ?? {}) },
    statePath: config.statePath ?? paths.proactiveState,
    logPath: config.logPath ?? paths.proactiveLog,
    paths,                       // 搭讪素材从这里取（lib/proactive/material.js）
  }
  if (!cfg.enabled) return

  // ── 飞书直发的配置（2026-11-18）────────────────────────────
  //
  // appSecret 留空 ⇒ 自动取（环境变量 → secrets 文件），
  // 不在配置里存明文（跟飞书插件的做法一致）。
  const feishuCfg = cfg.feishu ?? {}
  // ⚠️ **来源优先级**（2026-11-18 踩了三次才对）：
  //    ① config 里的（来自 `ctx.get('profileContext')` ⇒ **最可靠**，
  //       Electron renderer 里环境变量是空的，只有这条能用）
  //    ② `process.env.DSH_HOME`（CLI 模式下有效）
  //    ③ profile 目录的上上级（$DSH_HOME/profiles/<name> ⇒ 上上级 = $DSH_HOME）
  const profileDir = feishuCfg.profileDir || paths.profileDir || null
  const feishuHome = String(feishuCfg.dshHome || process.env.DSH_HOME || '')
    || (profileDir ? dirname(dirname(profileDir)) : '')
  // ⚠️ appSecret 也要兜底（2026-11-18 踩过）：
  //    `process.env.FEISHU_APP_SECRET` 在 Electron 的 renderer 进程里**是空的**
  //    ⇒ 只从调用方传进来永远是空 ⇒ 报"缺少 appId/appSecret"。
  // ⇒ 这里自己从 `%DSH_HOME%\.secrets\feishu-app-secret.txt` 读。
  const secret = String(feishuCfg.appSecret || '').trim()
    || readAppSecret(feishuHome)
    || ''
  cfg.feishu = {
    enabled: feishuCfg.enabled === true,
    appId: String(feishuCfg.appId ?? ''),
    appSecret: secret,
    chatId: String(feishuCfg.chatId ?? ''),
    dshHome: feishuHome,
    // 诊断：这几个值决定能不能发出去
    // ⚠️ 别在这里引用 `cfg.feishu.xxx`——此刻 cfg.feishu **还没被赋值**
    //    （2026-11-18 踩过：hasSecret 永远 false，因为我引的是旧对象）。
    debugEnv: {
      envDshHome: process.env.DSH_HOME ?? '(空)',
      envProfileDir: process.env.DSH_PROFILE_DIR ?? '(空)',
      fromConfig: feishuCfg.dshHome ?? '(空)',
      profileDir: profileDir ?? '(空)',
      resolved: feishuHome || '(空)',
      appId: String(feishuCfg.appId ?? '') || '(空)',
      // secret 不打日志（敏感）⇒ 只报"有没有"
      hasSecret: Boolean(secret),
    },
  }

  // ── DSH 的 domain 存储（2026-11-17 加）────────────────────────
  //
  // 状态权威搬到 `ctx.storageDomain`：原子写、schema 校验、并发写串行化、
  // 写前落盘、坏记录留证据——全是内建，比自己手搓 JSON 强得多。
  //
  // ⚠️ **单写者（2026-11-28 修 P1-1）**：
  //    状态读写**只走 lib/proactive/store.js 一个入口**：
  //      - domain 可用 ⇒ 只写 domain（`proactive.json` 不写，它只是可迁移镜像）；
  //      - domain 不可用 ⇒ 才写文件。
  //    修之前是"读 domain + 同时回写文件镜像"的双写者 ⇒ 两份权威会漂移，
  //    实测 11-26 00:08 跨日重抽把旧内存快照写回、覆盖掉 ingest 写的
  //    `lastUserMessageAt`（沉默计时基准回滚到 11-23）。
  //    ⚠️ 本文件**禁止**再 import loadState/saveState/readDomainState/writeDomainState
  //    直接读写——绕过 store 就会重新引入双写者。
  //
  // ⚠️ **服务是 optional**：`ctx.inject(['storageDomain'], ...)` 在服务缺席时
  //    **不注入这个 scope** ⇒ 这套搭讪逻辑压根不挂载（DSH 生态的标准做法，
  //    见 practices.md「Put optional services in inject」）。
  //    ——但我们**不能**因此让搭讪消失：没有 domain 也要能用文件跑。
  //    所以下面用 `ctx.inject` 的**可选变体**：拿不到服务时用当前 scope 兜底。
  const state = { domain: null }

  // 状态的唯一读写入口。domain 是异步打开的 ⇒ 传 getter 现取；没开出来就是 null。
  const store = createProactiveStore({
    getDomain: () => state.domain,
    statePath: cfg.statePath,
    onError: (event, data) => log(cfg.logPath, 'error', { where: 'proactive-store', event, ...data }),
  })

  const openDomain = async (domainScope) => {
    try {
      const d = await openProactiveDomain(domainScope, cfg.logPath)
      state.domain = d
      if (d) {
        log(cfg.logPath, 'domain-opened', { key: STATE_KEY })
        // ── 主题状态回填（2026-11-18）────────────────────────
        //
        // 主题演进系统靠 themes 表记住"每条线说过几次"。
        // 但系统上线**之前**说过的话不在表里 ⇒ 第一次运行时，
        // "哈罗老婆"这条线 saidTimes=0 ⇒ 又会被选中
        // （这正是 11-18 上午的老毛病：5 条里 4 条在讨老婆）。
        //
        // ⇒ themes 表为空、但历史记录里有东西 ⇒ **一次性回填**：
        //   拿 recentProactive 里的每条，去匹配哪个种子的关键词出现在那句话里。
        await backfillThemes(d)
        // ── 运维通道（2026-11-18 加）────────────────────────────
        //
        // **为什么需要**：domain 的记录是 **open 时的内存快照**，
        // 外部改了磁盘上的 JSON 文件，插件**看不到**（domain 是权威）。
        // ⇒ 调状态（测试、演练）只能"改磁盘 + 让插件重新读"。
        //
        // **规则**：若磁盘镜像的 `lastProactiveAt` **比 domain 里的新**
        //          ⇒ 以磁盘为准，写回 domain。
        // 这让"从外部调状态"成为可能（改 JSON → 重载 → 生效），
        // 同时**不会**让旧文件覆盖新状态（只认更新的那个）。
        await adoptNewerFileState(d)
      } else {
        log(cfg.logPath, 'domain-unavailable', { fallback: 'file' })
      }
    } catch (err) {
      log(cfg.logPath, 'error', { where: 'domain-open', message: String(err?.message ?? err) })
    }
  }

  /**
   * **一次性回填主题状态**（2026-11-18）。
   *
   * ## 为什么需要
   *
   * 主题演进系统靠 `themes` 表记住"每条线说过几次"。
   * 但系统上线**之前**说过的话不在表里 ⇒ 第一次运行时，
   * "哈罗老婆"那条线 saidTimes=0 ⇒ 又会被选中
   * （这正是 11-18 上午的老毛病：5 条里 4 条在讨老婆）。
   *
   * ⇒ themes 表为空、但 `recentProactive` 里有东西 ⇒ **回填**：
   *   拿历史记录里的每条，去匹配哪个种子的关键词出现在那句话里。
   *
   * ## 幂等
   *
   * 已经有 themes 记录 ⇒ 直接跳过（只补缺的那些）。
   *
   * @param {object} domain
   */
  async function backfillThemes(domain) {
    try {
      const existing = readThemeStates(domain)
      if (Object.keys(existing).length) return   // 已回填过

      const cur = store.read()
      const history = (cur?.recentProactive ?? [])
      if (!history.length) return

      const { seeds } = collectSeeds(cfg.paths, {
        // P2-1：囤料来源按管线/配置门控（classic 候选池与旧版逐字节一致）
        includeStash: cfg.pipeline === 'three-layer' && cfg.gather?.enabled !== false,
      })
      /** 去标点（"哈罗，老婆" vs "哈罗，老婆" ⇒ 标点不同但说的是同一件事） */
      const bare = (s) => String(s).replace(/[^\w一-鿿]/g, '')
      const THEMES = {}
      for (const entry of history) {
        const topic = bare(entry?.topic ?? '')
        if (!topic) continue
        for (const seed of seeds) {
          // 取种子的关键词（去掉日期、括号注释、标点）
          const key = bare(
            seed.seed.replace(/\d{4}-\d{2}-\d{2}/g, '').replace(/[（(].*?[)）]/g, ''),
          )
          if (key.length < 4) continue
          // 取关键词里**最长的一段**（"哈罗老婆" ⇒ 4 字）
          const probe = key.slice(0, 4)
          if (topic.includes(probe)) {
            THEMES[seed.id] = advanceTheme(THEMES[seed.id] ?? null, seed, entry.at)
          }
        }
      }
      const ids = Object.keys(THEMES)
      if (!ids.length) return
      for (const id of ids) {
        await writeThemeState(domain, THEMES[id])
      }
      log(cfg.logPath, 'themes-backfilled', {
        count: ids.length,
        detail: ids.map((id) => `${id}:${THEMES[id].saidTimes}`).join(' '),
      })
    } catch (err) {
      log(cfg.logPath, 'error', { where: 'backfill-themes', message: String(err?.message ?? err) })
    }
  }

  /**
   * 若磁盘镜像**比 domain 里的状态新**，用它覆盖 domain。
   *
   * **判据用文件的 mtime，不用 lastProactiveAt**：
   * lastProactiveAt 是"上次说话的时刻"，不是"这份状态被写下的时刻"——
   * 我调状态时会把它往回拨（模拟"很久没说话"），
   * 那样 lastProactiveAt 就变**旧**了 ⇒ 按它判断会误以为磁盘更旧。
   * ⇒ **mtime 才是"这份文件什么时候被更新"的真话**。
   *
   * @param {object} domain - domain 句柄
   */
  async function adoptNewerFileState(domain) {
    try {
      const onDisk = store.readFile()
      const inDomain = store.readDomain()
      // 文件的修改时刻 vs domain 记录的写入时刻（domain 记不住写入时刻，
      // ⇒ 用"domain 里有没有这条记录"当存在性判据）
      let mtime = 0
      try {
        mtime = statSync(cfg.statePath).mtimeMs
      } catch { /* 读不到就当 0 */ }
      const domainExists = Boolean(inDomain)
      // domain 刚打开时还没这条记录 ⇒ 直接采纳磁盘（首次迁移：文件 → domain，
      // 只写 domain；文件本身不动）
      if (!domainExists) {
        const r = await store.write(onDisk)
        log(cfg.logPath, 'state-adopted-from-file', { reason: 'domain-empty', mtime, ok: r.ok })
        return
      }
      // 已经有记录 ⇒ 只有当磁盘文件**刚被改过**（mtime 在最近 60 秒内）才采纳
      // （避免拿一个陈旧的镜像文件覆盖 domain 的新状态）。
      // ⚠️ 这是"外部改文件 → 重载 → 生效"的运维通道：**只读文件、只写 domain**，
      //    不构成第二个写者。
      const fresh = Date.now() - mtime < 60_000
      if (!fresh) return
      const merged = { ...inDomain, ...onDisk }
      const r = await store.write(merged)   // 内部还会做 lastUserMessageAt 单调合并
      log(cfg.logPath, 'state-adopted-from-file', { reason: 'file-fresh', mtime, ok: r.ok })
    } catch (err) {
      log(cfg.logPath, 'error', { where: 'adopt-file-state', message: String(err?.message ?? err) })
    }
  }

  // ⚠️ **重载时必须关闭旧 domain**（2026-11-17 加）
  //
  // 插件热重载（HMR / plugin_manager）时，旧实例被 unmount、新实例挂载。
  // 旧实例若不关 domain，新实例 `open()` 会拿到
  // "domain 'doubao_proactive' is already open" ⇒ **永远回落文件模式**。
  //
  // `close()` 必须是**异步**的（domain 的写链要 drain），
  // 但 effect 的 disposer 不能 await ⇒ 用 `void` 并吞掉错误。
  const closeDomain = () => {
    const d = state.domain
    state.domain = null
    if (!d) return
    try {
      const r = typeof d.close === 'function' ? d.close() : null
      if (r && typeof r.catch === 'function') {
        r.catch((err) => log(cfg.logPath, 'error', {
          where: 'domain-close', message: String(err?.message ?? err),
        }))
      }
    } catch (err) {
      log(cfg.logPath, 'error', { where: 'domain-close', message: String(err?.message ?? err) })
    }
  }

  // ── Config 的暂停开关（**判定视图**，不是运行期状态）────────────────────
  //
  // "别主动找我"是**配置**（.volatile() 现读），不是状态文件字段。
  //
  // ⚠️ P1（2026-12-01 审计）：旧实现把 Config.paused 合并进 `readState()` 的返回值，
  //    而三层队列分支（drop/defer/裁剪/入队）都拿这个返回值**整份写回**权威状态 ⇒
  //    "配置暂停"被持久化成 `state.paused`；取消配置暂停后 state.paused 仍 true
  //    ⇒ **永久停摆**（只有手改状态文件才能恢复）。
  //    现在：Config 暂停只经 `pausedByConfig` 单独传给 decide（非持久化），
  //    状态读写一律用**权威快照** `store.read()`（与 noteHumanReply 同口径）。
  const pausedByConfig = () => (typeof cfg.getPaused === 'function' ? cfg.getPaused() : cfg.paused === true)

  /**
   * 读**权威状态**（唯一写回来源）：store（domain 优先、文件兜底）。
   *
   * 注意：这里**不合并** Config 的暂停开关。判定要不要说话由 `decide(..., { pausedByConfig })`
   * 负责；把配置态写回状态文件正是 P1 审计的根因。
   */
  const readState = () => store.read()

  /**
   * 写状态：唯一入口 store —— domain 可用只写 domain，否则只写文件。
   * 写前 store 会重读权威状态做 `lastUserMessageAt` 单调合并（只前进不回退）。
   */
  const writeState = async (next) => {
    // 锁所有权 gate（P2-2）：lost/非持有 ⇒ 不写状态（不跟持有者互写）。不侵入判定逻辑。
    if (typeof cfg.canWrite === 'function' && !cfg.canWrite()) {
      log(cfg.logPath, 'state-write-skipped', { reason: 'instance-lock-not-owner' })
      return false
    }
    const res = await store.write(next)
    if (!res.ok) {
      log(cfg.logPath, 'error', { where: 'state-write', writer: res.writer, statePath: cfg.statePath })
    }
    return res.ok
  }

  /**
   * 用户回话了 ⇒ 计数归零 + 解掉"因为没人理我所以闭嘴"的暂停。
   *
   * ⚠️ 2026-11-18 加。
   *
   * 原来 `unansweredCount` **只增不减**：连着两次主动开口没人理，
   * `unansweredCount >= maxUnanswered` ⇒ `paused = true` ⇒
   * **永远不开口了**——哪怕用户隔天就回了我。
   *
   * 人不是这样：搭了几次没人理、闷了；用户一回话，就又活过来了。
   * 但**手动暂停**（用户亲口说"别主动找我"）不能被这条自动解掉——
   * 所以要靠 `pausedReason` 区分（见 decide.js 的第 4 步）。
   *
   * ⚠️ 2026-11-28 加 `lastUserMessageAt` 实时记账（P1-2 根因修复）。
   *
   * ## 为什么由插件自己记 `lastUserMessageAt`
   *
   * 修之前这个字段只由 ingest phase 写（每天 04:00 一次）。ingest 是**独立进程**，
   * 它写的是 `proactive.json` / domain 的落盘 JSON；而插件读的是 domain 的
   * **进程内快照** ⇒ 看不到外部写入。于是 11-26 00:08 插件跨日重抽、
   * 把内存旧快照整份写回时，`lastUserMessageAt` 被**回滚**到 11-23
   * （实际 11-25 20:27 说过话）⇒ 沉默计时基准错了两天。
   *
   * 现在：**真人消息一到就当场记账**（时间 = 消息到达时刻），
   * 写状态时再由 `store.write` 做单调合并（`lastUserMessageAt` 只前进不回退）。
   * ingest 那份写降级为兜底镜像，不再是唯一真相。
   *
   * ⚠️ 只有**真人**消息才算（`source.kind === 'user'`）：
   *    插件自己投的（manas-proactive）、系统注入的（runtime-context 等）
   *    都不算用户在回话。
   *
   * @param {string|null} [atIso] - 这条真人消息的到达时刻（ISO）；不传则不更新 `lastUserMessageAt`
   */
  const noteHumanReply = async (atIso = null) => {
    // 锁所有权 gate（P2-2）：lost/非持有 ⇒ 不记账、不写状态/JitRL。
    if (typeof cfg.canWrite === 'function' && !cfg.canWrite()) return
    try {
      // ⚠️ 用**权威状态** `store.read()`（P1 审计后 readState 已等价于它）：
      //    任何"判定视图"（如 Config 暂停）都不许写回状态文件——
      //    把"配置暂停"持久化成"状态暂停"会导致解配置后仍停摆。
      const current = store.read()
      let changed = false
      if ((current.unansweredCount ?? 0) > 0) {
        current.unansweredCount = 0
        changed = true
      }
      if (current.paused && current.pausedReason === 'unanswered-cap') {
        current.paused = false
        current.pausedReason = null
        changed = true
        log(cfg.logPath, 'pause-released', { reason: 'human-replied' })
      }
      // ── lastUserMessageAt：只前进不回退（2026-11-28 P1-2）────────────
      if (atIso) {
        const prev = current.lastUserMessageAt
        const prevMs = prev ? Date.parse(prev) : NaN
        const nextMs = Date.parse(atIso)
        if (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs > prevMs)) {
          current.lastUserMessageAt = new Date(nextMs).toISOString()
          // 他说话了 ⇒ 沉默阈值重新抽（与 ingest 的 nextEligibleAt=null 同语义）
          current.nextEligibleAt = null
          changed = true
          log(cfg.logPath, 'last-user-message', { at: current.lastUserMessageAt, prev: prev ?? null })
        }
      }
      if (changed) await writeState(current)
      // ── JitRL：他回话了 ⇒ 未回的搭讪结算为正向（+1）──────────
      if (isJitrlOn(cfg)) {
        try {
          const jitrlFile = join(cfg.paths.state ?? '', 'jitrl-proactive.json')
          const jitrlStore = loadMemory(jitrlFile)
          const settled = settleOnReply(jitrlStore, {
            at: new Date().toISOString(),
            maxRows: cfg.jitrl?.maxRows,
          })
          if (settled) saveMemory(jitrlFile, jitrlStore)
        } catch (err) {
          log(cfg.logPath, 'error', { where: 'jitrl-settle-reply', message: String(err?.message ?? err) })
        }
      }
    } catch (err) {
      log(cfg.logPath, 'error', { where: 'note-human-reply', message: String(err?.message ?? err) })
    }
  }

  // domain 服务可选：拿得到就用它，拿不到就用文件。
  // `ctx.inject` 在依赖缺席时不注入 ⇒ 这里用一个"总是注入"的包装：
  // 先试着开 domain，开不了就按文件模式继续。
  const scopeWithDomain = scope
  void openDomain(scopeWithDomain)

  // `tryProactive` 是模块级函数，拿不到这里的闭包 ⇒ 把存取器挂到 cfg 上传进去。
  // （2026-11-17 踩过：闭包里的 readState 在函数作用域外 ⇒ "readState is not defined"，
  //   表现为搭讪彻底不投递、但日志只写一句 maintenance-rejected，很难查。）
  cfg.readState = readState
  cfg.writeState = writeState
  cfg.noteHumanReply = noteHumanReply
  // Config 暂停开关（非持久化判定视图）：P1 审计的根因修复 —— decide 通过
  // `opts.pausedByConfig` 读它，**绝不**把结果合并进要写回的状态对象。
  cfg.pausedByConfig = pausedByConfig
  // domain 句柄要能被 tryProactive 拿到（主题状态在里面）
  // ⚠️ `state` 这个名字在 tryProactive 那个函数作用域里**不可见**
  //    （它是 mount 里的局部 const）⇒ 挂到 cfg 上。
  cfg.getDomain = () => state.domain

  /** 三层机制是否开启（灰度开关；默认 classic） */
  const threeLayerOn = cfg.pipeline === 'three-layer'
  /** 囤料素材库文件（`<state>/proactive-stash.json`；三层 + gather 才用） */
  const stashFile = stashFileOf(paths)

  // ── 节奏拨盘（锚点发起 + 四档间隔，DESIGN-proactive-anchor-cadence.md）──
  // 只在三层 + 合法 `cadence.tier` 时启用；classic / 老三层（cfg 没 tier）零变化。
  const dial = resolveCadenceDial(cfg)
  const dialOn = threeLayerOn && dial.enabled
  /** 心跳周期按档位定（主路径仍是 idle 事件）；只收紧，不放松用户显式配的更密值 */
  const effectivePollMs = dialOn && dial.pollIntervalMs
    ? Math.min(cfg.pollIntervalMs, dial.pollIntervalMs)
    : cfg.pollIntervalMs

  // ── Layer 4 · `proactive_stash` 工具（三层 + gather 开时挂）──────────
  //
  // 只在灰度开启时注册 ⇒ classic 管线下模型看不到这个工具（行为零变化）。
  //
  // P3-4（2026-12-01 审计）：旧实现用同步 `scope.get('tools', false)` 注册**一次**，
  // 失败/服务晚到就永不重试，而 maybeGather 仍每天发"去调 proactive_stash"
  // ⇒ 白烧一回合。现在：
  //   ① 先探测一次；拿不到就登记**延迟注入**（cordis `inject` 在服务就绪时会回调，
  //      等价 probeInject 的重试语义）；
  //   ② 工具是否真挂上记成 `cfg.isStashToolReady()`，maybeGather 据此**不触发囤料**
  //      （见 tryProactive 的 maybeGather），只留一次 `gather-skipped` 审计日志。
  let stashToolReady = false
  let stashToolWarned = false
  const toolsServiceOf = (scoped) => (scoped && typeof scoped.get === 'function'
    ? scoped.get('tools', false)
    : null)
  const mountStash = (toolsService) => {
    if (stashToolReady) return true
    try {
      stashToolReady = mountStashTool(toolsService, {
        file: stashFile,
        capacity: cfg.gather?.M_high,
        ttlHours: cfg.gather?.ttlHours,
        logPath: cfg.logPath,
        // 入库成功 ⇒ 清 gatherDue（走单写者 store；不覆盖 Config 的暂停语义）
        markFulfilled: async () => {
          const cur = store.read()
          if (cur.gatherDue !== true) return true
          cur.gatherDue = false
          return writeState(cur)
        },
      }) === true
    } catch (err) {
      stashToolReady = false
      log(cfg.logPath, 'error', { where: 'stash-tool-register', message: String(err?.message ?? err) })
    }
    if (stashToolReady) stashToolWarned = false
    log(cfg.logPath, stashToolReady ? 'stash-tool-registered' : 'stash-tool-unavailable', {})
    return stashToolReady
  }
  if (threeLayerOn && cfg.gather?.enabled !== false) {
    mountStash(toolsServiceOf(scope))
    if (!stashToolReady) {
      // 延迟注入 = 重试：`tools` 服务晚到（精简 profile/HMR）时仍能补挂。
      // 优先用 wiring 的 probeInject（带 capability-degraded 审计），没有就退回裸 scope.inject。
      try {
        const inject = typeof cfg.probeInject === 'function'
          ? cfg.probeInject
          : (typeof scope.inject === 'function' ? (deps, cb) => scope.inject(deps, cb) : null)
        inject?.(['tools'], 'proactive-stash-tool', (scoped) => {
          mountStash(toolsServiceOf(scoped) ?? toolsServiceOf(scope))
        })
      } catch (err) {
        log(cfg.logPath, 'error', { where: 'stash-tool-inject', message: String(err?.message ?? err) })
      }
    }
  }
  /** 工具真挂上了吗（maybeGather 的触发闸；P3-4） */
  cfg.isStashToolReady = () => stashToolReady
  /** 工具不可用导致的囤料跳过：每次挂载周期只记一次（避免每轮 poll 刷屏） */
  cfg.noteStashToolUnavailable = () => {
    if (stashToolWarned) return
    stashToolWarned = true
    log(cfg.logPath, 'gather-skipped', { reason: 'tool-unavailable' })
  }

  scope.effect(() => {    // ── 记账：这个会话的第一条 user 消息是什么来源 ─────────────
    // 这是认出 phase 会话**最可靠**的信号：schedule 投递时写死
    // `source: { kind: 'schedule' }`（dsh-schedule/src/runtime.ts:353）。
    // 没有它，DSH 的 SessionHeader 又没有"自动化"标记，
    // phase 会话会被当成普通顶层会话 ⇒ 搭讪的话投进去 ⇒ 被当成用户在说话。
    //
    // ⚠️ 用 `agent/pre-step` 而不是 `agent/inbox/inserted`：
    //    后者的 emit 点（dsh-agent-loop/src/inbox.ts:228）只传 `{ message }`，
    //    **没有 agent** ⇒ 没法归到具体会话。
    //    pre-step 的 payload 是 `{ agent, messages, turn, step, ... }`（dsh-agent/src/runtime-types.ts:351）。
    const onPreStep = async (payload, next) => {
      try {
        const agent = payload?.agent
        const messages = Array.isArray(payload?.messages) ? payload.messages : []
        const users = messages.filter((m) => m?.role === 'user')
        const firstUser = users[0]
        if (agent && firstUser?.source?.kind) {
          rememberFirstSourceKind(agent, firstUser.source.kind)
        }
        // 用户在这个会话里说过话 ⇒ 它是真人对话，不是自动化会话
        const humanUsers = users.filter((m) => m?.source?.kind === 'user')
        if (agent && humanUsers.length) {
          rememberHumanSpoke(agent, true)
          // 真人回话了 ⇒ 未回计数归零 + 解掉"没人理所以闭嘴"的暂停
          // + 记下"他最后一次说话"（只前进不回退；同一消息只记一次）。
          // 时刻只能用**到达时刻**：DSH 的 UserMessage 没有时间戳字段
          //（`MessageBase` 只有 id/content/source，见 dsh-llm message.d.ts）。
          const fresh = collectFreshHumanMessages(humanUsers)
          if (fresh.length) void noteHumanReply(new Date().toISOString())
        }
      } catch (err) {
        log(cfg.logPath, 'error', { where: 'pre-step', message: String(err?.message ?? err) })
      }
      return next()
    }
    scope.on('agent/pre-step', onPreStep)

    // 路径 A：idle 事件
    const onStatus = async (payload) => {
      try {
        if (payload?.status !== 'idle') return
        const agent = payload.agent
        if (!agent) return
        if (!isRoot(agent, scope)) return
        await tryProactive(agent, cfg, scope, 'idle-event')
      } catch (err) {
        log(cfg.logPath, 'error', { where: 'idle-event', message: String(err?.message ?? err) })
      }
    }
    scope.on('agent/status', onStatus)

    // 路径 B：兜底轮询（会话彻底空闲时补一次）
    // ⚠️ 2026-11-13：不能遍历 roots() —— Desktop 里它返回空（见 agent-utils.js），
    //    改用自己维护的顶层 agent 集合。
    const roots = trackRootAgents(scope)
    const timer = setInterval(() => {
      try {
        const agents = roots.agents()
        // ── 诊断（2026-11-18 加）────────────────────────────────
        // 症状：poll 之后**连 trace 都没有** ⇒ 候选 agent 在
        //       `if (agent.status !== 'idle') continue` 那一行就被跳过了
        //       （那行不记日志 ⇒ 什么都不剩）。
        //       到底是"不在 roots 里"还是"status 不是 idle"，光看外面猜不出来
        //       ⇒ 让插件自己报。
        log(cfg.logPath, 'poll-agents', {
          roots: agents.length,
          agents: agents.map((a) => ({
            id: a?.id ?? null,
            session: a?.session?.id ?? a?.session?.header?.id ?? null,
            status: a?.status ?? null,
          })),
        })
        // ── 排序：用户最近待着的会话排前面（2026-11-17 加）──────
        //
        // 桌面版能同时有十几个顶层会话（一半是 phase 会话），
        // 搭讪该投给"他刚待过的那个"，不是注册表里的第一个。
        // humanSpoke = 这个会话里用户说过话；lastHumanAt = 什么时候说的。
        const ranked = [...agents].sort((a, b) => {
          const ha = humanSpoke(a) ? 1 : 0
          const hb = humanSpoke(b) ? 1 : 0
          if (ha !== hb) return hb - ha
          return lastHumanAt(b) - lastHumanAt(a)
        })
        for (const agent of ranked) {
          if (agent.status !== 'idle') continue    // 忙 → 直接跳过，不产生回合
          void tryProactive(agent, cfg, scope, 'poll')
        }
      } catch (err) {
        log(cfg.logPath, 'error', { where: 'poll', message: String(err?.message ?? err) })
      }
    }, effectivePollMs)
    if (typeof timer.unref === 'function') timer.unref()

    log(cfg.logPath, 'mount', {
      pollIntervalMs: effectivePollMs,
      statePath: cfg.statePath,
      code: codeFingerprint(),
      // 拨盘可观测性：档位 / 基础间隔 / 上限（排查"为什么半天没说话"用）
      ...(dialOn ? {
        cadence: {
          tier: dial.tier, baseGapMs: dial.baseGapMs, loneliness: dial.loneliness,
          capPerHour: dial.capPerHour, capPerDay: dial.capPerDay,
          blankHours: dial.blankHours, anchorTimes: dial.anchorTimes,
        },
      } : {}),
      // 飞书落点的依赖（dshHome 推不出来 ⇒ 直发必然失败）
      feishu: cfg.feishu?.enabled
        ? { enabled: true, dshHome: cfg.feishu.dshHome, ...cfg.feishu.debugEnv }
        : { enabled: false },
    })

    // ── 飞书直发自检（2026-11-18）────────────────────────────
    //
    // ## 它是什么
    //
    // 让**插件进程自己**跑一次完整的发送链路，并全程留痕。
    // 用途只有一个：**当"插件进程发不出去、而探针进程能发"时，缩小范围**。
    // （2026-11-18 就是靠它排除了"Electron 的 fetch 不一样"这个假设——
    //   自检在插件进程里**成功**了 ⇒ 网络栈没问题 ⇒ 方向转到 token 缓存。）
    //
    // ## 怎么触发（不会误触发）
    //
    // **写一个标志文件**，然后重载插件：
    //   ```
    //   New-Item -ItemType File -Force "D:\dsh\persona\助手\RUNTIME\state\feishu-selftest.flag"
    //   ```
    // 插件挂载后 6 秒跑一次自检，**跑完自动删掉标志文件**（一次性）。
    //
    // ⚠️ **为什么不用配置项**：配置项是"常驻设置"，
    //    万一忘了关 ⇒ 每次 HMR 重载都往用户飞书里刷一条测试消息。
    //    标志文件是"一次性的动作"⇒ 忘了最多下次重载时多跑一次，不会一直跑。
    //
    // ## 影响面
    //
    // - **不进 DSH 会话**（不走 agent.followup）⇒ 不打断任何对话
    // - 只在手动触发时跑 ⇒ 平时零影响
    // - 会在用户飞书里出现**一条**标着"自检"的消息（这是它唯一的外溢）
    const selftestFlag = join(paths.state ?? '', 'feishu-selftest.flag')
    // 2026-11-28 · P2：自检 setTimeout 原来不在 disposer 里 ⇒ 重载/卸载后仍可能
    // 用已 dispose 的闭包去发消息。登记起来，卸载时取消。
    let selftestTimer = null
    if (cfg.feishu?.enabled && existsSync(selftestFlag)) {
      selftestTimer = setTimeout(async () => {
        try {
          // 一次性 ⇒ 先删标志（失败也不重复跑）
          try { unlinkSync(selftestFlag) } catch { /* ignore */ }
          const res = await trySendToFeishu({
            text: '【飞书直发自检】这条路是插件进程自己跑的，不是聊天。',
            sessionId: null,
            chatId: null,
            appId: cfg.feishu.appId,
            appSecret: cfg.feishu.appSecret,
            dshHome: cfg.feishu.dshHome,
            logPath: cfg.logPath,
          })
          log(cfg.logPath, 'feishu-selftest', res)
        } catch (err) {
          log(cfg.logPath, 'error', { where: 'feishu-selftest', message: String(err?.message ?? err) })
        }
      }, 6000)
      selftestTimer?.unref?.()
    }

    return () => {
      clearInterval(timer)
      if (selftestTimer) { clearTimeout(selftestTimer); selftestTimer = null }
      roots.dispose()
      closeDomain()      // 重载/卸载 ⇒ 释放 domain（否则下次 open 会撞 already-open）
      log(cfg.logPath, 'unmount', {})
    }
  })

  /**
   * 对外句柄（2026-11-29 · C2 ingest 宿主内管线接线）。
   *
   * ingest 需要按协议把"昨日最后一刻真人发言"写进 proactive 状态，
   * 但**只能经单写者 store**（domain 可用写 domain，否则写文件镜像），
   * 不能在外部裸写 JSON（会回滚插件内存快照）。这里把 mount 内部的 store 暴露出去，
   * wiring 拿到后传给 `mountIngestInHost({ getProactiveStore })`。
   */
  return {
    store,
    /** 权威状态（不含 Config 暂停视图；写回只用它 —— P1 审计） */
    readState,
    writeState,
    /** Config 的暂停开关（判定视图，非持久化；诊断/外部判定复用） */
    pausedByConfig,
    /** 用户在会话里回话 ⇒ 未回计数归零 + lastUserMessageAt 只前进（供外部明确触发时用） */
    noteHumanReply,
    /** 当前 domain 句柄（诊断/其它子系统读主题状态用；不可裸写） */
    getDomain: () => state.domain,
  }
}

/** 只有顶层 agent 才参与 —— 纯任务子 agent 不需要人格搭讪 */
function isRoot(agent, ctx) {
  return isRootAgent(agent, ctx)
}

/**
 * 取 agent 的 **DSH 会话 id** —— 飞书那边按它查 chatId。
 *
 * ⚠️ 为什么要多路兜底：agent 上有好几个像 id 的字段，
 *    `agent.id`（agent 自己的）和 `session.id`（会话的）**不是一回事**。
 *    飞书插件的 state.json 里记的是**会话 id** ⇒ 拿错了就查不到 chatId。
 *    而 `agent.id` 到底是不是会话 id，取决于 Host 实现 ⇒ 多试几路。
 *
 * @param {object} agent
 * @returns {string|null}
 */
function sessionIdOf(agent) {
  const candidates = [
    agent?.session?.id,
    agent?.session?.header?.id,
    agent?.sessionId,
    agent?.id,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.startsWith('session-')) return c
  }
  // 都不是 session- 开头 ⇒ 返回第一个非空的，交给调用方去试
  for (const c of candidates) {
    if (typeof c === 'string' && c) return c
  }
  return null
}

async function tryProactive(agent, cfg, ctx, trigger) {
  // 锁所有权 gate（P2-2）：lost/非持有 ⇒ 本轮不判定/不生成/不投递（不烧 token、不重复搭讪）。
  // 只 gate"要不要执行这一轮"，不侵入 decide/住相/phase 判定逻辑。
  if (typeof cfg.canWrite === 'function' && !cfg.canWrite()) {
    log(cfg.logPath, 'skip', { trigger, reason: 'instance-lock-not-owner' })
    return
  }
  if (inFlight.has(agent)) return          // 同一 agent 只允许一个在途判定
  inFlight.add(agent)
  try {
    // ── phase 会话闸门（2026-11-14 加）─────────────────────────
    // 四个 phase（ingest/wiki/lint/reflect）是**自动化会话**：
    // 用户没在里面说话，schedule 投递的是协议指令。
    // 把主动搭讪的话投进去 = 让 LLM 在自动化会话里演"有人在跟你聊天"，
    // 那条话会被当成用户的话被下一轮认真对待（2026-11-14 出过事故：
    // 一句编造的"vault/raw 那份配置又改了"投进了 ingest 会话）。
    // 所以：**phase 会话一律不主动搭讪。**
    if (isPhaseAgent(agent, ctx)) {
      log(cfg.logPath, 'skip', { trigger, reason: 'phase-session' })
      return
    }

    // 宽限期：确认用户真的走开了（他可能马上又发消息）
    const grace =
      cfg.idleGraceMs.min + Math.random() * (cfg.idleGraceMs.max - cfg.idleGraceMs.min)
    log(cfg.logPath, 'trace', {
      trigger, stage: 'grace-wait', agent: agent?.id, graceMs: Math.round(grace),
      status: agent?.status,
    })
    await sleep(grace)
    if (agent.status !== 'idle') {         // 用户回来了 → 放弃
      log(cfg.logPath, 'skip', { trigger, reason: 'not-idle-after-grace' })
      return
    }
    log(cfg.logPath, 'trace', { trigger, stage: 'grace-done', agent: agent?.id })

    // 判定 + 生成在 maintenance 阶段跑：
    // 期间到达的用户消息留在 inbox，公开状态仍是 idle —— 不会插进对话流。
    //
    // ⚠️ 整段包在**全局串行闸**里（见文件头 withDeliveryLock）：
    //    一轮轮询有 17 个顶层会话，各自判定会连投好几条。
    //    拿到闸之后重新读状态 ⇒ 后到的会被 minGapMs 正常拦下。
    try {
      await withDeliveryLock(async () => {
        // ── 诊断（2026-11-18 加）──────────────────────────────
        // 症状：poll 之后**既没有 decision 也没有任何 skip**，
        //       状态也不动 ⇒ 卡在这段里的某一步，但**一行日志都没有**。
        //       今天是第二次被"静默卡住"坑到 ⇒ 每个关口都留痕。
        log(cfg.logPath, 'trace', { trigger, stage: 'got-lock', agent: agent?.id })
        await agent.runMaintenance(async () => {
        log(cfg.logPath, 'trace', { trigger, stage: 'in-maintenance' })
        const current = cfg.readState()
        // Config 的暂停开关：**判定视图**（P1 审计）——只传给 decide，绝不写回状态。
        const configPaused = typeof cfg.pausedByConfig === 'function' && cfg.pausedByConfig() === true
        // ── 三层灰度（DESIGN-proactive-3layer.md）──────────────────────
        // `pipeline` / `queue.enabled` 是**挂载时快照**（改配置要重载插件；灰度性质如此）。
        // classic ⇒ 下面所有新分支都不进 ⇒ 与旧行为逐字节等价。
        const threeLayer = cfg.pipeline === 'three-layer'
        const queueOn = threeLayer && cfg.queue?.enabled !== false
        // 节奏拨盘（锚点发起 + 四档间隔）：只在三层 + 合法 tier 时开；classic 零变化。
        const dial = resolveCadenceDial(cfg)
        const dialOn = threeLayer && dial.enabled

        // ── 选主题（2026-11-18 主题演进系统）──────────────────────
        //
        // **纯代码，0 LLM token**：四块地基（梗 / wiki 断言 / 住相 / daily）
        // → 候选池 → 按"轴 + 说过几次 + 多久没提"打分 → 选中一条。
        //
        // 为什么不再"全量素材让模型自己挑"：
        //   实测 11-18 上午 5 条里 4 条在讨老婆（梗池只有 3 条且全在 11-14，
        //   模型面对一堆同质素材只能挑占比最高的那个）。
        const themeStates = (() => {
          try {
            return readThemeStates(cfg.getDomain ? cfg.getDomain() : null)
          } catch (err) {
            log(cfg.logPath, 'error', { where: 'read-themes', message: String(err?.message ?? err) })
            return {}
          }
        })()
        // ── 候选池（P2-1：囤料来源只在三层 + gather 开时并入；classic 零差异）──
        const includeStashSeeds = threeLayer && cfg.gather?.enabled !== false
        const { seeds, snapshot } = collectSeeds(cfg.paths, { includeStash: includeStashSeeds })
        const guidance = snapshotGuidance(snapshot)
        // ── Utility 输入（三层）：未消费种子数 / M_ref ───────────────
        // "未消费"= 种子的具体话头没出现在主题状态的 usedSeeds 里（与 scoreThemes 同口径）。
        // classic 不算（少读一次主题状态、也不影响老日志）。
        // ⚠️ P2-2：同一个数也是"素材过载软抑制"的输入（freshSeedCount > M_high）。
        const freshSeeds = threeLayer ? freshSeedCount(seeds, themeStates) : 0
        const materialNeed = threeLayer
          ? computeMaterialNeed(freshSeeds, cfg.needs?.M_ref ?? 3)
          : null
        // ── JitRL 优势调制（2026-11-18，docs/PRD-JITRL.md）────────
        // 关闭 / 无记忆 / 邻居不足 / 出错 ⇒ 与 selectTheme 完全一致。
        const jitrlEnabled = isJitrlOn(cfg)
        const jitrlFile = join(cfg.paths.state ?? '', 'jitrl-proactive.json')
        const jitrlStore = jitrlEnabled ? loadMemory(jitrlFile) : null

        // ── 三层 Layer 3：先处理到点的 pending（重裁决，不硬发）────────
        //
        // pending 里的种子是**上一轮**判定选中的。到点时必须：
        //   1. 重跑 decide（energy/quiet-hours/duplicate 都可能变过）；
        //   2. 校验 contextHash（用户新发言 / 主题被别处消费 ⇒ 撤回）；
        // 不顺延硬发、也不无限挂：重排有界（maxReplan / graceMs），到界就撤回记账。
        let picked = null
        let verdict = null
        let pendingEntry = null

        if (queueOn) {
          // ── P3-4（2026-12-01 审计）：坏 pending 不许卡死队列 ────────────
          // 旧实现在遇到 null/坏项的 pending 时 `findDuePending` 会返回 null（或坏对象），
          // 调用方走 queue-wait 分支 ⇒ **永久卡死**。现在先剔除结构不合法的项并记账，
          // 剩下的才进"到点/等待"判定；全被剔除时继续走正常选主题（不 return）。
          const rawPending = Array.isArray(current.pending) ? current.pending : []
          const { kept: pendingList, invalid: invalidPending } = pruneInvalidPending(rawPending)
          if (invalidPending.length) {
            current.pending = pendingList
            await cfg.writeState(current)
            for (const bad of invalidPending) {
              log(cfg.logPath, 'decision', {
                trigger, pipeline: 'three-layer', shouldSpeak: false,
                reason: 'pending-dropped', pendingDropped: 'invalid',
                theme: bad?.seedId ?? null, pending: pendingList.length,
              })
            }
            log(cfg.logPath, 'queue-pruned', {
              trigger, dropped: invalidPending.length, pending: pendingList.length,
            })
          }
          const due = findDuePending(pendingList, new Date())
          if (due) {
            const dueThemeState = themeStates[due.seedId] ?? null
            picked = { seed: due.seed, state: dueThemeState }
            verdict = decide(current, cfg, new Date(), true, {
              theme: picked, pipeline: cfg.pipeline, materialNeed,
              freshSeedCount: freshSeeds,
              pausedByConfig: configPaused,
            })
            const themeConsumed = Boolean(
              dueThemeState?.usedSeeds?.includes(due.seed?.seed ?? ''),
            )
            const action = evaluatePending({
              entry: due,
              state: current,
              themeState: dueThemeState,
              now: new Date(),
              verdict,
              currentHash: contextHash(current, dueThemeState),
              themeConsumed,
              maxReplan: Number.isFinite(cfg.cadence?.maxReplan) ? cfg.cadence.maxReplan : DEFAULT_MAX_REPLAN,
              graceMs: Number.isFinite(cfg.cadence?.graceMs) ? cfg.cadence.graceMs : DEFAULT_PENDING_GRACE_MS,
              deferMs: Number.isFinite(cfg.cadence?.deferMs) ? cfg.cadence.deferMs : DEFAULT_DEFER_MS,
            })
            // ⚠️ P3-5（审计）：`...verdict` 必须**在前** —— verdict 在"本来可以发"时
            // 是 shouldSpeak:true，但撤回/重排都**不是发送** ⇒ 日志口径必须是 false。
            const pendingLog = {
              trigger,
              pipeline: 'three-layer',
              ...verdict,
              shouldSpeak: false,
              theme: due.seedId,
              themeAxis: due.seed?.axis ?? null,
            }
            if (action.action === 'drop') {
              // 撤回并记账（R7 可审计）：宁可不说，也不说一句过时的话
              current.pending = withoutPending(pendingList, due)
              await cfg.writeState(current)
              log(cfg.logPath, 'decision', {
                ...pendingLog, reason: 'pending-dropped', pendingDropped: action.reason,
                pending: current.pending.length,
              })
              return
            }
            if (action.action === 'defer') {
              // 有界重排：dueAt 往后推 + replanCount+1（到上限/超 grace 会先 drop）
              current.pending = pendingList.map((p) => (p === due ? action.entry : p))
              await cfg.writeState(current)
              log(cfg.logPath, 'decision', {
                ...pendingLog, reason: 'pending-deferred', pendingReplanned: action.reason,
                replanCount: action.entry.replanCount, dueAt: action.entry.dueAt,
                pending: current.pending.length,
              })
              return
            }
            pendingEntry = due          // action === 'send' ⇒ 走下面的生成/投递
          } else if (pendingList.length) {
            // 静默有界（R5）：积压超过 maxPending ⇒ 必须处理（丢最老的一条 + 记账），
            // 不许无限挂着。正常路径一轮只入队一条，这里防的是外部写入/历史积压。
            const maxPending = Number.isFinite(cfg.cadence?.maxPending) ? cfg.cadence.maxPending : 6
            if (pendingList.length > maxPending) {
              let next = [...pendingList]
              let droppedCount = 0
              while (next.length > maxPending) {
                const oldest = next.reduce((a, b) => (Date.parse(a.dueAt) <= Date.parse(b.dueAt) ? a : b))
                next = next.filter((x) => x !== oldest)
                droppedCount += 1
                log(cfg.logPath, 'decision', {
                  trigger, pipeline: 'three-layer', shouldSpeak: false,
                  reason: 'pending-dropped', pendingDropped: 'overflow',
                  theme: oldest.seedId, pending: next.length,
                })
              }
              current.pending = next
              await cfg.writeState(current)
              log(cfg.logPath, 'queue-trimmed', { trigger, dropped: droppedCount, pending: next.length })
            }
            // 还没到点：本轮不另开新话题（先把手里这条说出来），也不烧 LLM
            log(cfg.logPath, 'queue-wait', {
              trigger, pending: (current.pending ?? pendingList).length,
              nextDueAt: (current.pending ?? pendingList)[0]?.dueAt ?? null,
            })
            return
          }
        }

        if (!picked) {
        // ── verbalized logit（论文降级实现）：一次调用拿候选 0-100 分 ──
        // 没有 logprobs 的端点走这条；失败 ⇒ verbal=null ⇒ 规则先验分。
        let verbal = null
        if (jitrlEnabled && cfg.jitrl?.scoring === 'verbalized') {
          try {
            const liveModel = typeof cfg.getModel === 'function' ? cfg.getModel() : cfg.model
            const nowMs = new Date()
            const top = scoreThemes(seeds, themeStates, {
              currentAxis: guidance?.preferAxis ?? null,
              now: nowMs.toISOString(),
            }).sort((a, b) => b.score - a.score).slice(0, cfg.jitrl?.topCandidates ?? 8)
            const labels = top.map((entry) => entry.seed.seed ?? entry.seed.text ?? entry.seed.id)
            // ⚠️ 第一参必须是本函数的 `ctx`（= 调用方传入的 mount scope，带 .llm）：
            //    tryProactive 是模块级函数，作用域里没有 mount 的 `scope` 绑定。
            //    2026-11-28 修：原写 `scope` ⇒ ReferenceError 被下面 catch 吞掉
            //    ⇒ verbal 恒 null ⇒ verbalized 打分生产死路（只走规则先验）。
            const probs = await scoreCandidates(ctx, { model: liveModel }, {
              state: [
                `energy=${(current.energy ?? 0.5).toFixed(2)}`,
                `recent=${(current.recentProactive ?? []).map((r) => r.topic ?? '').filter(Boolean).join(' / ').slice(0, 200) || 'none'}`,
              ].join('; '),
              candidates: labels,
            })
            if (probs) {
              verbal = Object.fromEntries(top.map((entry, i) => [entry.seed.id, probs[i]]))
            }
          } catch (err) {
            log(cfg.logPath, 'error', { where: 'jitrl-verbalized', message: String(err?.message ?? err) })
          }
        }

        picked = selectWithAdvantage(seeds, themeStates, {
          // P2 分层解耦（DI）：先验打分器由本域注入（原 jitrl 直取 proactive/themes.js，
          // 构成 jitrl↔proactive 环）。传同一个 scoreThemes ⇒ 打分行为逐字节一致。
          scoreFn: scoreThemes,
          currentAxis: guidance?.preferAxis ?? null,
          now: new Date().toISOString(),
          jitrl: cfg.jitrl,
          store: jitrlStore,
          state: current,
          verbal,
          onDecision: (info) => log(cfg.logPath, 'jitrl-decision', info),
        })
        }   // end: 只在"没有到点 pending"时才选新主题
        const themeBrief = picked ? expandTheme(picked.seed) : ''
        const themeCtx = picked
          ? { brief: themeBrief, guidance: guidance?.guidance ?? '', saidTimes: picked.state?.saidTimes ?? 0 }
          : null

        // ── 判定 ────────────────────────────────────────────────
        // 三层：到点重裁决时 verdict 已在上面跑过（不重复跑 —— decide 会改 state）。
        if (!verdict) {
          verdict = decide(current, cfg, new Date(), Boolean(themeBrief), {
            theme: picked ? { seed: picked.seed, state: picked.state } : null,
            pipeline: cfg.pipeline,
            materialNeed,
            // P1：Config 暂停是**判定视图**（不写回）；P2-2：素材过载软抑制输入
            freshSeedCount: freshSeeds,
            pausedByConfig: configPaused,
          })
        }
        if (verdict.stateChanged) await cfg.writeState(current)

        // ── 三层 Layer 4：低能量/素材空 ⇒ 去囤料（设计 §5）────────────
        //
        // 触发条件都在纯代码里（gatherDecision）：
        //   - 低能量日（energy < lowEnergyMax）；
        //   - **素材空**（拨盘模式）。
        // ⚠️ P2-2（2026-12-01 审计）：只在**本轮回合不发消息**时调用（见调用点）——
        //    同一轮既投锚点触发指令又投囤料指令，两条 role:'user' 互相打架。
        // 执行靠 agent.followup 的**系统指令**（不是新 session、不是给用户发消息）；
        // 先写 lastGatherAt 再发 ⇒ 失败不补、不会反复刷 token。
        const maybeGather = async () => {
          if (!threeLayer || cfg.gather?.enabled === false) return
          // ── P3-1（2026-12-01 审计）：`gatherDue` 的生命周期 ─────────────
          // 它是"囤料请求已发出、agent 还没入库"的在途标记。旧实现只写不清：
          //   - 入库成功由 proactive_stash 的 markFulfilled 清（正常路径）；
          //   - 失败/模型没调工具 ⇒ 永远 true，且没有任何读点（死字段）。
          // 现在统一清理时机：**超过 cooldown 仍未兑现 ⇒ 视为失败不补（设计 §5），作废**。
          if (current.gatherDue === true) {
            const last = Date.parse(current.lastGatherAt ?? '')
            const cooldownMs = (Number.isFinite(cfg.gather?.cooldownHours) ? cfg.gather.cooldownHours : 24) * 3600_000
            const nowMs = Date.now()
            if (!Number.isFinite(last) || nowMs - last >= cooldownMs) {
              current.gatherDue = false
              await cfg.writeState(current)
              log(cfg.logPath, 'gather-request-expired', {
                trigger, lastGatherAt: current.lastGatherAt ?? null,
              })
            }
          }
          // 手动暂停（用户亲口说"别主动找我"，或配置里勾了暂停）⇒ 连后台囤料也别跑
          //（省 token、守边界）。自动暂停（unanswered-cap）不算 —— 那只是"他不理我"，
          // 不妨碍自己攒素材。⚠️ P1：配置暂停走 `configPaused`，不看 state.paused。
          if (configPaused) return
          if (current.paused && current.pausedReason !== 'unanswered-cap') return
          // 半夜不跑（囤料会花 agent 一回合；没必要在免打扰时段烧）
          if (inQuietHours(new Date(), current.quietHours ?? cfg.quietHours)) return
          // ── P3-4（2026-12-01 审计）：工具没挂上就不触发囤料 ─────────────
          // 旧实现工具注册失败仍每天发"去调 proactive_stash"，模型调不到工具 ⇒
          // 这一回合纯白烧。现在：工具不可用 ⇒ 跳过（只记一次审计日志），
          // 等延迟注入把工具补挂上后自然恢复。
          if (typeof cfg.isStashToolReady === 'function' && !cfg.isStashToolReady()) {
            cfg.noteStashToolUnavailable?.()
            return
          }
          const decision = gatherDecision({
            state: current, gatherCfg: cfg.gather, now: new Date(),
            // 拨盘模式：素材空也触发囤料（锚点保底，素材让话更有他）
            materialEmpty: dialOn && freshSeeds === 0,
          })
          if (!decision.due) return
          const at = new Date().toISOString()
          current.gatherDue = true
          current.lastGatherAt = at
          await cfg.writeState(current)
          log(cfg.logPath, 'gather-requested', { trigger, reason: decision.reason, energy: current.energy })
          try {
            agent.followup({
              id: `manas-gather-${randomUUID()}`,
              role: 'user',
              content: [{ type: 'text', text: buildGatherInstruction({
                guidance: guidance?.guidance ?? '',
                // P2-2：按触发原因分文案（low-energy / no-material）
                reason: decision.reason,
              }) }],
              source: {
                kind: 'manas-gather',
                form: 'notice',
                // P2-2：summary 也按 reason 分（界面上"为什么来这条"要能看出区别）
                summary: decision.reason === 'no-material'
                  ? '助手素材囤积：没素材，后台找一条关系向素材入库，不是用户消息'
                  : '助手低能量囤料：后台找一条关系向素材入库，不是用户消息',
              },
            })
            log(cfg.logPath, 'gather-dispatched', { trigger, energy: current.energy })
          } catch (err) {
            // 失败不补（lastGatherAt 已写）；只留痕
            log(cfg.logPath, 'error', { where: 'gather-dispatch', message: String(err?.message ?? err) })
          }
        }

        const decisionLog = {
          trigger,
          hasMaterial: Boolean(themeBrief),
          theme: picked?.seed?.id ?? null,
          themeAxis: picked?.seed?.axis ?? null,
          themeSaid: picked?.state?.saidTimes ?? 0,
          ...verdict,
          theme: verdict.theme ? { id: verdict.theme.seed.id, saidTimes: verdict.theme.state?.saidTimes ?? 0 } : null,
        }
        // 三层专属字段（classic 日志保持原样，零差异）
        if (threeLayer) {
          decisionLog.pipeline = 'three-layer'
          decisionLog.materialNeed = materialNeed
          // P2-2：素材过载软抑制的可观测输入（审计/排障用）
          decisionLog.freshSeeds = freshSeeds
          decisionLog.materialOverloaded = verdict.materialOverloaded === true
          decisionLog.pending = queueOn ? (current.pending ?? []).length : 0
          if (pendingEntry) decisionLog.fromPending = pendingEntry.seedId
          // 锚点发起（拨盘）：这次是哪个锚点开的头（时间/空白/情绪 —— 无素材时才有）
          if (dialOn) {
            decisionLog.dial = { tier: dial.tier, baseGapMs: dial.baseGapMs }
            decisionLog.anchor = verdict.anchor ? verdict.anchor.kind : null
            decisionLog.anchorSlot = verdict.anchor?.slot ?? null
          }
        }

        // ── 三层 Layer 3 · 入队：选中先入队，不立刻发 ─────────────────
        //
        // 为什么不立刻发：入队时判定正确 ≠ 发送时正确（用户可能马上说话、
        // 另一个会话也可能投了搭讪）。到点重裁决在上一段。
        // ⚠️ 拨盘的**锚点保底**没有种子（picked=null）⇒ 不进队列（pending 项必须带种子）；
        //    锚点就是"此刻该说的话"，到点再改反而失去"这一时段"的意义。
        if (verdict.shouldSpeak && queueOn && !pendingEntry && picked) {
          // P2-4（2026-12-01 审计）：旧实现 `dueAt` 恒 = now（入队即到点 ⇒ 队列退化成同步发）。
          // 现在入队延迟 `max(0, minGap/2)`：给"到点重裁决"留出真实时间差，
          // 也避免"刚判定完立刻发"把 minGap 变成摆设。
          const enqueueNow = new Date()
          const entry = makePendingEntry({
            seed: picked.seed,
            themeState: picked.state,
            state: current,
            now: enqueueNow,
            dueAt: pendingDueAt({ now: enqueueNow, state: current, cfg }),
            reason: verdict.motive ?? 'selected',
          })
          const maxPending = Number.isFinite(cfg.cadence?.maxPending) ? cfg.cadence.maxPending : 6
          const list = Array.isArray(current.pending) ? current.pending : []
          let next = [...list]
          let droppedCount = 0
          // 静默有界：超 maxPending ⇒ 必须处理（丢掉最老的一条并记账，不许无限挂）
          while (next.length >= maxPending && next.length > 0) {
            const oldest = next.reduce((a, b) => (Date.parse(a.dueAt) <= Date.parse(b.dueAt) ? a : b))
            next = next.filter((x) => x !== oldest)
            droppedCount += 1
            log(cfg.logPath, 'decision', {
              trigger, pipeline: 'three-layer', shouldSpeak: false,
              reason: 'pending-dropped', pendingDropped: 'overflow',
              theme: oldest.seedId, pending: next.length,
            })
          }
          next.push(entry)
          current.pending = next
          await cfg.writeState(current)
          log(cfg.logPath, 'decision', {
            ...decisionLog,
            pendingEnqueued: true,
            pendingDroppedOverflow: droppedCount,
            pendingDueAt: entry.dueAt,
            pending: next.length,
          })
          return
        }

        log(cfg.logPath, 'decision', decisionLog)

        if (!verdict.shouldSpeak) {
          // 三层：不说话的日子也不是白过 —— 低能量/素材空都去囤料（设计 §5）
          await maybeGather()
          return
        }

        // ── P2-2（2026-12-01 审计）：**发言轮不囤料** ────────────────────
        // 旧实现在这里对锚点轮再调一次 maybeGather ⇒ 同一轮向 inbox 投两条
        // role:'user'：锚点触发指令 + 囤料系统指令。两条指令互相打架
        //（囤料文案写死"不要主动找用户说话"，锚点要求"把这句话说出来"），
        // 模型要么不听锚点、要么把囤料当用户请求回答。
        // 现在只在"本轮回合不发消息"（上面的 !shouldSpeak 分支）囤料；
        // 发言轮（锚点/主题/队列投递）一律不囤，保证同一轮最多一条 followup。

        // ── 三层：pending 投递/生成失败 ⇒ 有界重排（不无限重试、不无限挂）──
        const notePendingFailure = async (reason) => {
          if (!pendingEntry) return
          const maxReplan = Number.isFinite(cfg.cadence?.maxReplan) ? cfg.cadence.maxReplan : DEFAULT_MAX_REPLAN
          const replan = (pendingEntry.replanCount ?? 0) + 1
          if (replan > maxReplan) {
            current.pending = withoutPending(current.pending, pendingEntry)
            await cfg.writeState(current)
            log(cfg.logPath, 'decision', {
              trigger, pipeline: 'three-layer', shouldSpeak: false,
              reason: 'pending-dropped', pendingDropped: reason,
              theme: pendingEntry.seedId, pending: (current.pending ?? []).length,
            })
            return
          }
          const next = {
            ...pendingEntry,
            replanCount: replan,
            dueAt: new Date(
              Date.now() + (Number.isFinite(cfg.cadence?.deferMs) ? cfg.cadence.deferMs : DEFAULT_DEFER_MS),
            ).toISOString(),
          }
          current.pending = (current.pending ?? []).map((p) => (p === pendingEntry ? next : p))
          await cfg.writeState(current)
          log(cfg.logPath, 'decision', {
            trigger, pipeline: 'three-layer', shouldSpeak: false,
            reason: 'pending-deferred', pendingReplanned: reason,
            theme: pendingEntry.seedId, replanCount: next.replanCount, dueAt: next.dueAt,
            pending: (current.pending ?? []).length,
          })
        }

        const liveModel = typeof cfg.getModel === 'function' ? cfg.getModel() : undefined
      const liveFallback = typeof cfg.getFallbackModels === 'function' ? cfg.getFallbackModels() : undefined
      const effectiveCfg = {
        ...cfg,
        ...(liveModel ? { model: liveModel } : {}),
        ...(liveFallback ? { fallbackModels: liveFallback } : {}),
      }
        const { text, failure } = await generateMessage(
          ctx, effectiveCfg, current, verdict, new Date(), null, themeCtx,
        )
        if (!text) {
          log(cfg.logPath, 'error', { where: 'generate', failure, motive: verdict.motive })
          await notePendingFailure('generate-failed')
          return
        }

        // 投递 —— 只有到这里才产生一次对话
        //
        // ⚠️ 不能 import { createUserMessage } from '@deepseek-ai/dsh-llm'：
        //    本插件是以 link: 方式装进 profile 的，Node 解析裸包名会从**真实路径**
        //    （D:\dsh\persona\...）往上找 node_modules，找不到 profile 的那份 → ERR_MODULE_NOT_FOUND。
        //    所以这里手搓 UserMessage 字面量：id 非空字符串、role='user'、
        //    content 是 ContentBlock[]、source.kind 非空字符串 —— 满足 session 的持久化校验。
        //
        // ⚠️ **归属（2026-11-18 重做）**：
        //    投进去的是一条**明确标注角色的触发指令**，让模型把那句话
        //    **作为自己的 assistant 输出说出来**——
        //    而不是把搭讪原话当 user 消息投进去（那样模型会当成用户在说，
        //    回出来的是"回应"，渠道发出去的也就不是搭讪本身）。
        //    详见 lib/proactive/llm.js 的 TRIGGER_PREFIX。
        //
        //    `form:'notice'` + `summary` 让界面那行也写明是谁在说话。
        //
        // ── 渠道：飞书直发优先（2026-11-18 加，用户选的方案 A）────────
        //
        // 目标会话若是**飞书会话** ⇒ 直接调飞书 API 把这句话发过去。
        // 发成功了**就不再往 DSH 会话投**（否则同一个意思在两处各来一遍）。
        //
        // 为什么要直发（而不是让飞书插件转发）：
        //   飞书插件只处理 `assistant/message`，且要求有**活跃 run**——
        //   而 run 是用户**在飞书发消息时**才建的。它不暴露任何服务给别的插件
        //   ⇒ DSH 生态里没有"插件主动往渠道推消息"的通道。
        //
        // 失败（没配 appId/secret、不是飞书会话、API 报错）⇒ **回落**到投 DSH 会话。
        // 绝不因为发不出去就不说话。
        let deliveredToFeishu = false
        if (cfg.feishu?.enabled) {
          const sessionId = sessionIdOf(agent)
          const res = await trySendToFeishu({
            text,
            sessionId,
            chatId: cfg.feishu.chatId || null,
            appId: cfg.feishu.appId,
            appSecret: cfg.feishu.appSecret,
            dshHome: cfg.feishu.dshHome,
            logPath: cfg.logPath,      // 诊断：换 token 的每一步都要留痕
          })
          if (res.ok) {
            deliveredToFeishu = true
            log(cfg.logPath, 'deliver-feishu', {
              motive: verdict.motive,
              chatId: res.chatId,
              via: res.via,              // 'latest:reply' / 'session:reply' / '…:send'
              replyTo: res.replyTo ?? null,   // 回复到了哪条消息（落点排查用）
              messageId: res.messageId,
              sessionId,                 // 查 chatId 用的会话 id —— 排查路由问题要看这个
              text,
            })
          } else {
            log(cfg.logPath, 'deliver-feishu-failed', {
              motive: verdict.motive, error: res.error, via: res.via,
            })
          }
        }

        if (!deliveredToFeishu) {
          try {
            agent.followup({
              id: `manas-proactive-${randomUUID()}`,
              role: 'user',
              content: [{ type: 'text', text: buildTriggerMessage(text) }],
              source: {
                kind: 'manas-proactive',
                form: 'notice',
                summary: '助手主动搭讪：这条是助手自己开口说的话，不是用户发的',
              },
            })
          } catch (err) {
            log(cfg.logPath, 'error', { where: 'deliver', message: String(err?.message ?? err) })
            await notePendingFailure('deliver-failed')
            return
          }
        }

        // 更新状态
        const nowIso = new Date().toISOString()

        // ── JitRL：发送成功后结算上一条 + 登记本条（2026-11-18）──
        // 只认行为信号：他回了 ⇒ +1；下一条发出时还没回 ⇒ -1。
        if (jitrlEnabled && picked) {
          try {
            const sig = stateSignature(current, new Date(nowIso), guidance?.preferAxis ?? null)
            settleOnSend(jitrlStore, { sig, action: picked.seed.id }, {
              at: nowIso,
              replyWindowMs: cfg.jitrl?.replyWindowMs,
              maxRows: cfg.jitrl?.maxRows,
            })
            saveMemory(jitrlFile, jitrlStore)
          } catch (err) {
            log(cfg.logPath, 'error', { where: 'jitrl-settle-send', message: String(err?.message ?? err) })
          }
        }

        current.todayCount = (current.todayCount ?? 0) + 1
        current.unansweredCount = (current.unansweredCount ?? 0) + 1
        current.lastProactiveAt = nowIso
        current.recentProactive = [
          { at: nowIso, motive: verdict.motive, topic: text.slice(0, 40) },
          ...(current.recentProactive ?? []),
        ].slice(0, 5)
        current.nextEligibleAt = null
        // 三层：这条是从队列里发出去的 ⇒ 出队（消费在下面 advanceTheme）
        if (pendingEntry) current.pending = withoutPending(current.pending, pendingEntry)
        await cfg.writeState(current)

        // ── 推进主题状态（2026-11-18 主题演进系统）──────────────
        //
        // 说完之后这条线往前走一步：saidTimes++、stage 推进、
        // 记下用过的具体话头（同一个话头不消费两次）。
        // ⇒ 下次选主题时，这条线会因为"说过几次 / 刚说过"被降权或冷却，
        //    自然换到别的线上去 ⇒ **这就是"演进"**。
        if (picked) {
          const nextTheme = advanceTheme(picked.state, picked.seed, nowIso)
          let okTheme = false
          try {
            okTheme = await writeThemeState(cfg.getDomain ? cfg.getDomain() : null, nextTheme)
          } catch (err) {
            // ⚠️ **不许静默**（2026-11-18 踩过：中文 id 被 domain 拒绝，
            //    错误被吞 ⇒ 记录静默丢失 ⇒ 主题状态永远不更新）
            log(cfg.logPath, 'error', {
              where: 'write-theme', id: nextTheme.id, message: String(err?.message ?? err),
            })
          }
          log(cfg.logPath, 'theme-advance', {
            id: nextTheme.id, saidTimes: nextTheme.saidTimes, stage: nextTheme.stage, saved: okTheme,
          })
        }

        log(cfg.logPath, 'deliver', {
          motive: verdict.motive,
          text,
          ...(pendingEntry ? { pendingDelivered: pendingEntry.seedId } : {}),
        })
        })
      })
    } catch (err) {
      // runMaintenance 在 agent 正忙时同步抛错 —— 放弃这次，不打扰
      log(cfg.logPath, 'skip', { trigger, reason: 'maintenance-rejected', message: String(err?.message ?? err) })
    }
  } finally {
    inFlight.delete(agent)
  }
}
