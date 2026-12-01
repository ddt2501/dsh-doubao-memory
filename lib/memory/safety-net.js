/**
 * **每日 RAW 事实安全网**（2026-11-28 接线）—— 宿主侧确定性补抽，不靠 LLM 记得做末尾段。
 *
 * ## 为什么需要它
 *   事实抽取已改成**事件驱动**（`lib/memory/idle-extract.js`：每轮对话结束 idle 就抽），
 *   但它是"事件触发 + 每轮一次 + 哈希去重"，有漏的可能（宿主重启、idle 判定没走到、
 *   用户把 `factMemory.extractOnIdle` 关了……）。ingest 每天产出 RAW 日报
 *   `RAW/conversations/YYYY-MM-DD.md`；**RAW 是事实的最终回退源**。
 *   ⇒ 由**宿主侧代码**在 ingest 成功退出后确定性触发：读 RAW → 聚焦抽取 → 幂等入库。
 *   就算当天事件驱动一路漏掉，事实也最多滞后一天，不会整天不进库。
 *
 * ## 触发点（都是 best-effort、非阻塞）
 *   1. `lib/phases/service.js` 的 `done()`：`code===0 && phase.phase==='ingest'`
 *      ⇒ `hooks.onIngestDone()`（见 `fireIngestDone`）。
 *   2. 插件 mount 时 catch-up 一次（`mountDailySafetyNet` 的延迟定时器）：
 *      补 DSH 关机期间漏掉的 RAW。
 *   两个触发共享同一个去重状态，并发的重复调用由模块级 `inFlight` 直接跳过。
 *
 * ## 幂等（三道）
 *   - **日期级**：`state/fact-safety-net.json` 记 `processedDates` / `lastProcessedDate`
 *     ⇒ 已处理日期不重复调 LLM。
 *   - **内容级**：同一日期记 `hashes[date]`；ingest 会"当日覆盖"重写 RAW
 *     ⇒ 内容变了（补偿重跑）就再抽一遍，upsert 幂等，不会丢新事实。
 *   - **入库级**：`upsertMemories` 同值跳过、新值作废旧值（`store.findCurrent`）。
 *
 * ## 失败语义
 *   单文件失败（读/抽/入库）**不中断**整次运行：记日志、留在待处理集合，下次重试。
 *   整个安全网任何异常都不冒泡到 phase 调度/主对话——调用方只看到日志。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { extractFactsFromText } from './extract.js'
import { openMemoryStore } from './store.js'
import { upsertMemories } from './upsert.js'
import { makeFactLlmCall, DEFAULT_FACT_MAX_TOKENS, DEFAULT_FACT_REASONING_EFFORT } from './llm-call.js'

/** RAW 日报文件名：`YYYY-MM-DD.md`（只认这个，别的 md 不碰） */
const DATE_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/
/** 状态文件名（放在 `<stateDir>/` 下） */
const STATE_FILE = 'fact-safety-net.json'
/** 单次运行默认最多处理多少个文件（首次升级/长期关机后避免一次性烧几百次 LLM） */
const DEFAULT_MAX_FILES = 10

/** 当前是否有一次运行在途（mount catch-up 与 ingest 触发可能撞车） */
let inFlight = false

/** 测试/诊断用：安全网是否正在跑 */
export function isSafetyNetRunning() { return inFlight }

const shortHash = (text) => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)

/** 剥 UTF-8 BOM（PowerShell 5.1 写过的文件会带） */
function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

/**
 * 读去重状态。文件缺失/损坏 ⇒ 当空状态（最多重抽一遍，upsert 幂等，不会错）。
 * @param {string} stateFile
 */
function readState(stateFile) {
  const empty = { lastProcessedDate: null, processedDates: [], hashes: {} }
  try {
    if (!existsSync(stateFile)) return empty
    const raw = stripBom(readFileSync(stateFile, 'utf8'))
    const obj = JSON.parse(raw)
    const processedDates = Array.isArray(obj?.processedDates)
      ? obj.processedDates.filter((d) => typeof d === 'string')
      : []
    const hashes = (obj?.hashes && typeof obj.hashes === 'object' && !Array.isArray(obj.hashes))
      ? obj.hashes
      : {}
    return {
      lastProcessedDate: typeof obj?.lastProcessedDate === 'string' ? obj.lastProcessedDate : null,
      processedDates,
      hashes,
    }
  } catch {
    return empty
  }
}

