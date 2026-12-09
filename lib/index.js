/**
 * dsh-doubao-memory —— 根入口
 *
 * 装上它，DSH 一启动就该知道四件事：
 *   1. **初始化**：人格实例目录不存在 ⇒ 自己从 templates/ 长出来；人格入口 AGENTS.md 写进工作区
 *   2. **运行**：四个 phase 自动注册；主动搭讪与 per-turn 住相自动挂载
 *   3. **维护**：lint 的老化、schedule 的幂等自愈、残留任务清理
 *   4. **可配置**：`persona` 设定填好后自动生成本地人格文件与初始末那识；
 *      四个 phase 的模型可跟随主模型、也可单独指定
 *
 * 用户**不需要先跑任何脚本**（`setup-persona.ps1` 只是给"想在装之前就看到实例"的人用的等价物）。
 */

import { join } from 'node:path'
import { writeFileSync, existsSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { resolvePaths } from './paths.js'
import { ensureInstance, writePersonaEntry } from './bootstrap.js'
// 2026-11-28 · P2 分层解耦：wiring 只经各域 facade（index.js）取公开入口，
// 不再直取 proactive/feishu、memory/store、memory/tools、phases/service、persona-* 内部。
import { mount as mountProactive, resolveFeishuCredentials, readAppSecret, resetProactiveRuntime } from './proactive/index.js'
import { mount as mountSnapshot, clearInputsCache } from './snapshot/index.js'
import {
  openMemoryStore, setFactMemoryStore, getFactMemoryStore,
  buildFactView, SOLIDIFY_CONFIG_DEFAULTS,
  mountFactMemoryTools, mountFactExtract, mountDailySafetyNet,
  createRetrieverSelector,
} from './memory/index.js'
import { mount as mountMemorySystem, armPhaseCleanup, disarmPhaseCleanup } from './memory-system.js'
import { mount as mountPhaseQuiet } from './phase-quiet.js'
import { setPhaseTitlePrefix, resetPhaseTitlePrefix } from './phase-detect.js'
import { mountPhaseService, collectApiKeyEnvNames } from './phases/index.js'
import { mountLintInHost } from './lint/index.js'
import { mountWikiInHost } from './wiki/index.js'
import { mountIngestInHost } from './ingest/index.js'
import { mountReflectInHost } from './reflect/index.js'
import { setDevMode, isDevMode, lastToggle, writeDenial, renderCoordinatorSection, resetDevMode } from './devmode.js'
import { isRootAgent } from './agent-utils.js'
import { isPhaseAgent } from './phase-detect.js'
import { acquireInstanceLock, HEARTBEAT_MS } from './instance-lock.js'
import { PERSONA_VIEW, FACT_VIEW, writeView } from './views.js'
import {
  generatePersonaFiles, hasPersonaContent, mountPersonaPrompt,
  classifyPersonaDir, listPersonas, resolveActivePersona, writeOrigin,
} from './persona/index.js'
import { Config, migrateConfig, CONFIG_SCHEMA_VERSION, resolveInHost } from './config.js'
import { log, appendRotated } from './log.js'

export { Config }

const DEFAULTS = {
  enabled: true,
  /** 数据根目录（默认 = 包根）。指到别处 = 这个包只提供机制，不带记忆。 */
  dataRoot: null,
  /** 状态目录（默认 <dataRoot>/RUNTIME/state） */
  stateDir: null,
  /** 对方的称呼（协议里的 {USER}） */
  userName: '用户',
  /** 我自己的名字（协议里的 {ASSISTANT}） */
  assistantName: '助手',
  proactive: { enabled: true },
  snapshot: { enabled: true },
  memory: { enabled: true },
  factMemory: { enabled: true, extractOnIdle: true, dailySafetyNet: true },
  /**
   * 人格入口（AGENTS.md）安装：DSH 的 `dsh-agent-instructions` 只自动加载
   * **工作区根**的 AGENTS.md。插件启动时会自动写过去
   * （**只在不存在时写**，不覆盖用户改过的版本）。
   */
  personaEntry: { enabled: false, path: null, overwrite: false },
  /** dev 协调模式：主 agent 只写文档，代码写入强制派子代理（默认关） */
  devMode: { enabled: false },
  /** 人格设定（用户手填；填了就生成人格文件） */
  persona: null,
  /** 四个 phase 的模型：follow = 跟随主模型，custom = 单独指定 */
  phaseModel: { mode: 'follow', provider: '', model: '' },
}

/** 读一个配置值。
 *
 * ⚠️ `.volatile()` 字段在 schema 里是**引用**，必须 `.get()` 才拿到当前值；
 *    非 volatile 字段是普通值。两种形态都要认——设置页保存走的是 volatile 路径。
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
 * 取**可选**宿主服务（C2 ingest 读会话用）。
 *
 * `scope.get(name, false)`：服务缺席也不抛（cordis proxy 直接取未注入服务会抛）。
 * 会话读取服务（sessionQuery 等）是 **optional**：旧 DSH / 精简 profile 可能没有，
 * 那时 ingest runner 会返回 `no-session-source` 跳过（不写假日报），headless 回退仍可用。
 *
 * @param {object} scope
 * @param {string} name
 * @returns {object|null}
 */
function safeServiceOf(scope, name) {
  try {
    const v = scope?.get?.(name, false)
    return v ?? null
  } catch {
    return null
  }
}

/**
 * 这个值是不是 schemastery schema？
 *
 * ⚠️ schemastery 的 schema **是函数**（`typeof Config === 'function'`），
 *    不是对象。所以不能用 `typeof x === 'object'` 判断——
 *    2026-11-14 我这么写，探针永远返回 false，白排查了两轮。
 *    DSH 自己的判据是 `'toJSON' in schema`（dsh-settings/lib/index.js:539）。
 */
function schemasteryLike(x) {
  try {
    return (typeof x === 'function' || (typeof x === 'object' && x !== null)) && 'toJSON' in x
  } catch {
    return false
  }
}

/** 把配置里的人格设定归一成一个普通对象 */
function readPersona(config) {
  const p = config.persona ?? {}
  // ⚠️ 数组字段整体也是 volatile 引用 ⇒ 必须**先 unwrap 数组本身**再逐项 unwrap。
  //    先按数组遍历会得到 []（Array.isArray(ref) 为 false），
  //    表现出来就是"填了性格特质但生成的 SOUL 里没有"。
  const arr = (v) => {
    const raw = unwrap(v, [])
    if (!Array.isArray(raw)) return []
    return raw.map((x) => String(unwrap(x, '') ?? '')).filter(Boolean)
  }
  const str = (v, d = '') => String(unwrap(v, d) ?? d).trim()

  // 顶层 userName / memory.userName 是老写法，仍然认（人格设定优先）
  const legacyUser = config.userName ?? config.memory?.userName
  const legacyAssistant = config.assistantName ?? config.memory?.assistantName

  return {
    userName: str(p.userName) || String(legacyUser ?? DEFAULTS.userName),
    assistantName: str(p.assistantName) || String(legacyAssistant ?? DEFAULTS.assistantName),
    selfDescription: str(p.selfDescription),
    coreTraits: arr(p.coreTraits),
    tone: str(p.tone),
    taboos: arr(p.taboos),
  }
}

/** 读一个模型路由（provider + model），缺任一项返回 null */
function readModelRef(ref) {
  if (!ref) return null
  const provider = String(unwrap(ref.provider, '') ?? '').trim()
  const model = String(unwrap(ref.model, '') ?? '').trim()
  if (!provider || !model) return null
  const maxTokens = Number(unwrap(ref.maxTokens, 0)) || undefined
  return maxTokens ? { provider, model, maxTokens } : { provider, model }
}

/** 读降级链 */
function readFallbackModels(list) {
  const raw = unwrap(list, [])
  if (!Array.isArray(raw)) return []
  const out = []
  for (const m of raw) {
    const r = readModelRef(m)
    if (r) out.push(r)
  }
  return out
}

/** 事实抽取思考强度的合法值（与 Config `factMemory.reasoningEffort` 的 enum 同口径） */
const FACT_REASONING_EFFORTS = new Set(['off', 'low', 'high', 'max'])

/**
 * 读事实抽取思考强度（2026-11-28）。
 *
 * volatile 字段 ⇒ 调用方传**函数**给 makeFactLlmCall，每次抽取现读，改设置立即生效。
 * 非法值回落 `off`：宁可关思考，也不要因为拼错值触发 UNSUPPORTED_REASONING_EFFORT。
 */
function readFactReasoningEffort(ref) {
  const v = String(unwrap(ref, 'off') ?? 'off').trim()
  return FACT_REASONING_EFFORTS.has(v) ? v : 'off'
}

/** 读正整数配置；缺省/非法回落 fallback（避免 0 超时或 0 预算把调用直接弄挂） */
function readPositiveInt(ref, fallback) {
  const n = Number(unwrap(ref, fallback))
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/**
 * 读固化闸门配置（2026-11-28 · P2-F3）。volatile 引用现读；
 * 缺省/非法（负数/NaN）回落配置层默认 SOLIDIFY_CONFIG_DEFAULTS（0.6 / 0 / 3）。
 * 注意 0 是合法值（minRecall=0 = 不要求召回），不能当缺省丢掉。
 */
function readSolidify(ref) {
  const raw = unwrap(ref, {}) ?? {}
  const num = (v, d) => {
    const n = Number(unwrap(v, d))
    return Number.isFinite(n) && n >= 0 ? n : d
  }
  return {
    minImportance: num(raw.minImportance, SOLIDIFY_CONFIG_DEFAULTS.minImportance),
    minRecall: num(raw.minRecall, SOLIDIFY_CONFIG_DEFAULTS.minRecall),
    minAgeDays: num(raw.minAgeDays, SOLIDIFY_CONFIG_DEFAULTS.minAgeDays),
  }
}

/**
 * 取 DSH 的 **profileContext** —— DSH home / profile 目录 / patch 路径的**可靠来源**。
 *
 * ⚠️ 2026-11-18 第三次踩同一个坑：
 *    `process.env.DSH_HOME` 在 **Electron 的 renderer 进程里是空的**
 *    （诊断日志实测：`envDshHome:"(空)"  envProfileDir:"(空)"`）
 *    ⇒ 靠环境变量定位 DSH home 的代码**全部失效**。
 *
 * `profileContext` 由 DSH 启动器 provide（dsh/lib/profile-boot-*.js:291-305），
 * 带 `home`（= $DSH_HOME）/ `dir`（profile 目录）/ `patchPath`（cordis.patch.yml）。
 * ⇒ **不依赖环境变量，也不依赖猜路径。**
 *
 * ⚠️ `ctx.get(name, false)`：第二个参数 false = 没有也不报错
 *    （Cordis 的 ctx 是 Proxy，直接取没 inject 的服务会抛）。
 *
 * @param {object} ctx
 * @returns {{home?: string, dir?: string, patchPath?: string, name?: string}|null}
 */
function profileContextOf(ctx) {
  try {
    const pc = ctx?.get?.('profileContext', false)
    if (!pc) return null
    return {
      home: pc.home ?? null,
      dir: pc.dir ?? null,
      patchPath: pc.patchPath ?? null,
      name: pc.name ?? null,
    }
  } catch {
    return null
  }
}

/** 四个 phase 用的模型路由（follow 时返回 null，表示不干预） */
function readPhaseModel(config) {
  const pm = config.phaseModel ?? {}
  const mode = String(unwrap(pm.mode, 'follow') ?? 'follow')
  if (mode !== 'custom') return null
  const provider = String(unwrap(pm.provider, '') ?? '').trim()
  const model = String(unwrap(pm.model, '') ?? '').trim()
  if (!provider || !model) return null
  return { provider, model }
}

/**
 * 挂载序号 —— 用于热重载时区分"我是当前实例还是被替换的旧实例"。
 *
 * ⚠️ 2026-11-28：disposer 里的**模块级单例复位**（devMode / phase 标题前缀）不能
 * 无条件执行：如果 cordis 先 apply 新 fiber、后 dispose 旧 fiber，旧实例的 cleanup
 * 会把新实例刚设置的状态清掉（devMode 变哑、标题前缀回默认）。
 * ⇒ 只有"最近一次 apply 还是我"时才复位。
 */
let mountSequence = 0

export function apply(ctx, config = {}) {
  const mountId = ++mountSequence
  const cfg = { ...DEFAULTS, ...config }
  const persona = readPersona(config)

  // ── 称呼归一：两种写法都认 ──────────────────────────────────
  // ⚠️ 2026-11-10 实测踩到：profile 里写的是 `memory.userName`，
  //    而插件只读顶层 ⇒ 线上跑的是默认的「用户/助手」，
  //    生成的 AGENTS.md 里也是「用户/助手」——人格名字悄悄丢了。
  cfg.userName = persona.userName
  cfg.assistantName = persona.assistantName
  // phase 标题前缀跟着当前人格走（REGISTRY 的 `{ASSISTANT}·xxx` 展开后与之一致）
  setPhaseTitlePrefix(`${cfg.assistantName}·`)

  if (!unwrap(cfg.enabled, true)) {
    // 插件整体禁用 = 四个 phase 也该停（否则任务还在，空跑协议）。
    // 延迟清理：重载后如果又启用了，新 fiber 的 apply 会 disarm 取消删除。
    try {
      const offPaths = resolvePaths(cfg)
      const offLog = join(offPaths.state, 'doubao-memory.log')
      ctx.inject(['schedule'], (scope) => {
        let sched = null
        try { sched = scope.schedule } catch { /* 服务没就绪 ⇒ cleanup 自己会跳过 */ }
        armPhaseCleanup(sched, offPaths, offLog)
      })
    } catch (err) {
      log(join(resolvePaths(cfg).state, 'doubao-memory.log'), 'error', {
        where: 'cleanup-disabled', message: String(err?.message ?? err),
      })
    }
    return
  }

  // ── 0. 选人格：先决定这次用哪个目录，再解析路径 ────────────────
  // 顺序很重要：dataRoot 是所有子系统的根，必须在挂载前定下来。
  const fallbackPaths = resolvePaths(cfg)
  const selection = resolveActivePersona(cfg, {
    activeId: unwrap(config.persona?.activeId, ''),
    newId: unwrap(config.persona?.newId, ''),
  }, fallbackPaths.dataRoot, fallbackPaths)

  if (selection.action === 'refuse') {
    // 拒绝就是拒绝：不改任何目录，继续用兜底路径（= 现状），并留一条明确日志。
    log(join(fallbackPaths.state, 'doubao-memory.log'), 'persona-select-refused', {
      reason: selection.reason,
      requested: selection.newId ?? null,
      using: fallbackPaths.dataRoot,
    })
  }

  const paths = resolvePaths({ ...cfg, dataRoot: selection.dir })
  const logPath = join(paths.state, 'doubao-memory.log')

  // ── 配置迁移留痕（2026-11-28 · P2.6 升级便利性）──────────────────
  // 老 profile 配置 → 新 schema：schemaVersion 变化时记日志，不静默丢配置。
  // 纯审计：migrateConfig 不改用户显式值，宿主已用 Config schema 填默认；
  // 这里把"看到的版本 / 是否发生迁移"落日志，升级时可追溯。
  try {
    const migration = migrateConfig(config)
    if (migration.migrated) {
      log(logPath, 'config-migration', { notes: migration.notes, to: CONFIG_SCHEMA_VERSION })
    }
  } catch (err) {
    log(logPath, 'error', { where: 'config-migration', message: String(err?.message ?? err) })
  }

  // ── 能力探测注入（2026-11-28 · P2.6 升级便利性）──────────────────
  //
  // cordis 的 `ctx.inject(deps, cb)` 依赖是 **required**：缺任一服务 ⇒ 回调**永不执行**
  // （configForms 教训：宿主没有客户端服务 ⇒ /dev /chat 静默没注册）。
  // 换 DSH 版本/精简 profile 时某服务可能缺席 ⇒ 子系统静默不挂载，排查无从下手。
  // ⇒ 注入前先**探测**：缺服务就记一条 `capability-degraded`（subsystem + missing），
  //   再照常 inject（缺服务时 cordis 自然不跑回调 ⇒ 优雅降级，不抛）。
  // 只加审计日志，不改挂载/判定逻辑；探测本身失败也不影响注入。
  const probeInject = (deps, subsystem, cb) => {
    try {
      const missing = deps.filter((n) => !ctx.get(n, false))
      if (missing.length) {
        log(logPath, 'capability-degraded', {
          subsystem, missing,
          note: 'required service(s) absent at probe ⇒ subsystem deferred or skipped (cordis inject runs cb only when all deps ready)',
        })
      }
    } catch { /* 探测失败不影响注入 */ }
    return ctx.inject(deps, cb)
  }

  // ── 0. 单实例保护（2026-11-28 · P1-3）───────────────────────────
  //
  // 双开 DSH（Desktop + Web / 两份 Desktop）时，两个插件进程会共用同一个
  // stateDir ⇒ phase 重复调度、搭讪重复发、状态文件互写。
  // ⇒ `<stateDir>/plugin.owner.json` 记录 pid+心跳；**第二个活着的进程只读**
  //   （不写状态、不挂调度），只记一条日志。同进程 HMR 重载算"续用"，不会自锁。
  //
  // ⚠️ 锁必须在**任何写入之前**（ensureInstance 也会建目录/播种）。
  //    锁文件自身写不了（只读盘/权限）时**降级继续**：此时状态文件本来也写不了，
  //    宁可功能可用并留日志，也不要让插件整个挂不上。
  let instanceLock
  try {
    instanceLock = acquireInstanceLock(paths, {
      // 只读实例定时重试接管：持有者退出后不再"整个生命周期放弃"（P2-1）。
      retryMs: HEARTBEAT_MS,
      // 重试拿到锁 ⇒ 重新挂载写子系统（只读分支当初提前 return，没挂任何写/调度）。
      onAcquire: () => {
        try {
          log(logPath, 'instance-lock-reacquired', { stateDir: paths.state })
          apply(ctx, config)
        } catch (err) {
          try { log(logPath, 'error', { where: 'instance-lock-reacquire', message: String(err?.message ?? err) }) } catch { /* ignore */ }
        }
      },
      // 心跳发现 nonce 被换 ⇒ 降级自停（锁内部已停心跳/置 lost），这里留证据。
      onLost: (owner) => {
        try { log(logPath, 'instance-lock-lost', { stateDir: paths.state, owner, note: '锁被别的实例接管：本实例停止写/调度' }) } catch { /* ignore */ }
      },
    })
  } catch (err) {
    instanceLock = { acquired: true, reason: 'lock-write-failed', owner: null, release() {}, heartbeat() {}, retry() { return { acquired: true } } }
    try {
      log(logPath, 'error', { where: 'instance-lock', message: String(err?.message ?? err) })
    } catch { /* ignore */ }
  }
  if (!instanceLock.acquired) {
    try {
      log(logPath, 'instance-locked-readonly', {
        reason: instanceLock.reason,
        stateDir: paths.state,
        owner: instanceLock.owner,
        note: '另一个 DSH 实例正在写这个 stateDir：本实例只读，不调度/不写状态（持有者退出后定时重试接管）',
      })
    } catch { /* 日志失败也必须保持只读，不能继续写 */ }
    // 只读实例也要登记清理：dispose 时停掉重试定时器/心跳，并按 nonce 释放。
    try {
      ctx.effect?.(() => () => instanceLock.release(), 'doubao-instance-lock-readonly')
    } catch { /* 测试双打可能没有 effect */ }
    return
  }
  try {
    log(logPath, 'instance-lock', {
      acquired: true,
      reason: instanceLock.reason,
      stateDir: paths.state,
      owner: instanceLock.owner,
    })
  } catch { /* ignore */ }

  // ── 锁所有权 gate（2026-11-28 · P2-2）─────────────────────────────
  // 心跳发现 nonce 被换 ⇒ instanceLock 内部置 acquired=false / lost=true（onLost 留证据）。
  // 但已挂载的 phase 调度 / 搭讪 / 视图刷新不会自己停 ⇒ 这里给写/调度路径一个**轻量闸门**：
  // 动作前现读 `acquired && !lost`，非持有者就跳过本次写/调度（不拆毁子系统、不碰判定逻辑）。
  // 双调度烧 token 最伤 ⇒ phase tick 起跑前必查（见 phases/service.js）。
  const ownsLock = () => instanceLock.acquired === true && instanceLock.lost !== true

  // 进程退出 / 停用 / 重载：按 nonce 释放自己的锁（旧 fiber 不会误删新 fiber 的记录）
  try {
    ctx.effect?.(() => () => instanceLock.release(), 'doubao-instance-lock')
  } catch { /* 测试双打可能没有 effect */ }

  // ── 0.0 挂载级计时器登记（2026-11-28 · P2）────────────────────
  //
  // 原来有两处裸 setTimeout（agent/created 补注册、clientModules 自检）不在
  // disposer 里 ⇒ 重载/卸载后回调仍可能跑，访问已 dispose 的 scope。
  // 统一登记，dispose 时全部清掉。
  const mountTimers = new Set()
  const trackTimer = (timer) => {
    if (!timer) return timer
    mountTimers.add(timer)
    timer.unref?.()
    return timer
  }
  try {
    ctx.effect?.(() => () => {
      for (const t of mountTimers) {
        try { clearTimeout(t) } catch { /* ignore */ }
        try { clearInterval(t) } catch { /* ignore */ }
      }
      mountTimers.clear()
      // 单例复位：模块级状态不能跨挂载泄漏（devMode / phase 标题前缀 / 搭讪运行时 / 住相输入缓存）；
      // 但只在新实例还没接手时复位，避免旧 dispose 清掉新 apply 的状态。
      if (mountId === mountSequence) {
        resetDevMode()
        resetPhaseTitlePrefix()
        // P2.6：搭讪 inFlight/seenHumanMessageIds/deliveryChain/tokenCache + 素材/主题缓存，
        // 住相 inputs mtime 缓存——都是跨挂载模块单例，随 dispose 复位（照 devmode 守卫模式）。
        resetProactiveRuntime()
        clearInputsCache()
      }
    }, 'doubao-mount-cleanup')
  } catch { /* 测试双打可能没有 effect */ }

  // ── 视图指针索引的落点（2026-11-28 · P1-1 真回归修复）──────────────
  //
  // ⚠️ 必须是 `os.homedir()`，**不是** profileContext.home（= $DSH_HOME）：
  //    客户端 `ctx.remote.$host.home` 来自 dsh-api-remotes 的
  //    `registerRemoteEvents(..., { home: homedir() })`（安装版源码核对），
  //    即 Host 进程的 os.homedir()（本机 C:\Users\ddt），而 $DSH_HOME 是
  //    C:\Users\ddt\.dsh —— 差一层。写到 $DSH_HOME 客户端永远读不到（ENOENT）。
  //    $host 只暴露 home / isLoopback，没有任何 $DSH_HOME 字段。
  //
  // 只在**真实宿主**（有 profileContext）下写索引；测试双打没有 profileContext
  // ⇒ discoveryHome='' ⇒ writeDiscovery 跳过，绝不污染真实用户 home。
  const viewProfileCtx = profileContextOf(ctx)
  const discoveryHome = viewProfileCtx ? homedir() : ''
  // 客户端按"自己宿主的配置"从 map 里选 entry（configForms 快照天然 host 专属）。
  // 这些匹配键与客户端表单值同源（原始 cfg.dataRoot/stateDir + 人格选择）。
  const viewMeta = {
    configDataRoot: String(cfg.dataRoot ?? ''),
    configStateDir: String(cfg.stateDir ?? ''),
    assistantName: persona.assistantName,
    activeId: unwrap(config.persona?.activeId, ''),
    profile: viewProfileCtx?.name ?? '',
  }


  /**
   * devMode 的**唯一**入口（mount / 设置页钩子 / 斜杠命令都走它）。
   *
   * 三件事一起做：
   *   1. setDevMode(on, source) —— 更新运行时态，并由 devmode.js 记录 lastToggle；
   *   2. **只在真变化时**写一行审计到 `<state>/devmode-audit.log`
   *      （`ISO | from->to | source`），避免 mount 每次刷日志；
   *      审计文件同样按 512KB 轮转（`appendRotated`），不会无限增长；
   *   3. 审计失败不抛（只读文件系统 / 磁盘满等），功能照常。
   *
   * @param {boolean} on
   * @param {'mount'|'ui'|'command'} source
   * @returns {boolean} 是否真的发生了变化
   */
  const applyDevMode = (on, source) => {
    const before = isDevMode()
    setDevMode(on, source)
    if (isDevMode() === before) return false
    const rec = lastToggle()
    appendRotated(
      join(paths.state, 'devmode-audit.log'),
      `${rec?.at ?? new Date().toISOString()} | ${before}->${isDevMode()} | ${source}\n`,
    )
    return true
  }

  // 插件重新挂载 ⇒ 取消上一次 dispose 装下的卸载清理（重载不是卸载）
  disarmPhaseCleanup(logPath)

  if (selection.action !== 'refuse') {
    log(logPath, 'persona-selected', {
      action: selection.action,
      dir: paths.dataRoot,
      reason: selection.reason,
    })
  }

  // ── 0.1 自举：实例不存在就把它长出来 ───────────────────────────
  // ⚠️ 记住 existed：这是"初次装插件 vs 已有实例"的分界线。
  let instExisted = true
  try {
    const inst = ensureInstance(paths, cfg)
    instExisted = inst.existed
    if (inst.created.length) {
      log(logPath, 'instance-seeded', { root: inst.root, created: inst.created.slice(0, 40) })
    } else {
      log(logPath, 'instance-ok', { root: inst.root })
    }
  } catch (err) {
    log(logPath, 'error', { where: 'ensure-instance', message: String(err?.message ?? err) })
  }

  // ── 0.2 判定这个目录的来历，决定能不能写 ────────────────────────
  const personaKind = classifyPersonaDir(paths, paths.dataRoot, persona).kind
  const isForeign = personaKind === 'foreign'
  log(logPath, 'persona-classified', {
    kind: personaKind,
    dir: paths.dataRoot,
    existed: instExisted,
    protected: isForeign,
  })

  // 列出可用人格，方便用户在选择器里看到（也写进日志备查）
  try {
    const all = listPersonas(paths, cfg)
    if (all.length) {
      log(logPath, 'persona-list', {
        count: all.length,
        personas: all.map((p) => ({ id: p.id, kind: p.kind })),
        active: paths.dataRoot,
      })
    }

    // ── 设置页视图：写 <stateDir>/views/personas.json（2026-11-28 · P1-1）──
    //
    // ⚠️ 旧实现写 `<memory.targetCwd>/.doubao-personas.json`（= 活的工作区根），
    //    被 git 跟踪、测试污染进了 HEAD、双开时互相覆盖。现在视图只落实例
    //    stateDir；客户端经 `os.homedir()/.doubao-memory/views.json` 指针索引读绝对路径
    //    （见 lib/views.js）。工作区**一个字节都不写**。
    try {
      const file = writeView(paths, PERSONA_VIEW, {
        generatedAt: new Date().toISOString(),
        active: paths.dataRoot,
        personas: all.map((p) => ({
          id: p.id,
          kind: p.kind,
          assistantName: p.assistantName,
          active: p.dir === paths.dataRoot,
        })),
      }, discoveryHome, viewMeta)
      log(logPath, 'persona-view-written', { file, count: all.length })
    } catch (err) {
      log(logPath, 'error', { where: 'persona-view', message: String(err?.message ?? err) })
    }
  } catch (err) {
    log(logPath, 'error', { where: 'persona-list', message: String(err?.message ?? err) })
  }

  // 新建的人格：登记来历，之后它的生成物就可以安全重写
  if (personaKind === 'new' || (selection.action === 'create' && !instExisted)) {
    writeOrigin(paths.dataRoot, { newId: selection.newId ?? null })
  }

  // ── 0.5 人格设定 → 生成核心人格文件 + 初始末那识 ──────────────
  // 只在真填了东西时生成；覆盖用户手写文件前会先备份（见 persona-generate.js）。
  const runGenerate = (why) => {
    try {
      const force = unwrap(config.persona?.regenerate, false) === true
      const live = readPersona(config)
      // kind 每次重算：设置页保存后目录状态可能已变（比如刚新建出来）
      const kind = classifyPersonaDir(paths, paths.dataRoot, live).kind
      const res = generatePersonaFiles(paths, live, { force, kind })
      if (res.skipped) {
        log(logPath, 'persona-generate-skipped', { why, kind, reason: res.skipped })
      } else if (res.generated.length || res.backups.length || (res.skippedFiles ?? []).length) {
        log(logPath, 'persona-generated', {
          why,
          kind,
          files: res.generated,
          backups: res.backups,
          // 手写文件默认不动——列出来是为了让用户知道"为什么改了设定没生效"
          protectedFiles: res.skippedFiles ?? [],
        })
      }
    } catch (err) {
      log(logPath, 'error', { where: 'persona-generate', message: String(err?.message ?? err) })
    }
  }
  runGenerate('mount')

  // ── 固化闸门配置标志文件（2026-11-28 · P2-F3）──────────────────────
  //
  // memory-export.mjs 跑在 phase 子进程里，拿不到宿主 Config ⇒ 复用标志文件模式：
  // 宿主把 `factMemory.solidify` 三参写 `<stateDir>/fact-memory.config.json`
  //（与 fact-memory.enabled 同目录），导出脚本无 CLI 旗标时读它。
  // 挂载时写一次；设置页改 volatile 字段 ⇒ settings/document-updated 钩子现读重写。
  const factConfigFile = join(paths.state, 'fact-memory.config.json')
  const writeFactConfig = (why) => {
    if (unwrap(cfg.factMemory?.enabled, true) === false) return
    try {
      const solidify = readSolidify(config.factMemory?.solidify)
      writeFileSync(factConfigFile, `${JSON.stringify({ solidify, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8')
      log(logPath, 'fact-config-written', { why, file: factConfigFile, solidify })
    } catch (err) {
      log(logPath, 'error', { where: 'fact-config', message: String(err?.message ?? err) })
    }
  }

  // ── 人格设定在设置页改过 ⇒ 重新生成 ──────────────────────────
  // feishu 插件用的是同一个事件（settings/document-updated，参数是条目 id）。
  try {
    ctx.on('settings/document-updated', (ns) => {
      if (String(ns) !== 'doubao-memory') return
      runGenerate('settings-updated')
      // UI 开关 devMode ⇒ 同步运行时态（guard/协调者段都读 isDevMode()，立即生效）
      applyDevMode(unwrap(config.devMode?.enabled, false) === true, 'ui')
      // 固化闸门 volatile ⇒ 设置页改完立即重写标志文件（下一次导出就生效）
      writeFactConfig('settings-updated')
    })
  } catch (err) {
    log(logPath, 'error', { where: 'settings-hook', message: String(err?.message ?? err) })
  }

  // ── 1. 人格入口（工作区根 AGENTS.md）——默认关闭 ────────────────
  // 人格走 system section 注入、开发 SOP 走各项目目录 AGENTS.md，插件默认**不**生成
  // DSH 会自动加载的根 AGENTS.md（避免插件/宿主边界模糊）。仅显式 enabled:true 才写。
  // ⚠️ 若启用，只在明确知道工作区时才写（默认落 process.cwd() 会丢错地方）。
  try {
    const entry = cfg.personaEntry ?? {}
    if (unwrap(entry.enabled, false) === true) {
      const target = unwrap(entry.path, null)
        ?? (cfg.memory?.targetCwd ? join(String(unwrap(cfg.memory.targetCwd, '')), 'AGENTS.md') : null)
      if (!target) {
        log(logPath, 'persona-entry-skipped', { reason: 'no workspace configured (set memory.targetCwd or personaEntry.path)' })
      } else {
        const res = writePersonaEntry(paths, {
          path: target,
          overwrite: unwrap(entry.overwrite, false) === true,
          userName: persona.userName,
          assistantName: persona.assistantName,
        })
        log(logPath, res.written ? 'persona-entry-written' : 'persona-entry-skipped', {
          target: res.target, reason: res.reason,
        })
      }
    }
  } catch (err) {
    log(logPath, 'error', { where: 'persona-entry', message: String(err?.message ?? err) })
  }

  // ── 2. 三个子系统各自 inject：缺哪个服务就少挂哪个，互不拖累 ────
  // ⚠️ cordis 的服务是"注入式"的：不声明 inject 就访问 ctx.xxx，
  //    代理的 get trap 会抛 `cannot get property "xxx" without inject`
  //    （cordis/lib/index.js:1257）—— 这不是 undefined，`?.` 拦不住。

  const phaseModel = readPhaseModel(config)
  if (phaseModel) {
    log(logPath, 'phase-model-custom', phaseModel)
    mountPhaseModelOverride(ctx, logPath, phaseModel, cfg.assistantName)
  }

  // ── 0.9 把「选中的那个人格」注入 system prompt ─────────────────
  // 只改 dataRoot 是不够的：模型看到的身份还来自工作区根的 AGENTS.md。
  // 这一段让"选谁就是谁"在下一次请求就成立，不用重启、不用改 AGENTS.md。
  probeInject(['systemPrompt'], 'persona-prompt', (scope) => {
    try {
      mountPersonaPrompt(scope, paths, persona, logPath, log, {
        // F5：末那识周期总结节选开关。volatile 现读 ⇒ 设置页改了下一次请求即生效。
        getIncludeSnapshot: () => unwrap(config.persona?.includeSnapshot, true) !== false,
      })
    } catch (err) {
      log(logPath, 'error', { where: 'persona-prompt', message: String(err?.message ?? err) })
    }
  })

  /**
   * 主动搭讪 mount 的对外句柄（2026-11-29 · C2 ingest 接线）。
   * ingest 按协议更新 proactive 状态时必须走**单写者 store**（domain 优先/文件镜像），
   * 不能外部裸写 JSON（会回滚插件内存快照）。mount 返回 store 后这里转交给 ingest runner。
   */
  let proactiveApi = null

  if (unwrap(cfg.proactive?.enabled, true) !== false) {
    // DSH home / profile patch 的**可靠来源**（2026-11-18 第三次踩）：
    // `process.env.DSH_HOME` 在 Electron 的 renderer 进程里**是空的**，
    // 插件进程拿不到 ⇒ 靠环境变量定位 DSH home 的代码全部失效。
    // ⇒ 从 `ctx.get('profileContext')` 拿（带 home / dir / patchPath）。
    const profileCtx = profileContextOf(ctx)

    // ── 诊断：凭证指纹（2026-11-18）──────────────────────────
    //
    // 症状：插件进程里发消息报 "Invalid access token"，
    // 但**同样的代码在探针进程里成功** ⇒ 差异在凭证值。
    // ⇒ 打指纹（SHA256 前 8 位），跟探针进程的值对一下就知道是不是同一个 secret。
    //
    // ⚠️ 不打明文，只打指纹。
    try {
      const fp = (s) => (s ? createHash('sha256').update(String(s)).digest('hex').slice(0, 8) : '(空)')
      const envSecret = process.env.FEISHU_APP_SECRET ?? ''
      const fileSecret = readAppSecret(profileCtx?.home ?? '') ?? ''
      log(logPath, 'credential-fingerprint', {
        envSecretFp: fp(envSecret),
        envSecretLen: String(envSecret).length,
        fileSecretFp: fp(fileSecret),
        fileSecretLen: String(fileSecret).length,
        appId: unwrap(cfg.proactive?.feishu?.appId, '') || resolveFeishuCredentials(config, profileCtx),
      })
    } catch (err) {
      log(logPath, 'error', { where: 'cred-fingerprint', message: String(err?.message ?? err) })
    }

    probeInject(['agents', 'llm'], 'proactive', (scope) => {
      try {
        proactiveApi = mountProactive(scope, {
          ...cfg.proactive,
          // 锁所有权 gate：lost/非持有 ⇒ 不投递、不写状态（不侵入搭讪判定逻辑）
          canWrite: ownsLock,
          // P3-4（2026-12-01 审计）：把能力探测注入器交给 proactive ——
          // `proactive_stash` 工具在 tools 服务晚到/缺席时不再"一次 get 失败永不重试"，
          // 改用延迟注入补挂；工具始终不可用则囤料链整体降级为只记日志（见 maybeGather）。
          probeInject,
          // JitRL 开关**现读**（.volatile() ⇒ 设置页点一下就行，不用重启）
          jitrl: {
            ...(unwrap(config.proactive?.jitrl, {}) ?? {}),
            enabled: unwrap(config.jitrlEnabled, true) === true,
          },
          getJitrlEnabled: () => unwrap(config.jitrlEnabled, true) === true,
          // 模型路由**现读**：设置页改了要立刻生效，不再用挂载时的快照
          getModel: () => readModelRef(config.proactive?.model),
          getFallbackModels: () => readFallbackModels(config.proactive?.fallbackModels),
          // 暂停开关**现读**（.volatile() ⇒ 设置页改完不用重启插件）
          getPaused: () => unwrap(config.proactive?.paused, false) === true,
          // 飞书直发（2026-11-18）：appId 没配就**从飞书插件那继承**——
          // 同一个飞书应用、同一个机器人，没必要让用户填两遍。
          feishu: {
            ...(unwrap(config.proactive?.feishu, {}) ?? {}),
            // profileContext 提供的路径（最可靠）
            ...(profileCtx ? {
              dshHome: profileCtx.home,
              profilePatch: profileCtx.patchPath,
              profileDir: profileCtx.dir,
            } : {}),
            // appId 没配就**从飞书插件那继承**——同一个飞书应用、同一个机器人，
            // 没必要让用户填两遍。
            appId: unwrap(config.proactive?.feishu?.appId, '') || resolveFeishuCredentials(config, profileCtx),
          },        }, paths)
      } catch (err) {
        log(logPath, 'error', { where: 'proactive', message: String(err?.message ?? err) })
      }
    })
  }

  if (unwrap(cfg.snapshot?.enabled, true) !== false) {
    probeInject(['agents', 'llm', 'systemPrompt'], 'snapshot', (scope) => {
      try {
        mountSnapshot(scope, {
          ...cfg.snapshot,
          // PR1-b 称谓双端解耦：住相 prompt 与校验器都要知道真名
          //（旧 wiring 漏传 ⇒ prompt 写死「用户」、校验器把真名当变体报）
          userName: persona.userName,
          assistantName: persona.assistantName,
          getModel: () => readModelRef(config.snapshot?.model),
          getFallbackModels: () => readFallbackModels(config.snapshot?.fallbackModels),
        }, paths)
      } catch (err) {
        log(logPath, 'error', { where: 'snapshot', message: String(err?.message ?? err) })
      }
    })
  }

  // ── SQLite 事实记忆（v1.2.0 · 模块化分层）─────────────────────
  //
  // 挂载即自动建库 + 迁移（openMemoryStore → schema.migrate）。**非致命**：失败只记日志，
  // 不影响 wiki/住相/搭讪。句柄存进模块级 holder。
  //
  // 召回是**独立通道**（recall_memory/memory_get 工具，按需服务主对话），**不进住相**
  //（住相=人格映射，非记忆检索，2026-11-22 澄清）。
  //
  // 标志文件 `state/fact-memory.enabled`：upsert/export/decay 脚本与 wiki/lint 协议据此判断要不要碰库。
  //（事实写入已改事件驱动，见 lib/memory/idle-extract.js；ingest 只产 RAW 日报。
  //  每日 ingest 成功后另有宿主侧 RAW 安全网兜底，见 lib/memory/safety-net.js。）
  /**
   * 每日 RAW 事实安全网句柄（2026-11-28 接线）—— phase 服务在 ingest 成功退出后调用。
   * factMemory 关/建库失败/未挂载 ⇒ null（钩子静默跳过）。
   */
  let ingestSafetyNet = null
  const factFlag = join(paths.state, 'fact-memory.enabled')
  if (unwrap(cfg.factMemory?.enabled, true) !== false) {
    try {
      const store = openMemoryStore(paths.memoryDb)
      setFactMemoryStore(store)
      try { writeFileSync(factFlag, new Date().toISOString(), 'utf8') } catch { /* ignore */ }
      // 固化闸门参数传给导出脚本（P2-F3）：wiki phase 子进程据此选候选，不再恒用严格默认
      writeFactConfig('mount')
      log(logPath, 'fact-memory-opened', { db: paths.memoryDb, count: store.count(), schema: 2 })
      // 按需召回工具 + 引导段（独立于住相）。inject 失败不影响存储本身。
      // 第三参 dbPath：读走**现开只读连接**（读新鲜，修 Bug2），主 store 只用于强化/回退。
      try {
        probeInject(['tools', 'systemPrompt'], 'fact-memory-tools', (scope) => {
          mountFactMemoryTools(scope, getFactMemoryStore, paths.memoryDb, logPath, {
            // 检索策略可配（P2.5）：现读 factMemory.retriever（volatile），按名选实现。
            // semantic 未实装 ⇒ resolveRetriever 优雅降级 lexical + 记日志，不抛。
            // 编排器（recall.js）只依赖 Retriever 接口，换策略不动核心。
            getRetriever: createRetrieverSelector(
              () => unwrap(config.factMemory?.retriever, 'lexical'),
              (event, data) => log(logPath, event, data),
            ),
          })
        })
      } catch (err) {
        log(logPath, 'error', { where: 'fact-memory-tools', message: String(err?.message ?? err) })
      }
      // ── S2 事件驱动事实抽取（写入解耦，2026-11-28）──────────────
      // agent idle + 本轮有新用户消息 ⇒ 聚焦短 prompt 抽事实 → 幂等 upsert 入库。
      // 每轮一次 + 哈希去重；开关/模型**现读**（volatile ⇒ 设置页改了立即生效）。
      // 失败只记日志，不影响 wiki/住相/搭讪。ingest 从此只产 RAW 日报。
      try {
        probeInject(['agents', 'llm'], 'fact-extract', (scope) => {
          mountFactExtract(scope, {
            getStore: getFactMemoryStore,
            logPath,
            isEnabled: () => unwrap(config.factMemory?.extractOnIdle, true) === true,
            getModel: () => readModelRef(config.factMemory?.model) ?? readModelRef(config.snapshot?.model),
            // 降级链与安全网**同口径**（现读 `snapshot.fallbackModels`，2026-11-28 收尾）：
            // 主模型空响应（推理模型烧光预算）或不可用（429/配额/下架）时依次换下一个模型，
            // 避免主写入路径一轮失败就丢掉本轮事实。取链逻辑见 lib/memory/llm-call.js。
            getFallbackModels: () => readFallbackModels(config.snapshot?.fallbackModels),
            // 思考强度默认 off（关思考，2026-11-28 修）：不传 ⇒ DSH 物化默认 high
            // ⇒ 大 RAW 上 reasoning 吃光 4000 预算、正文空 ⇒ reasoning-only。
            // 传函数 ⇒ 现读 volatile 配置，设置页改完立即对下一次抽取生效。
            reasoningEffort: () => readFactReasoningEffort(config.factMemory?.reasoningEffort),
            timeoutMs: readPositiveInt(config.factMemory?.timeoutMs, 30000),
            maxTokens: readPositiveInt(config.factMemory?.maxTokens, 4000),
          })
        })
      } catch (err) {
        log(logPath, 'error', { where: 'fact-extract-mount', message: String(err?.message ?? err) })
      }
      // ── 每日 RAW 事实安全网（2026-11-28 接线）──────────────────
      //
      // 宿主侧**确定性**触发（不靠 LLM 记得做末尾段）：
      //   ① phase 服务 done()：`ingest` 成功退出 ⇒ 读 RAW → 聚焦抽取 → 幂等 upsert；
      //   ② 插件 mount 时 catch-up 一次：补 DSH 关机期间漏掉的 RAW。
      // ⇒ 即使事件驱动 idle 抽取漏了/被关，事实也最多滞后一天，不会整天不进库。
      //
      // llmCall 用宿主 `ctx.llm`（注入 ['agents','llm']），模型链用
      // `factMemory.model` → 回退 `snapshot.model`（与 idle-extract 同口径，**现读**）。
      // best-effort：非阻塞、失败只记日志，不影响 wiki/住相/搭讪。
      // 开关 `factMemory.dailySafetyNet` **现读**（volatile ⇒ 设置页点了就生效）。
      try {
        probeInject(['agents', 'llm'], 'fact-safety-net', (scope) => {
          try {
            ingestSafetyNet = mountDailySafetyNet(scope, {
              paths,
              statePath: paths.state,
              isEnabled: () => unwrap(config.factMemory?.dailySafetyNet, true) === true,
              getModel: () => readModelRef(config.factMemory?.model) ?? readModelRef(config.snapshot?.model),
              // 降级链：事件驱动抽取/安全网本身没有单独配置 ⇒ 与住相同口径现读
              // `snapshot.fallbackModels`。空响应（推理模型吃光预算）或模型不可用
              // （429/配额）时依次换下一个模型，避免整天事实进不了库。
              getFallbackModels: () => readFallbackModels(config.snapshot?.fallbackModels),
              // 思考强度/超时/预算与事件驱动抽取**同口径**（2026-11-28）：
              // 默认 off 关思考；effort 传函数现读 volatile 配置。
              reasoningEffort: () => readFactReasoningEffort(config.factMemory?.reasoningEffort),
              timeoutMs: readPositiveInt(config.factMemory?.timeoutMs, 30000),
              maxTokens: readPositiveInt(config.factMemory?.maxTokens, 4000),
              log: (event, data) => log(logPath, event, data),
            })
            log(logPath, 'fact-safety-net-mounted', {
              state: join(paths.state, 'fact-safety-net.json'),
              raw: paths.rawConversations,
              catchUp: 'mount',
            })
          } catch (err) {
            log(logPath, 'error', { where: 'fact-safety-net-mount', message: String(err?.message ?? err) })
          }
        })
        ctx.effect(() => () => {
          try { ingestSafetyNet?.dispose?.() } catch { /* ignore */ }
          ingestSafetyNet = null
        }, 'doubao-fact-safety-net')
      } catch (err) {
        log(logPath, 'error', { where: 'fact-safety-net-inject', message: String(err?.message ?? err) })
      }
      // 设置页浏览视图（2026-11-28 · P1-1）：写 `<stateDir>/views/facts.json`，
      // **不再写工作区根**。客户端经 os.homedir() 的指针索引读绝对路径（lib/views.js）。
      // ingest 在子进程写库，Host 每 10 分钟刷新一次视图，设置页不至于太陈旧。
      const writeFactView = () => {
        // 锁所有权 gate：lost/非持有 ⇒ 跳过本次视图刷新（不跟持有者互写）
        if (!ownsLock()) {
          log(logPath, 'fact-view-skipped', { reason: 'instance-lock-not-owner' })
          return
        }
        try {
          // 闸门参数现读（volatile）：视图里带固化候选数，闸门状态可见（P2-F3）
          writeView(paths, FACT_VIEW, buildFactView(store, { solidify: readSolidify(config.factMemory?.solidify) }), discoveryHome, viewMeta)
        } catch (err) {
          log(logPath, 'error', { where: 'fact-view', message: String(err?.message ?? err) })
        }
      }
      writeFactView()
      const viewTimer = trackTimer(setInterval(writeFactView, 600000))
      // ⚠️ Cordis `effect(fn)` 语义：**立即执行 fn**，把 fn 的返回值当 disposer
      //    （不是"把 fn 存起来等 dispose 再执行"）。所以清理必须写成
      //    `() => () => { … }`（setup 立即跑、返回清理函数），不能把清理写在 setup 体内。
      //    2026-11-28 审计+实测：旧写法 `ctx.effect(() => { clearInterval…; store.close() })`
      //    在挂载瞬间就执行 ⇒ 视图定时器被清、主 store 被关、holder 置 null ⇒
      //    idle 抽取恒 `no-store`（事件驱动主写入路径实际不工作）、每 10 分钟视图刷新从不发生。
      ctx.effect(() => () => {
        clearInterval(viewTimer)
        mountTimers.delete(viewTimer)
        // P2.6 热重载顺序守卫：cordis 可能先 apply 新 fiber、后 dispose 旧 fiber。
        // 旧 dispose 不得把新实例刚设的 holder 置 null —— 只有 holder 仍指向**本挂载的
        // store** 时才复位（身份守卫，比 mountSequence 更精确）。自己的连接总要关。
        if (getFactMemoryStore() === store) setFactMemoryStore(null)
        try { store.close() } catch { /* ignore */ }
      }, 'doubao-fact-memory')
    } catch (err) {
      log(logPath, 'error', { where: 'fact-memory', message: String(err?.message ?? err) })
    }
  } else {
    setFactMemoryStore(null)
    try { if (existsSync(factFlag)) rmSync(factFlag) } catch { /* ignore */ }
    // 闸门标志文件随 enabled 标志一起清（关掉 ⇒ 导出脚本 gated，不会读到陈旧参数）
    try { if (existsSync(factConfigFile)) rmSync(factConfigFile) } catch { /* ignore */ }
  }

  // ── dev 协调模式（独立挂载，不依赖 factMemory）──────────────────────
  // 审计修复（2026-11-24）：原先误嵌在 factMemory 分支+建库 try 内，factMemory 关闭/建库失败
  // 会令整套强制机制静默失效。devMode 是与 factMemory 平级的独立能力，必须独立挂载。
  // guard：主 agent 只写文档(.md)，代码 edit/write 挡 → 派子代理；pwsh 保留；子代理不受影响。
  applyDevMode(unwrap(cfg.devMode?.enabled, false) === true, 'mount')
  try {
    probeInject(['tools'], 'devmode-guard', (scope) => {
      scope.tools.guard((exec) => {
        const isRoot = exec.agent ? isRootAgent(exec.agent, scope) : false
        const reason = writeDenial({
          devMode: isDevMode(),
          isRoot,
          toolName: exec.name,
          filePath: exec.arguments?.file_path,
        })
        return reason ?? undefined
      })
    })
  } catch (err) {
    log(logPath, 'error', { where: 'devmode-guard', message: String(err?.message ?? err) })
  }
  // 协调者 SOP 段：devMode ON + 顶层非 phase 才注入，按风险分级派发独立子代理
  // （常规改动 1 个开发子代理 + 主 agent 复跑验收，高危改动增派独立只读 Diff 审计）。
  try {
    probeInject(['systemPrompt'], 'devmode-section', (scope) => {
      scope.systemPrompt.section({
        name: 'doubao-devmode-coordinator',
        order: 7,
        interpolate: false,
        text: (context) => {
          if (!isDevMode()) return ''
          const agent = context?.agent
          if (agent && (!isRootAgent(agent, scope) || isPhaseAgent(agent, scope))) return ''
          return renderCoordinatorSection()
        },
      })
    })
  } catch (err) {
    log(logPath, 'error', { where: 'devmode-section', message: String(err?.message ?? err) })
  }
  // devMode 斜杠命令兜底入口：/dev 开、/chat 关。命令名须 ASCII（DSH 校验），中文见描述。
  // handler 是 host 代码：setDevMode 立即生效 + settings.mutate 持久化（不走模型 edit，不被 guard 挡）。
  //
  // ⚠️ 2026-11-25 审计修复：这里原来 inject 的是 ['commands', 'configForms']。
  //    `configForms` 是**纯客户端服务**（浏览器侧），宿主只有 commands / settings /
  //    settingsController / configEditor / config —— 宿主没有 configForms。
  //    cordis 的 inject 依赖是 **required**：缺任一服务时回调**永不执行**
  //    （cordis/lib/index.js:1672 `inject()` 只是把依赖记进 fiber 的 inject map，
  //      fiber 要等所有依赖就绪才跑回调）⇒ /dev /chat 实际**根本没注册**，
  //    命令里的持久化代码也永不跑（旧测试用假 ctx 自带 configForms，所以假绿）。
  //    ⇒ 现在注入宿主真实服务，且**不再依赖客户端形状**（原 `form.getSnapshot().revision` 是客户端 API）。
  try {
    probeInject(['commands', 'settings'], 'devmode-commands', (scope) => {
      const NS = 'doubao-memory'

      /**
       * 把 devMode.enabled 持久化到 profile patch —— 用宿主 `settings` 服务（SettingsForms）。
       *
       * 宿主 API 形状（D:\...\@deepseek-ai\dsh-settings\lib\index.js）：
       *   `describe(options?)`            :413  返回 [{ ns, revision, value, schema, ... }]
       *   `mutate(ns, ops, expectedRevision)` :488  按路径 op 写 volatile 字段
       * `expectedRevision` 取自 describe 里本条目（ns）的 revision；
       * 找不到本条目/describe 抛错时传 `undefined` —— 宿主允许（:511 只有
       * `expected !== void 0` 才做冲突检查 ⇒ undefined = 跳过冲突检查），是合法降级。
       *
       * 尽力而为：失败只记日志，不抛、不影响已生效的运行时态。
       *
       * @param {boolean} on
       */
      const persistDevMode = async (on) => {
        if (!scope.settings) return          // 依赖已 inject，正常不会走到；防御一下非 cordis 测试桩
        let revision
        try {
          const forms = typeof scope.settings.describe === 'function' ? scope.settings.describe() : []
          const row = Array.isArray(forms) ? forms.find((r) => r?.ns === NS) : undefined
          if (row && typeof row.revision === 'number') revision = row.revision
        } catch { /* 读不到 revision ⇒ undefined（宿主跳过冲突检查） */ }
        try {
          await scope.settings.mutate(
            NS,
            [{ op: 'set', path: ['devMode', 'enabled'], value: on }],
            revision,
          )
          log(logPath, 'devmode-persisted', { via: 'command', value: on, revision: revision ?? null })
        } catch (err) {
          log(logPath, 'error', { where: 'devmode-toggle-persist', message: String(err?.message ?? err) })
        }
      }

      const toggle = async (on) => {
        // 1) 运行时态**先**生效（guard / 协调者段读 isDevMode()，命令必须立刻起作用）
        applyDevMode(on, 'command')
        // 2) 再尽力持久化（失败不回滚、不抛；上面已经生效）
        await persistDevMode(on)
        return {
          kind: 'success',
          text: on
            ? 'dev 协调模式已开：主 agent 只协调，按风险分级派发——常规改动派 1 个开发子代理实现+自测、主 agent 复跑验收，高危改动增派独立只读 Diff 审计；写文档(.md)与 pwsh 保留。'
            : '已切回聊天模式：dev 协调关闭，主 agent 可亲自写代码。',
        }
      }
      scope.commands.register({
        name: 'dev',
        description: 'dev 协调模式：主 agent 只协调，按风险分级派发独立子代理（常规开发+主 agent 复跑，高危增派独立 Diff 审计）（原 /开发模式）',
        handler: () => toggle(true),
      })
      scope.commands.register({
        name: 'chat',
        description: '聊天模式：关闭 dev 协调，主agent可亲自写代码（原 /聊天模式）',
        handler: () => toggle(false),
      })
    })
  } catch (err) {
    log(logPath, 'error', { where: 'devmode-commands', message: String(err?.message ?? err) })
  }

  // ── Phase 服务（2026-11-18）──────────────────────────────────
  //
  // 用户两次质疑：
  // > "自动化任务 需要审批就很怪，需要开启会话运行也很怪，有没有别的静默运行办法"
  // > "在 headless 基础上再想方案。静默运行的同时还需要可审计。用后端服务怎么样"
  //
  // ⇒ 插件自己带调度器，跑在 `ctx.jobs`（DSH 原生后台任务）里：
  //    不开会话、不弹审批、有 Jobs 面板可看、有 phase-runs.json 可查。
  // ⇒ 详见 lib/phases/service.js
  // ── C2 lint 宿主内管线（2026-11-29 试点）──────────────────────────
  //
  // 把 lint 从"headless 子进程带工具照 prompt 跑"改成"宿主内代码确定性编排 + 裸 ctx.llm
  // 只做语义对齐"（lib/lint/pipeline.js）。老化/TTL/遗忘/decay/白名单/索引/报告全是代码，
  // LLM 只产结构化冲突判断（schema 约束，代码落报告）。宿主内写 VAULT 不经 grantWrite 传播
  // （绕开 DSH 0.2.2-rc.1 沙箱缺陷），不弹 session。
  //
  // 触发：phase 服务在 lint 到期（cron 周日 22:30）且 lint 宿主内开关开时调 runner.run，
  // 不 spawn。开关/模型**现读**（volatile）；开关 = `phases.lintInHost`（缺省跟随
  // `phases.inHost`，W11 灰度）。缺 llm 时确定性部分照跑（语义步跳过）。
  // best-effort：挂载/运行失败只记日志，不影响 wiki/住相/搭讪；headless 回退保留。
  let lintInHost = null
  try {
    probeInject(['agents', 'llm'], 'lint-inhost', (scope) => {
      try {
        lintInHost = mountLintInHost(scope, {
          paths,
          statePath: paths.state,
          isEnabled: () => resolveInHost(config.phases, 'lint'),
          canWrite: ownsLock,
          // 语义对齐模型链与事实抽取/安全网同口径（现读 factMemory.model → snapshot.model）
          getModel: () => readModelRef(config.factMemory?.model) ?? readModelRef(config.snapshot?.model),
          getFallbackModels: () => readFallbackModels(config.snapshot?.fallbackModels),
          reasoningEffort: () => readFactReasoningEffort(config.factMemory?.reasoningEffort),
          timeoutMs: readPositiveInt(config.factMemory?.timeoutMs, 30000),
          maxTokens: readPositiveInt(config.factMemory?.maxTokens, 4000),
          log: (event, data) => log(logPath, event, data),
        })
        log(logPath, 'lint-inhost-mounted', {
          state: join(paths.state, 'lint-inhost.json'),
          vault: paths.vault,
          enabled: resolveInHost(config.phases, 'lint'),
        })
      } catch (err) {
        log(logPath, 'error', { where: 'lint-inhost-mount', message: String(err?.message ?? err) })
      }
    })
    ctx.effect(() => () => {
      try { lintInHost?.dispose?.() } catch { /* ignore */ }
      lintInHost = null
    }, 'doubao-lint-inhost')
  } catch (err) {
    log(logPath, 'error', { where: 'lint-inhost-inject', message: String(err?.message ?? err) })
  }

  // ── C2 wiki 宿主内管线（2026-11-29 第二步）─────────────────────────
  //
  // 与 lint 同一范式（lib/wiki/pipeline.js）：读 SQLite 固化候选 + 近 7 天 RAW + 现有
  // VAULT 页是**代码**；抽象/冲突三分类（ADD/MERGE/UPDATE/SKIP）/Gene 是**裸 ctx.llm**
  // 结构化判断；校验 + 落盘 + frontmatter + 07-INDEX/08-LOGS + 幂等全是**代码**。
  // 宿主内写 VAULT 不经 grantWrite 传播（绕开 DSH 0.2.2-rc.1 沙箱缺陷），不弹 session。
  //
  // 触发：phase 服务在 wiki 到期（cron 周日 22:00）且 wiki 宿主内开关开时调 runner.run，
  // 不 spawn。开关/模型**现读**（volatile）；开关 = `phases.wikiInHost`（缺省跟随
  // `phases.inHost`，W11 灰度）。缺 llm ⇒ 跳过（no-llm），条件恢复后补跑。
  // best-effort：挂载/运行失败只记日志，不影响 lint/住相/搭讪；headless 回退保留。
  let wikiInHost = null
  try {
    probeInject(['agents', 'llm'], 'wiki-inhost', (scope) => {
      try {
        wikiInHost = mountWikiInHost(scope, {
          paths,
          statePath: paths.state,
          isEnabled: () => resolveInHost(config.phases, 'wiki'),
          canWrite: ownsLock,
          // 模型链与事实抽取/lint 语义步同口径（现读 factMemory.model → snapshot.model）
          getModel: () => readModelRef(config.factMemory?.model) ?? readModelRef(config.snapshot?.model),
          getFallbackModels: () => readFallbackModels(config.snapshot?.fallbackModels),
          reasoningEffort: () => readFactReasoningEffort(config.factMemory?.reasoningEffort),
          timeoutMs: readPositiveInt(config.factMemory?.timeoutMs, 30000),
          maxTokens: readPositiveInt(config.factMemory?.maxTokens, 4000),
          log: (event, data) => log(logPath, event, data),
        })
        log(logPath, 'wiki-inhost-mounted', {
          state: join(paths.state, 'wiki-inhost.json'),
          vault: paths.vault,
          raw: paths.rawConversations,
          enabled: resolveInHost(config.phases, 'wiki'),
        })
      } catch (err) {
        log(logPath, 'error', { where: 'wiki-inhost-mount', message: String(err?.message ?? err) })
      }
    })
    ctx.effect(() => () => {
      try { wikiInHost?.dispose?.() } catch { /* ignore */ }
      wikiInHost = null
    }, 'doubao-wiki-inhost')
  } catch (err) {
    log(logPath, 'error', { where: 'wiki-inhost-inject', message: String(err?.message ?? err) })
  }

  // ── C2 ingest 宿主内管线（2026-11-29 续做：第 3 步）────────────────
  //
  // 与 lint/wiki 同一范式（lib/ingest/pipeline.js）：**读会话 / 写 RAW / 写状态全是代码**，
  // 裸 ctx.llm 只做「昨日摘要 + 情绪语义判定」的结构化 JSON（schema.js 约束）。
  //
  // 为什么迁：headless ingest 每天 04:00 spawn 一个 `dsh --profile headless`，
  // DSH 会**持久化一条会话记录**（title=协议首行），桌面会话列表就多一个空会话窗口。
  // 宿主内跑没有 agent 回合 ⇒ 不落会话记录，也不受 headless 沙箱写边界限制。
  //
  // 触发：phase 服务在 ingest 到期（cron 04:00）且 ingest 宿主内开关开时调 runner.run，
  // 不 spawn。开关/模型**现读**（volatile）；开关 = `phases.ingestInHost`
  // （缺省跟随 `phases.inHost`，W11）。会话读取经宿主 `ctx.sessionQuery`
  // （listSessions + readSession；live 优先、持久化兜底，无需自己解压 zstd）。
  // proactive 状态更新走 proactive 单写者 store（domain 优先/文件镜像）。
  let ingestInHost = null
  try {
    probeInject(['agents', 'llm'], 'ingest-inhost', (scope) => {
      try {
        ingestInHost = mountIngestInHost(scope, {
          paths,
          statePath: paths.state,
          isEnabled: () => resolveInHost(config.phases, 'ingest'),
          canWrite: ownsLock,
          userName: persona.userName,
          assistantName: persona.assistantName,
          // 模型链与事实抽取/lint/wiki 同口径（现读 factMemory.model → snapshot.model）
          getModel: () => readModelRef(config.factMemory?.model) ?? readModelRef(config.snapshot?.model),
          getFallbackModels: () => readFallbackModels(config.snapshot?.fallbackModels),
          reasoningEffort: () => readFactReasoningEffort(config.factMemory?.reasoningEffort),
          timeoutMs: readPositiveInt(config.factMemory?.timeoutMs, 30000),
          maxTokens: readPositiveInt(config.factMemory?.maxTokens, 4000),
          // 宿主会话读取服务（optional：旧 DSH 没有 ⇒ runner 返回 no-session-source 跳过）
          getServices: () => ({
            sessionQuery: safeServiceOf(scope, 'sessionQuery'),
            sessions: safeServiceOf(scope, 'sessions'),
            projectionCache: safeServiceOf(scope, 'sessionProjectionCache'),
          }),
          // proactive 单写者 store（proactive 子系统关掉时 runner 退化为文件镜像轨）
          getProactiveStore: () => proactiveApi?.store ?? null,
          log: (event, data) => log(logPath, event, data),
        })
        log(logPath, 'ingest-inhost-mounted', {
          state: join(paths.state, 'ingest-inhost.json'),
          raw: paths.rawConversations,
          sessions: 'ctx.sessionQuery',
          enabled: resolveInHost(config.phases, 'ingest'),
        })
      } catch (err) {
        log(logPath, 'error', { where: 'ingest-inhost-mount', message: String(err?.message ?? err) })
      }
    })
    ctx.effect(() => () => {
      try { ingestInHost?.dispose?.() } catch { /* ignore */ }
      ingestInHost = null
    }, 'doubao-ingest-inhost')
  } catch (err) {
    log(logPath, 'error', { where: 'ingest-inhost-inject', message: String(err?.message ?? err) })
  }

  // ── C2 reflect 宿主内管线（2026-11-29 续做：第 3 步）────────────────
  //
  // 与 ingest 同因：headless reflect 真跑那一次也会持久化一条会话记录。
  // 宿主内读 5 项输入（近 5 天 RAW / 07-INDEX / SOUL / ALAYA / 上期 cycle+SNAPSHOT）
  // 是代码；裸 ctx.llm 只产六问 + 住相 + 演化锚点（schema.js 约束）；
  // cycle JSON / SNAPSHOT_LATEST.md / last-reflect.json 由代码确定性写。
  // 5 天节流沿用宿主侧 duePhases（REGISTRY.minIntervalDays:5），管线内再做一道防御。
  let reflectInHost = null
  try {
    probeInject(['agents', 'llm'], 'reflect-inhost', (scope) => {
      try {
        reflectInHost = mountReflectInHost(scope, {
          paths,
          statePath: paths.state,
          isEnabled: () => resolveInHost(config.phases, 'reflect'),
          canWrite: ownsLock,
          userName: persona.userName,
          assistantName: persona.assistantName,
          getModel: () => readModelRef(config.factMemory?.model) ?? readModelRef(config.snapshot?.model),
          getFallbackModels: () => readFallbackModels(config.snapshot?.fallbackModels),
          reasoningEffort: () => readFactReasoningEffort(config.factMemory?.reasoningEffort),
          timeoutMs: readPositiveInt(config.factMemory?.timeoutMs, 30000),
          maxTokens: readPositiveInt(config.factMemory?.maxTokens, 4000),
          log: (event, data) => log(logPath, event, data),
        })
        log(logPath, 'reflect-inhost-mounted', {
          manas: paths.manasData,
          snapshot: paths.snapshotLatest,
          enabled: resolveInHost(config.phases, 'reflect'),
        })
      } catch (err) {
        log(logPath, 'error', { where: 'reflect-inhost-mount', message: String(err?.message ?? err) })
      }
    })
    ctx.effect(() => () => {
      try { reflectInHost?.dispose?.() } catch { /* ignore */ }
      reflectInHost = null
    }, 'doubao-reflect-inhost')
  } catch (err) {
    log(logPath, 'error', { where: 'reflect-inhost-inject', message: String(err?.message ?? err) })
  }

  if (unwrap(cfg.phases?.enabled, false) === true) {
    // ⚠️ 不 inject `jobs`（2026-11-18 实测：插件的 host scope 没有 job controller
    //    ⇒ ctx.jobs.start() 抛 "background jobs unavailable"）。
    //    ⇒ 插件自己跑（见 lib/phases/service.js 的注释）。
    try {
      const dispose = mountPhaseService(ctx, {
        ...(cfg.phases ?? {}),
        // ⚠️ 称呼必须带进去（2026-11-18 踩）：
        //    phase 标题是模板 `{ASSISTANT}·Daily Ingest`，
        //    不带 assistantName ⇒ 展开成"助手·Daily Ingest"（变成了别人）
        userName: persona.userName,
        assistantName: persona.assistantName,
        statePath: join(paths.state),
        dshHome: profileContextOf(ctx)?.home ?? process.env.DSH_HOME ?? '',
        // 自定义 provider apiKeyEnv（credential-ref）也要传给 phase 子进程（P2-3）。
        apiKeyEnvNames: collectApiKeyEnvNames([profileContextOf(ctx)?.patchPath, paths.profilePatch]),
      }, paths, logPath, {
        // ── 锁所有权 gate：lost/非持有 ⇒ phase tick 不起新 phase（双调度烧 token 最伤）──
        canWrite: ownsLock,
        // ── 每日 RAW 事实安全网：ingest 成功退出的**确定性触发点** ──────────
        // 非阻塞（service.js 里 Promise.resolve().then，不 await）、best-effort。
        // 安全网没挂上（factMemory 关 / 建库失败）⇒ 静默跳过。
        onIngestDone: () => (ingestSafetyNet ? ingestSafetyNet.run('ingest') : undefined),
        // ── C2 lint 宿主内管线：开关现读（per-phase 覆盖 W11）+ runner 就绪才走 in-host ──
        lintInHostEnabled: () => resolveInHost(config.phases, 'lint') && lintInHost != null,
        runLintInHost: (phase, opts) => (lintInHost
          ? lintInHost.run(phase, opts)
          : Promise.reject(new Error('lint in-host runner not mounted'))),
        // ── C2 wiki 宿主内管线（第二步）：per-phase 覆盖（W11）、同一 M4 跳过口径 ──
        wikiInHostEnabled: () => resolveInHost(config.phases, 'wiki') && wikiInHost != null,
        runWikiInHost: (phase, opts) => (wikiInHost
          ? wikiInHost.run(phase, opts)
          : Promise.reject(new Error('wiki in-host runner not mounted'))),
        // ── C2 ingest 宿主内管线（续做第 3 步）：不 spawn ⇒ 不落会话记录 ──
        ingestInHostEnabled: () => resolveInHost(config.phases, 'ingest') && ingestInHost != null,
        runIngestInHost: (phase, opts) => (ingestInHost
          ? ingestInHost.run(phase, opts)
          : Promise.reject(new Error('ingest in-host runner not mounted'))),
        // ── C2 reflect 宿主内管线（续做第 3 步）：5 天节流仍在 duePhases，管线内防御 ──
        reflectInHostEnabled: () => resolveInHost(config.phases, 'reflect') && reflectInHost != null,
        runReflectInHost: (phase, opts) => (reflectInHost
          ? reflectInHost.run(phase, opts)
          : Promise.reject(new Error('reflect in-host runner not mounted'))),
      })
      ctx.effect(() => dispose, 'doubao-phase-service')
    } catch (err) {
      log(logPath, 'error', { where: 'phase-service', message: String(err?.message ?? err) })
    }
  }

  if (unwrap(cfg.memory?.enabled, true) !== false) {
    // ⚠️ **phases.enabled ⇒ 不再注册 DSH schedule**（2026-11-18）
    //
    // 两条路都能触发同一批 phase，同时开会跑**两遍**（浪费 token + 重复写文件）。
    // ⇒ 开了 phase 服务（headless，静默）就关掉 schedule（会话版）。
    //
    // 但**清理钩子要留着**：把之前注册的 4 个 schedule 删掉，
    // 否则旧的还会继续开新会话。
    const usePhaseService = unwrap(cfg.phases?.enabled, false) === true
    // 称呼从顶层带下来（memory.* 里的写法也认，见上面的归一）
    const memoryCfg = {
      ...(cfg.memory ?? {}),
      userName: persona.userName,
      assistantName: persona.assistantName,
      phaseModel,
    }
    probeInject(['schedule', 'agents'], 'memory-system', (scope) => {
      // 每次依赖就绪/重注入都算"插件还活着" ⇒ 取消可能已排队的卸载清理
      disarmPhaseCleanup(logPath)

      // ── phase 会话静默（2026-11-14 加）───────────────────────
      // 四个 phase 每次触发都开新会话（target='new'），跑完就归档，
      // 不在用户的会话列表里冒泡。详见 lib/phase-quiet.js。
      try {
        mountPhaseQuiet(scope, paths, logPath)
      } catch (err) {
        log(logPath, 'error', { where: 'phase-quiet', message: String(err?.message ?? err) })
      }

      // ── 卸载收尾 ──────────────────────────────────────────────
      // 真正卸载/停用后，把注册的四个 phase 一起删掉（否则任务留着空跑）。
      // 用延迟 arm 区分"重载"（会重新 apply ⇒ 被上面的 disarm 取消）、
      // "卸载"（30 秒后按 binding 删）和"进程退出"（定时器消失 ⇒ 任务保留）。
      // ⚠️ schedule 服务引用必须现在拿：fiber dispose 后再访问 scope.schedule 会抛。
      try {
        let schedRef = null
        try { schedRef = scope.schedule } catch { /* 服务未就绪 ⇒ cleanup 会跳过 */ }
        scope.effect(() => {
          return () => { armPhaseCleanup(schedRef, paths, logPath) }
        }, 'doubao-phase-cleanup')
      } catch (err) {
        log(logPath, 'error', { where: 'cleanup-hook', message: String(err?.message ?? err) })
      }

      // settled = 首次挂载已经全部注册好 ⇒ 不需要再补。
      // 2026-11-11：targetMode 默认改成 `new`（每次全新 session）之后，
      // 建 task 不再依赖"已有会话"，所以首次挂载通常就成——补注册只在
      // 真的 deferred（Host 还建不了 session）时才需要。
      let settled = false
      if (usePhaseService) {
        // ★ phase 服务接管调度 ⇒ **不注册 schedule**，并把旧的清掉
        log(logPath, 'phase-mode-active', { note: 'schedule 注册已跳过，phase 服务接管' })
        let schedRef = null
        try { schedRef = scope.schedule } catch { /* 服务未就绪 */ }
        // 立即清理一次（不等 30 秒的卸载延迟）
        void (async () => {
          try {
            const { cleanupPhaseTasks } = await import('./memory-system.js')
            const r = await cleanupPhaseTasks(schedRef, paths, logPath)
            log(logPath, 'schedule-cleanup-on-switch', r)
          } catch (err) {
            log(logPath, 'error', { where: 'schedule-cleanup-switch', message: String(err?.message ?? err) })
          }
        })()
        settled = true
      } else {
        void (async () => {
          try {
            const res = await mountMemorySystem(scope, memoryCfg, paths)
            if (res && res.deferred === 0) settled = true
            log(logPath, 'memory-system-mounted', res ?? null)
          } catch (err) {
            log(logPath, 'error', { where: 'memory-system', message: String(err?.message ?? err) })
          }
        })()
      }

      // 空白安装时 boot 早期 Host 还没有会话 ⇒ phase 可能注册不了。
      // 等第一个顶层会话出现时**再补一次**（幂等，不会重复）。
      let retrying = false
      scope.on('agent/created', async (payload) => {
        try {
          if (settled) return
          const agent = payload?.agent
          if (!agent) return
          const roots = scope.agents?.roots?.() ?? []
          if (!roots.includes(agent)) return          // 只关心顶层会话
          if (retrying) return
          retrying = true
          trackTimer(setTimeout(async () => {
            try {
              const res = await mountMemorySystem(scope, memoryCfg, paths)
              if (res && res.deferred === 0) settled = true
            } catch (err) {
              log(logPath, 'error', { where: 'memory-system-retry', message: String(err?.message ?? err) })
            } finally {
              retrying = false
            }
          }, 3000))
        } catch (err) {
          log(logPath, 'error', { where: 'agent-created-hook', message: String(err?.message ?? err) })
        }
      })
    })
  } else {
    // memory 子系统被关掉 = 四个 phase 也该停（否则任务还在，空跑协议）。
    // 同样延迟清理；如果之后又打开，新挂载会 disarm 取消。
    try {
      probeInject(['schedule'], 'memory-disabled-cleanup', (scope) => {
        let sched = null
        try { sched = scope.schedule } catch { /* 服务没就绪 ⇒ cleanup 自己会跳过 */ }
        armPhaseCleanup(sched, paths, logPath)
      })
    } catch (err) {
      log(logPath, 'error', { where: 'cleanup-memory-disabled', message: String(err?.message ?? err) })
    }
  }

  // ── 自检：设置页能不能拿到我们的表单 ──────────────────────────
  // ⚠️ 2026-11-14 血泪：第一版探针写 `typeof schema === 'object'`，
  //    但 **schemastery schema 是函数**，于是恒为 false —— 假阴性，
  //    让我误以为 Host 没拿到 Config，白排了两次重启。
  //    正确判断与 DSH 自己一致：`'toJSON' in schema`（dsh-settings/index.js:539）。
  try {
    const fiber = ctx.fiber
    const runtime = fiber?.runtime
    const schema = runtime?.Config
    const looksLikeSchema = schemasteryLike(schema)
    const volatileCount = looksLikeSchema
      ? (() => {
          try { return JSON.stringify(schema.toJSON()).split('"volatile":true').length - 1 }
          catch { return -1 }
        })()
      : -1
    log(logPath, 'settings-selfcheck', {
      entryId: fiber?.entry?.options?.id ?? null,
      fiberState: fiber?.state ?? null,
      hostSawConfig: looksLikeSchema,
      schemaType: typeof schema,
      volatileFieldCount: volatileCount,
    })
  } catch (err) {
    log(logPath, 'error', { where: 'settings-selfcheck', message: String(err?.message ?? err) })
  }

  // ── 自检：客户端模块有没有被 dsh-client-modules 收下 ───────────
  // 设置页要出现，Host 侧的 Config 只是第一步；浏览器还要真的拿到
  // `lib/client.js` 并执行它的 apply（注册两个插槽）。
  // `clientModules.graph()` 的 entries 就是"浏览器会加载哪些包"的权威清单。
  //
  // ⚠️ 用 `ctx.get(name, false)` 而不是 `ctx.inject([...])`：
  //    - inject 会让本插件**等**那个服务，非 web profile 下不必要地拖住自己；
  //    - `ctx.get` 的 strict 默认是 true（要求目标 fiber 已 active），
  //      boot 早期服务还没起来 ⇒ 传 false 才能读到。
  //    延迟 3 秒是等 client-modules 完成首轮 compose。
  try {
    trackTimer(setTimeout(() => {
      try {
        const cm = ctx.get('clientModules', false)
        const graph = cm?.graph?.()
        const ids = (graph?.entries ?? []).map((e) => e?.id ?? null).filter(Boolean)
        log(logPath, 'client-module-selfcheck', {
          servicePresent: Boolean(cm),
          registered: ids.includes('dsh-doubao-memory'),
          count: ids.length,
          sample: ids.slice(0, 20),
        })
      } catch (err) {
        log(logPath, 'error', { where: 'client-module-selfcheck', message: String(err?.message ?? err) })
      }
    }, 3000))
  } catch (err) {
    log(logPath, 'error', { where: 'client-module-selfcheck-schedule', message: String(err?.message ?? err) })
  }

  log(logPath, 'mount', {
    root: paths.root,
    dataRoot: paths.dataRoot,
    schemaVersion: Number(config.schemaVersion ?? CONFIG_SCHEMA_VERSION),
    user: persona.userName,
    assistant: persona.assistantName,
    personaKind,
    personaProtected: isForeign,
    personaConfigured: hasPersonaContent(persona),
    phaseModel: phaseModel ?? 'follow',
    proactive: unwrap(cfg.proactive?.enabled, true) !== false,
    snapshot: unwrap(cfg.snapshot?.enabled, true) !== false,
    memory: unwrap(cfg.memory?.enabled, true) !== false,
    factMemory: unwrap(cfg.factMemory?.enabled, true) !== false,
    dailySafetyNet: unwrap(cfg.factMemory?.enabled, true) !== false
      && unwrap(cfg.factMemory?.dailySafetyNet, true) === true,
  })
}

/**
 * 给四个 phase 的会话换模型。
 *
 * ⚠️ 为什么不做成"创建时指定"：DSH 的 `ScheduleSessionCreateSpec` 只有
 *    `cwd` / `agentPreset`，**没有 model 字段**。所以在会话创建后替它选模型：
 *    `agent.model.select({ provider, model })` 作用于"下一次还没开始准备的 step"。
 *
 * 识别方式：schedule 创建的会话标题取自任务标题（我们的任务是「助手·xxx」），
 * 所以按标题前缀认。识别不到就什么都不做（跟随主模型），并留日志便于排查。
 */
function mountPhaseModelOverride(ctx, logPath, route, assistantName = '助手') {
  const PREFIX = `${assistantName}·`
  try {
    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent
      if (!agent) return
      let title = ''
      try {
        title = String(agent.session?.header?.title ?? '')
      } catch { title = '' }
      if (!title.startsWith(PREFIX)) return
      const select = agent.model?.select
      if (typeof select !== 'function') {
        log(logPath, 'phase-model-skip', { reason: 'agent.model.select unavailable', title })
        return
      }
      try {
        select.call(agent.model, route)
        log(logPath, 'phase-model-selected', { title, ...route })
      } catch (err) {
        log(logPath, 'error', { where: 'phase-model-select', title, message: String(err?.message ?? err) })
      }
    })
  } catch (err) {
    log(logPath, 'error', { where: 'phase-model-hook', message: String(err?.message ?? err) })
  }
}

export { resolvePaths }
export { listPersonas, classifyPersonaDir } from './persona/index.js'

// ⚠️ 只导出命名形式 `apply` + `Config`，**不要**再加 `export default`。
//    DSH 文档（dsh-doc/references/host-plugin.md）明确："do not mix them"。
//    2026-11-14 实测：同时给 default 和 apply 时插件能挂载，但 Host 拿不到
//    `Config` ⇒ 设置命名空间不出现 ⇒ 设置页没有表单（且没有任何报错）。
//    参考实现 dsh-feishu-plugin 也是只导出 { Config, apply, inject, name }。