/** 写回状态（落盘失败只记日志，不影响本次已成功的抽取） */
function writeState(stateFile, state, now, logFn) {
  try {
    mkdirSync(dirname(stateFile), { recursive: true })
    writeFileSync(stateFile, JSON.stringify({
      lastProcessedDate: state.lastProcessedDate,
      processedDates: state.processedDates,
      hashes: state.hashes,
      updatedAt: now.toISOString(),
    }, null, 2), 'utf8')
  } catch (err) {
    logFn('error', { where: 'fact-safety-net-state', message: String(err?.message ?? err) })
  }
}

/**
 * 跑一次安全网：扫 `paths.rawConversations/*.md`，对**未处理/内容变过**的日期文件
 * 做聚焦抽取 → 幂等 upsert 入库。
 *
 * @param {object} opts
 * @param {object} opts.paths - resolvePaths() 结果（要 `rawConversations` / `memoryDb` / `state`）
 * @param {(prompt:string)=>Promise<string>} opts.llmCall - 绑定宿主 ctx.llm 的调用（失败抛错）
 * @param {(event:string, data?:object)=>void} [opts.log] - 注入的日志函数（安全网事件）
 * @param {Date|number} [opts.now] - 时间（测试可注入；入库时间/状态 updatedAt）
 * @param {string} [opts.statePath] - 状态**目录**（默认 `paths.state`；文件为 fact-safety-net.json）
 * @param {number} [opts.maxFiles] - 本次最多处理多少个文件（默认 10；0/负数=不限）
 * @returns {Promise<{processed:string[], inserted:number, superseded:number, skipped:number,
 *                    failed:Array<{date:string, reason:string}>, reprocessed:number,
 *                    pending:number, skippedRun?:boolean}>}
 */
export async function runSafetyNet(opts = {}) {
  const logFn = typeof opts.log === 'function' ? opts.log : () => {}
  if (inFlight) {
    logFn('fact-safety-net-skip', { reason: 'already-running' })
    return { processed: [], inserted: 0, superseded: 0, skipped: 0, failed: [], reprocessed: 0, pending: 0, skippedRun: true }
  }
  inFlight = true
  try {
    return await runOnce(opts, logFn)
  } finally {
    inFlight = false
  }
}

/** runSafetyNet 的实际实现（inFlight 只包一层） */
async function runOnce({
  paths,
  llmCall,
  now = new Date(),
  statePath,
  maxFiles = DEFAULT_MAX_FILES,
}, logFn) {
  const summary = {
    processed: [],
    inserted: 0,
    superseded: 0,
    skipped: 0,
    failed: [],
    reprocessed: 0,
    pending: 0,
  }
  const nowObj = now instanceof Date ? now : new Date(Number(now) || Date.now())
  const nowTs = nowObj.getTime()

  const rawDir = paths?.rawConversations
    ?? (paths?.raw ? join(paths.raw, 'conversations') : null)
  const stateDir = statePath || paths?.state
  if (!rawDir || !paths?.memoryDb || !stateDir) {
    logFn('error', {
      where: 'fact-safety-net',
      message: '缺少必需路径（rawConversations / memoryDb / state）',
      rawDir: rawDir ?? null,
      memoryDb: paths?.memoryDb ?? null,
      stateDir: stateDir ?? null,
    })
    return summary
  }
  const stateFile = join(stateDir, STATE_FILE)

  // ── 1. 列出 RAW 日报 + 读内容（算内容哈希，检测 ingest 覆盖重写）──────────
  let names = []
  try {
    names = readdirSync(rawDir)
  } catch (err) {
    // 没有 RAW 目录 = 还没有任何日报（新实例/刚开机）⇒ 不是错误，安静跳过
    logFn('fact-safety-net-skip', { reason: 'raw-dir-missing', rawDir, message: String(err?.message ?? err) })
    return summary
  }
  const state = readState(stateFile)
  const processedSet = new Set(state.processedDates)
  const files = []
  for (const name of names) {
    const m = DATE_FILE.exec(name)
    if (!m) continue
    const date = m[1]
    let text
    try {
      text = stripBom(readFileSync(join(rawDir, name), 'utf8'))
    } catch (err) {
      summary.failed.push({ date, reason: `read: ${String(err?.message ?? err)}` })
      continue
    }
    files.push({ date, text, hash: shortHash(text) })
  }

  // 待处理 = 从没处理过，或处理过但内容变了（ingest 当日覆盖重写）
  const pending = files.filter((f) => {
    const knownHash = state.hashes[f.date]
    if (!processedSet.has(f.date)) return true
    return typeof knownHash === 'string' && knownHash !== f.hash
  })
  // 新日期优先：安全网的第一职责是"今天/昨天的别漏"，历史欠账在有容量时再慢慢补
  pending.sort((a, b) => b.date.localeCompare(a.date))
  const limit = Number(maxFiles) > 0 ? Math.floor(Number(maxFiles)) : pending.length
  const batch = pending.slice(0, limit)
  summary.pending = pending.length - batch.length

  if (!batch.length) {
    logFn('fact-safety-net-skip', { reason: 'nothing-pending', rawFiles: files.length })
    return summary
  }
  if (typeof llmCall !== 'function') {
    logFn('error', { where: 'fact-safety-net', message: '缺少 llmCall（无法抽取事实）' })
    for (const f of batch) summary.failed.push({ date: f.date, reason: 'missing llmCall' })
    return summary
  }

  logFn('fact-safety-net-start', {
    pending: pending.length,
    batch: batch.map((f) => f.date),
    backlog: summary.pending,
  })

  // ── 2. 逐文件：抽 → 入库 → 记已处理（单文件失败不中断）──────────────────
  let store
  try {
    store = openMemoryStore(paths.memoryDb)
  } catch (err) {
    const reason = `open-store: ${String(err?.message ?? err)}`
    logFn('error', { where: 'fact-safety-net-store', message: reason })
    for (const f of batch) summary.failed.push({ date: f.date, reason })
    return summary
  }

  try {
    for (const f of batch) {
      const changed = processedSet.has(f.date)
      try {
        if (f.text.trim()) {
          const { memories, rejected } = await extractFactsFromText(f.text, llmCall, {
            sourceRef: `RAW/conversations/${f.date}`,
          })
          if (memories.length) {
            const r = upsertMemories(store, memories, nowTs)
            summary.inserted += r.inserted
            summary.superseded += r.superseded
            summary.skipped += r.skipped
          }
          logFn('fact-safety-net-file', {
            date: f.date,
            reprocessed: changed,
            extracted: memories.length,
            rejected: rejected.length,
          })
        } else {
          // 空日报（"-（无新会话）"都没写）⇒ 没有可抽的，直接记为已处理，省一次 LLM
          logFn('fact-safety-net-empty', { date: f.date })
        }

        if (changed) summary.reprocessed++
        summary.processed.push(f.date)
        if (!processedSet.has(f.date)) {
          processedSet.add(f.date)
          state.processedDates.push(f.date)
          state.processedDates.sort()
        }
        state.hashes[f.date] = f.hash
        if (!state.lastProcessedDate || f.date > state.lastProcessedDate) state.lastProcessedDate = f.date
        writeState(stateFile, state, nowObj, logFn)
      } catch (err) {
        // 失败不标记 ⇒ 下次运行会重试这个日期
        const reason = String(err?.message ?? err)
        summary.failed.push({ date: f.date, reason })
        logFn('error', { where: 'fact-safety-net-file', date: f.date, message: reason })
      }
    }
  } finally {
    try { store.close() } catch { /* ignore */ }
  }

  logFn('fact-safety-net-done', {
    processed: summary.processed.length,
    inserted: summary.inserted,
    superseded: summary.superseded,
    skipped: summary.skipped,
    failed: summary.failed.length,
    reprocessed: summary.reprocessed,
    backlog: summary.pending,
  })
  return summary
}

/**
 * 挂载每日安全网（宿主侧接线，见 `lib/index.js` 的 factMemory 分支）。
 *
 * 两件事：
 *   1. **mount catch-up**：延迟 `catchUpDelayMs` 后跑一次（补 DSH 关机期间漏掉的 RAW）。
 *      非阻塞（不 await），失败只记日志。
 *   2. 返回 `{ run, dispose }`：`run(trigger)` 供 phase 服务在 ingest 成功后调用。
 *
 * 开关 `factMemory.dailySafetyNet` **现读**（volatile ⇒ 设置页点了就生效）：
 * 关掉则 `run()` 直接记一条 skip 日志返回 null，不建库、不调 LLM；mount catch-up 同样跳过。
 *
 * @param {object} scope - 已 inject ['agents','llm'] 的 cordis scope
 * @param {object} opts
 * @param {object} opts.paths - resolvePaths()
 * @param {string} [opts.statePath] - 状态目录（默认 paths.state）
 * @param {() => boolean} [opts.isEnabled] - dailySafetyNet 现读
 * @param {() => ({provider:string,model:string,maxTokens?:number}|null)} [opts.getModel]
 * @param {() => Array<{provider:string,model:string,maxTokens?:number}>} [opts.getFallbackModels]
 *   降级链（与 snapshot 同口径，现读）。空响应/模型不可用时依次尝试。
 * @param {(event:string, data?:object)=>void} [opts.log]
 * @param {() => Date} [opts.now]
 * @param {number} [opts.timeoutMs=30000]
 * @param {number} [opts.maxTokens=DEFAULT_FACT_MAX_TOKENS]
 * @param {string|(()=>string)} [opts.reasoningEffort=DEFAULT_FACT_REASONING_EFFORT] - 思考强度
 *   默认 off 关思考（deepseek-* 路由才传）；传函数则每次调用现读 volatile 配置。
 * @param {number} [opts.maxFiles]
 * @param {number} [opts.catchUpDelayMs=2000]
 * @returns {{run: (trigger?:string)=>Promise<object|null>, dispose: ()=>void}}
 */
export function mountDailySafetyNet(scope, opts = {}) {
  const {
    paths,
    statePath,
    isEnabled = () => true,
    getModel = () => null,
    getFallbackModels = () => [],
    log: logFn = () => {},
    now = () => new Date(),
    timeoutMs = 30000,
    maxTokens = DEFAULT_FACT_MAX_TOKENS,
    reasoningEffort = DEFAULT_FACT_REASONING_EFFORT,
    maxFiles = DEFAULT_MAX_FILES,
    catchUpDelayMs = 2000,
  } = opts

  const run = async (trigger = 'manual') => {
    try {
      if (isEnabled() !== true) {
        logFn('fact-safety-net-skip', { trigger, reason: 'disabled' })
        return null
      }
      if (!scope?.llm) {
        logFn('fact-safety-net-skip', { trigger, reason: 'llm-not-ready' })
        return null
      }
      const llmCall = makeFactLlmCall(scope, {
        getModel,
        getFallbackModels,
        timeoutMs,
        maxTokens,
        reasoningEffort,
        // 诊断：哪个模型空响应（reasoning-only 与否）也落活日志，便于确认降级原因
        log: (event, data) => logFn(event, data),
        label: 'fact-safety-net llm failed',
      })
      const summary = await runSafetyNet({
        paths,
        llmCall,
        log: logFn,
        now: now(),
        statePath,
        maxFiles,
      })
      logFn('fact-safety-net-run', { trigger, ...summary })
      return summary
    } catch (err) {
      // 兜底：任何异常都不能冒泡到 phase 调度/主对话
      logFn('error', { where: 'fact-safety-net', trigger, message: String(err?.message ?? err) })
      return null
    }
  }

  // mount catch-up：非阻塞、不 await。定时器 unref ⇒ 不拖住进程退出。
  const timer = setTimeout(() => { void run('mount') }, Math.max(0, Number(catchUpDelayMs) || 0))
  timer.unref?.()

  return {
    run,
    dispose: () => clearTimeout(timer),
  }
}
