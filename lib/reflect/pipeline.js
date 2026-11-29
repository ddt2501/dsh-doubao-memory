/**
 * reflect · 宿主内管线编排（C2 续做，2026-11-29）—— **代码确定性执行 + 裸 LLM 六问**。
 *
 * 设计：docs/DESIGN-C2-inhost-pipeline.md（§6 第 3 步、§12 落地记录）。
 * 范式对照 `lib/lint/pipeline.js`、`lib/wiki/pipeline.js`、`lib/ingest/pipeline.js`。
 *
 * ## 为什么（与 ingest 同因）
 * 旧 reflect 每天 00:00 spawn `dsh --profile headless`：即使宿主侧 5 天节流（duePhases）
 * 已经把它拦住，**真跑那一次仍会持久化一条会话记录**。迁到宿主内后裸 `ctx.llm` 生成六问，
 * 代码覆盖 `SNAPSHOT_LATEST.md` 与写 cycle JSON，**不产生会话记录**。
 *
 * ## 哪些归代码、哪些归 LLM
 *   | 步 | 归属 |
 *   |---|---|
 *   | 读近 5 天 RAW / VAULT 07-INDEX / IDENTITY SOUL / ALAYA / 上期 cycle / SNAPSHOT | **代码** |
 *   | 5 天节流判定（minIntervalDays；与 phase 服务 duePhases 同口径，另作防御） | **代码** |
 *   | 六问 / 住相 / total_observation / evolution_anchor | **LLM**（裸调用，schema.js 约束） |
 *   | JSON 校验（六问齐、长度上限、禁用词 warning）、演化锚点兜底 | 代码 |
 *   | cycle JSON（`六问`/`输入材料`/`evolution_anchor`/`notes`）+ `SNAPSHOT_LATEST.md`（覆盖）+ `last-reflect.json` | **代码** |
 *   | 时间基（cycle 名/生成时间 = 宿主本地日 + 偏移） | 代码 |
 *
 * ## 触发与节流
 *   - 触发 = **phase 服务 cron 到期**（00:00；`REGISTRY.minIntervalDays:5` 由 duePhases 判真），
 *     不是 mount、不是 ingest 完成。
 *   - 宿主侧节流沿用 phase 服务（`lib/phases/schedule.js` `duePhases`）：不到 5 天不 spawn、
 *     记 `throttle-5d` 且不刷 lastRunAt。本管线再做一道防御：若被强拆调用且
 *     `距上期 cycle < minIntervalDays` ⇒ `skippedRun:true reason:'throttle-5d'`
 *     （服务层记 skipped，不刷 lastRunAt，也不写任何文件）。
 *   - `already-today`（今天已有 cycle JSON）⇒ 服务层按幂等记成功（markRan）。
 *
 * ## 幂等 / 失败
 *   - 幂等判据 = **cycle 文件本身**（`data/manas/YYYY-MM-DD.json`），不另设 state 文件；
 *   - 坏 JSON / 六问缺 / 无住相 ⇒ **抛出**（服务层记失败 + 退避），绝不写半截 cycle、
 *     不覆盖上期 SNAPSHOT；
 *   - 写入顺序：先 cycle JSON，再 SNAPSHOT_LATEST.md，最后 last-reflect.json；
 *     任一写失败只记日志（cycle 已落盘即为本期"跑过"的证据，下次节流会正确读到）。
 *
 * ## 不弹 session
 *   裸 `ctx.llm`（makeFactLlmCall），无 agent 回合、无工具循环、无 schedule target。
 *
 * ## 分层
 *   归 components（lib/reflect）。跨域只经 memory facade（makeFactLlmCall/常量）；
 *   core/time；根共享 log/statefile。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../statefile.js'
import { localDate, hostOffset, calendarDaysBetween } from '../core/time.js'
import {
  makeFactLlmCall, DEFAULT_FACT_MAX_TOKENS, DEFAULT_FACT_REASONING_EFFORT,
} from '../memory/index.js'
import {
  buildReflectPrompt, parseReflectJson, renderSnapshotLatest,
  SIX_QUESTIONS,
  DEFAULT_RAW_CHARS, DEFAULT_SOUL_CHARS, DEFAULT_INDEX_CHARS,
  DEFAULT_PREV_CYCLE_CHARS, DEFAULT_PREV_SNAPSHOT_CHARS,
} from './schema.js'

/** 默认 5 天节流（REGISTRY reflect.minIntervalDays；wiring 可传 phase 值覆盖） */
export const DEFAULT_MIN_INTERVAL_DAYS = 5
/** 读近几天 daily（协议 5 项输入第 1 项） */
const RAW_WINDOW_DAYS = 5

/** 当前是否有一次运行在途 */
let inFlight = false
/** 测试/诊断用 */
export function isReflectInHostRunning() { return inFlight }

const stripBom = (s) => (s && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

/** 人类日历 ISO 8601 带宿主偏移（last-reflect.lastRun / SNAPSHOT 生成时间，item7） */
function isoLocal(now) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T`
    + `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}${hostOffset(now)}`
}

/** 日期平移（YYYY-MM-DD ± 天，纯日历） */
function shiftDate(dateStr, deltaDays) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10)
}

/** 读文件（缺失/失败 ⇒ ''） */
function readText(file) {
  try { return stripBom(readFileSync(file, 'utf8')) } catch { return '' }
}

/** 读 JSON（缺失/坏 ⇒ null） */
function readJson(file) {
  try { return JSON.parse(stripBom(readFileSync(file, 'utf8'))) } catch { return null }
}

/**
 * manas cycle 目录里所有 `YYYY-MM-DD.json`（只认主文件，`.bak`/`*.tmp` 不算），升序。
 * @param {string} cycleDir
 * @returns {string[]} YYYY-MM-DD
 */
function listCycleDates(cycleDir) {
  let names = []
  try { names = readdirSync(cycleDir) } catch { return [] }
  const out = []
  for (const n of names) {
    const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(n)
    if (m) out.push(m[1])
  }
  return out.sort()
}

/** 近 5 天 RAW（`YYYY-MM-DD.md`，严格 < cycleDate；取最近 5 份） */
function listRawDates(rawDir, cycleDate) {
  let files = []
  try { files = readdirSync(rawDir) } catch { return [] }
  const out = []
  for (const f of files) {
    const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(f)
    if (!m) continue
    if (m[1] < cycleDate) out.push(m[1])
  }
  return out.sort().slice(-RAW_WINDOW_DAYS)
}

// ── 材料读取（代码）──────────────────────────────────────────────────

/**
 * 读 5 项输入契约的材料（best-effort，缺项记 missing，不阻断除"全缺"外的情况）。
 *
 * @param {object} opts
 * @param {object} opts.paths
 * @param {string} opts.cycleDate
 * @param {string} [opts.cycleDir]
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @returns {object} materials
 */
export function readReflectMaterials({ paths, cycleDate, cycleDir, log = () => {} }) {
  const rawDir = paths?.rawConversations || (paths?.raw ? join(paths.raw, 'conversations') : '')
  const vaultDir = paths?.vault ?? ''
  const identityDir = paths?.identity ?? ''
  const manasRoot = paths?.manasProtocol ?? ''
  const manasData = cycleDir ?? (paths?.manasData ? join(paths.manasData, 'manas') : '')

  // 1. 近 5 天 daily
  const rawDates = rawDir ? listRawDates(rawDir, cycleDate) : []
  const dailies = []
  for (const date of rawDates) {
    const content = readText(join(rawDir, `${date}.md`))
    if (content.trim()) dailies.push({ date, ref: `RAW/conversations/${date}.md`, content })
  }

  // 2. Wiki 当前主题（07-INDEX）
  const indexText = readText(join(vaultDir, '07-INDEX.md'))

  // 3. SOUL 全文
  const soulText = readText(join(identityDir, 'SOUL.md'))

  // 4. 阿赖耶识（实例目录优先；换机器/新人格目录还没有时回落包内模板）
  const alayaInstance = paths?.dataRoot
    ? join(paths.dataRoot, 'RUNTIME', 'manas-system', 'ALAYA.md')
    : ''
  let alayaText = alayaInstance ? readText(alayaInstance) : ''
  if (!alayaText.trim()) alayaText = readText(join(manasRoot, 'ALAYA.md'))

  // 5. 上期 cycle（严格 < cycleDate 的最新一份）+ 上期 SNAPSHOT
  const cycleDates = manasData ? listCycleDates(manasData) : []
  const previousCycleDates = cycleDates.filter((d) => d < cycleDate)
  const previousCycleDate = previousCycleDates.length ? previousCycleDates[previousCycleDates.length - 1] : null
  const previousCycle = previousCycleDate
    ? readJson(join(manasData, `${previousCycleDate}.json`))
    : null
  const previousSnapshot = readText(paths?.snapshotLatest ?? '')

  const missing = []
  if (!dailies.length) missing.push('daily')
  if (!indexText.trim()) missing.push('wiki_index')
  if (!soulText.trim()) missing.push('soul')
  if (!alayaText.trim()) missing.push('alaya')
  if (!previousCycleDate) missing.push('previous_cycle')
  if (!previousSnapshot.trim()) missing.push('previous_snapshot')
  if (missing.length) log('reflect-inhost-materials-missing', { missing, cycleDate })

  const inputRefs = []
  for (const d of dailies) inputRefs.push({ kind: 'daily', ref: d.ref })
  if (indexText.trim()) inputRefs.push({ kind: 'wiki_index', ref: 'VAULT/07-INDEX.md' })
  if (soulText.trim()) inputRefs.push({ kind: 'soul', ref: 'IDENTITY/SOUL.md' })
  if (alayaText.trim()) inputRefs.push({ kind: 'alaya', ref: 'RUNTIME/manas-system/ALAYA.md' })
  if (previousCycleDate) inputRefs.push({ kind: 'previous_cycle', ref: `data/manas/${previousCycleDate}.json` })
  if (previousSnapshot.trim()) inputRefs.push({ kind: 'previous_snapshot', ref: 'SNAPSHOT_LATEST.md' })

  return {
    cycleDate,
    rawDates,
    dailies,
    indexText,
    soulText,
    alayaText,
    previousCycleDate,
    previousCycle,
    previousSnapshot,
    cycleDates,
    missing,
    inputRefs,
  }
}

/** 上期 cycle JSON → prompt 摘要（截断，只保留演化相关字段） */
function previousCyclePromptText(previousCycle) {
  if (!previousCycle || typeof previousCycle !== 'object') return ''
  const out = []
  if (previousCycle.cycle) out.push(`cycle: ${previousCycle.cycle}`)
  const q = previousCycle['六问'] ?? previousCycle.questions ?? null
  if (q && typeof q === 'object') {
    for (const def of SIX_QUESTIONS) {
      const v = q[def.key]
      if (typeof v === 'string' && v.trim()) out.push(`${def.key}: ${v.trim()}`)
    }
  }
  if (typeof previousCycle.total_observation === 'string') out.push(`total_observation: ${previousCycle.total_observation}`)
  if (typeof previousCycle.evolution_anchor === 'string') out.push(`evolution_anchor: ${previousCycle.evolution_anchor}`)
  const joined = out.join('\n')
  return joined.length > DEFAULT_PREV_CYCLE_CHARS ? `${joined.slice(0, DEFAULT_PREV_CYCLE_CHARS)}…` : joined
}

/**
 * 跑一次宿主内 reflect（幂等 = cycle 文件；坏输出抛出交给 phase 服务退避）。
 *
 * @param {object} opts
 * @param {object} opts.paths - resolvePaths()（要 rawConversations / vault / identity /
 *   manasProtocol / manasData / snapshotLatest / state）
 * @param {(prompt:string)=>Promise<string>} [opts.llmCall] - 裸 LLM（缺 ⇒ skip no-llm）
 * @param {Date|number} [opts.now]
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @param {string} [opts.statePath]
 * @param {boolean} [opts.force=false]
 * @param {number} [opts.minIntervalDays=DEFAULT_MIN_INTERVAL_DAYS]
 * @param {string} [opts.userName='用户']
 * @param {string} [opts.assistantName='助手']
 * @returns {Promise<object>} summary（含 skippedRun 标记）
 */
export async function runReflectPipeline(opts = {}) {
  const logFn = typeof opts.log === 'function' ? opts.log : () => {}
  if (inFlight) {
    logFn('reflect-inhost-skip', { reason: 'already-running' })
    return { skippedRun: true, reason: 'already-running' }
  }
  inFlight = true
  try {
    return await runOnce(opts, logFn)
  } finally {
    inFlight = false
  }
}

async function runOnce({
  paths,
  llmCall = null,
  now = new Date(),
  statePath,
  force = false,
  minIntervalDays = DEFAULT_MIN_INTERVAL_DAYS,
  userName = '用户',
  assistantName = '助手',
}, logFn) {
  const nowObj = now instanceof Date ? now : new Date(Number(now) || Date.now())
  const cycleDate = localDate(nowObj)
  const stateDir = statePath || paths?.state
  const cycleDir = paths?.manasData ? join(paths.manasData, 'manas') : ''

  const summary = {
    cycleDate,
    materials: { daily: 0, rawDates: [], missing: [], previousCycle: null },
    llm: { called: false },
    rejected: [],
    warnings: [],
    throttle: 'run',
    cycleFile: null,
    snapshotFile: null,
  }

  if (!stateDir || !cycleDir) {
    logFn('error', { where: 'reflect-inhost', message: '缺少必需路径（state / manasData）' })
    return { ...summary, skippedRun: true, reason: 'missing-paths' }
  }

  // ── 0. 幂等：今天已有 cycle ⇒ 已跑过 ─────────────────────────────
  const materials = readReflectMaterials({ paths, cycleDate, cycleDir, log: logFn })
  summary.materials = {
    daily: materials.dailies.length,
    rawDates: materials.rawDates,
    missing: materials.missing,
    previousCycle: materials.previousCycleDate,
    cycleCount: materials.cycleDates.length,
  }
  if (!force && materials.cycleDates.includes(cycleDate)) {
    logFn('reflect-inhost-skip', { reason: 'already-today', cycleDate })
    return { ...summary, skippedRun: true, reason: 'already-today' }
  }

  // ── 1. 5 天节流（宿主侧 duePhases 之外的防御；沿用 minIntervalDays）──
  if (!force) {
    const minDays = Number(minIntervalDays)
    const lastCycle = materials.previousCycleDate
    if (Number.isFinite(minDays) && minDays > 0 && lastCycle) {
      const days = calendarDaysBetween(lastCycle, cycleDate)
      if (Number.isFinite(days) && days < minDays) {
        summary.throttle = `skip（上次 cycle ${lastCycle}，距 ${cycleDate} 仅 ${days} 天 < ${minDays}）`
        logFn('reflect-inhost-skip', { reason: `throttle-${minDays}d`, lastCycle, days })
        return { ...summary, skippedRun: true, reason: `throttle-${minDays}d` }
      }
    }
  }

  // 全无**核心**材料（无 daily、无 INDEX、无 SOUL、无上期 cycle、无上期 SNAPSHOT）
  // ⇒ 没有可反思的经验材料；只剩 ALAYA 本体锚不足以生成一期（避免拿空输入硬编）。
  const CORE_MATERIALS = ['daily', 'wiki_index', 'soul', 'previous_cycle', 'previous_snapshot']
  if (CORE_MATERIALS.every((k) => materials.missing.includes(k))) {
    logFn('reflect-inhost-skip', { reason: 'missing-materials', missing: materials.missing })
    return { ...summary, skippedRun: true, reason: 'missing-materials' }
  }
  if (typeof llmCall !== 'function') {
    logFn('reflect-inhost-skip', { reason: 'no-llm' })
    return { ...summary, skippedRun: true, reason: 'no-llm' }
  }

  // ── 2. 裸 LLM 生成六问/住相（schema.js 约束）──────────────────────
  const prevCycleText = previousCyclePromptText(materials.previousCycle)
  const promptMaterials = [
    indexTextMaterial(materials.indexText),
    soulMaterial(materials.soulText),
    alayaMaterial(materials.alayaText),
    prevCycleMaterial(prevCycleText, materials.previousCycleDate),
    prevSnapshotMaterial(materials.previousSnapshot),
  ]
  const prompt = buildReflectPrompt({
    cycleDate,
    userName,
    assistantName,
    materials: promptMaterials,
    dailyRefs: materials.dailies,
    previousCycleDate: materials.previousCycleDate,
  })
  summary.llm.called = true
  const reply = await llmCall(prompt)   // 失败抛出 ⇒ 服务层退避
  const parsed = parseReflectJson(reply, { previousCycleDate: materials.previousCycleDate })
  summary.rejected = parsed.rejected
  summary.warnings = parsed.warnings
  if (!parsed.data) {
    throw new Error(`reflect-inhost llm 输出不可用（${parsed.rejected.map((r) => r.reason).join('; ') || 'no-json'}）`)
  }

  // ── 3. 代码落盘：cycle JSON（覆盖同日；不写半截）──────────────────
  const notes = [...parsed.data.notes]
  if (materials.missing.length) notes.push(`材料缺口：${materials.missing.join('、')}`)
  if (materials.rawDates.length) {
    notes.push(`daily 窗口：${materials.rawDates[0]} … ${materials.rawDates[materials.rawDates.length - 1]}（${materials.rawDates.length} 份）`)
  } else {
    notes.push('No recent daily（最近 5 天无 daily，按剩余材料生成）')
  }
  notes.push(`节流：run（上期 cycle ${materials.previousCycleDate ?? '无'}，距 ${cycleDate} 已满 ${minIntervalDays} 天或首次）`)
  const cycleObj = {
    cycle: cycleDate,
    '六问': parsed.data.questions,
    total_observation: parsed.data.total_observation,
    '输入材料': materials.inputRefs,
    evolution_anchor: parsed.data.evolution_anchor,
    notes,
  }
  mkdirSync(cycleDir, { recursive: true })
  const cycleFile = join(cycleDir, `${cycleDate}.json`)
  try {
    writeFileAtomicSync(cycleFile, `${JSON.stringify(cycleObj, null, 2)}\n`)
    summary.cycleFile = cycleFile
  } catch (err) {
    // cycle 写不进去 ⇒ 这次不算跑成，抛出让服务退避重试
    logFn('error', { where: 'reflect-inhost-cycle', message: String(err?.message ?? err) })
    throw err
  }

  // ── 4. 覆盖 SNAPSHOT_LATEST.md（末那识周期总结，F5 消费端）─────────
  const snapshotFile = paths?.snapshotLatest
  if (snapshotFile) {
    try {
      writeFileAtomicSync(snapshotFile, renderSnapshotLatest({
        cycleDate,
        data: parsed.data,
        generatedAt: isoLocal(nowObj),
        dailyCount: materials.dailies.length,
        inputRefs: materials.inputRefs,
        throttle: 'run',
      }))
      summary.snapshotFile = snapshotFile
    } catch (err) {
      // SNAPSHOT 失败不抛：cycle 已落盘（本期已跑过），上期 SNAPSHOT 保持原样更安全
      logFn('error', { where: 'reflect-inhost-snapshot', message: String(err?.message ?? err) })
      summary.warnings.push(`SNAPSHOT_LATEST 写入失败：${String(err?.message ?? err)}`)
    }
  }

  // ── 5. last-reflect.json（覆盖）───────────────────────────────────
  const resultLine = `Reflect done · ${cycleDate} · cycle JSON 写入 · SNAPSHOT 覆盖 · 节流: run`
  try {
    writeFileAtomicSync(join(stateDir, 'last-reflect.json'), JSON.stringify({
      phase: 'reflect',
      lastRun: isoLocal(nowObj),
      result: 'run',
      summary: resultLine,
      inHost: true,
      writesTo: [
        `RUNTIME/manas-system/data/manas/${cycleDate}.json`,
        'SNAPSHOT_LATEST.md',
        'RUNTIME/state/last-reflect.json',
      ],
      readFrom: materials.inputRefs.map((r) => r.ref),
      throttle: 'run',
      lastCycle: materials.previousCycleDate,
    }, null, 2))
  } catch (err) {
    logFn('error', { where: 'reflect-inhost-last', message: String(err?.message ?? err) })
  }

  logFn('reflect-inhost-done', {
    cycleDate,
    daily: materials.dailies.length,
    previousCycle: materials.previousCycleDate,
    rejected: summary.rejected.length,
    warnings: summary.warnings.length,
    cycleFile,
  })
  return { ...summary, result: resultLine }
}

// ── prompt 材料构造（代码裁剪，控 token）────────────────────────────

function indexTextMaterial(text) {
  const t = String(text ?? '').trim()
  if (!t) return { label: 'Wiki 当前主题', ref: 'VAULT/07-INDEX.md', content: '', maxChars: DEFAULT_INDEX_CHARS }
  return { label: 'Wiki 当前主题', ref: 'VAULT/07-INDEX.md', content: t, maxChars: DEFAULT_INDEX_CHARS }
}

function soulMaterial(text) {
  const t = String(text ?? '').trim()
  if (!t) return { label: 'SOUL 全文', ref: 'IDENTITY/SOUL.md', content: '', maxChars: DEFAULT_SOUL_CHARS }
  return { label: 'SOUL 全文', ref: 'IDENTITY/SOUL.md', content: t, maxChars: DEFAULT_SOUL_CHARS }
}

function alayaMaterial(text) {
  const t = String(text ?? '').trim()
  if (!t) return { label: '阿赖耶识（本体锚）', ref: 'RUNTIME/manas-system/ALAYA.md', content: '', maxChars: 3000 }
  return { label: '阿赖耶识（本体锚）', ref: 'RUNTIME/manas-system/ALAYA.md', content: t, maxChars: 3000 }
}

function prevCycleMaterial(text, previousCycleDate) {
  if (!text) return { label: '上周期末那识', ref: 'data/manas/（无）', content: '', maxChars: DEFAULT_PREV_CYCLE_CHARS }
  return {
    label: '上周期末那识',
    ref: `data/manas/${previousCycleDate}.json`,
    content: text,
    maxChars: DEFAULT_PREV_CYCLE_CHARS,
  }
}

function prevSnapshotMaterial(text) {
  const t = String(text ?? '').trim()
  if (!t) return { label: '上期 SNAPSHOT_LATEST', ref: 'SNAPSHOT_LATEST.md（无）', content: '', maxChars: DEFAULT_PREV_SNAPSHOT_CHARS }
  return { label: '上期 SNAPSHOT_LATEST', ref: 'SNAPSHOT_LATEST.md', content: t, maxChars: DEFAULT_PREV_SNAPSHOT_CHARS }
}

// ── 宿主侧挂载（照 mountLintInHost / mountIngestInHost 范式）──────────

/**
 * 挂载宿主内 reflect runner（wiring 见 lib/index.js）。
 *
 * 触发：**phase 服务**在 reflect 到期（00:00，宿主侧 5 天节流判真）且 reflect 宿主内开关开时
 * 调 `run()`，不 spawn、不弹 session。开关由 wiring 用 `resolveInHost(phases,'reflect')` 解析
 * （`phases.reflectInHost` 覆盖、缺省跟随 `phases.inHost`）。
 * 裸 `ctx.llm` 生成六问/住相；缺 llm ⇒ skip no-llm（不刷 lastRunAt，条件恢复后补跑）。
 * best-effort：失败记日志并**抛出**让 phase 服务审计记失败 + 退避。
 *
 * @param {object} scope - 已 inject ['agents','llm'] 的 cordis scope
 * @param {object} opts
 * @param {object} opts.paths
 * @param {string} [opts.statePath]
 * @param {()=>boolean} [opts.isEnabled]
 * @param {()=>boolean} [opts.canWrite]
 * @param {()=>object|null} [opts.getModel]
 * @param {()=>Array} [opts.getFallbackModels]
 * @param {string|(()=>string)} [opts.reasoningEffort]
 * @param {number} [opts.timeoutMs=60000]
 * @param {number} [opts.maxTokens=DEFAULT_FACT_MAX_TOKENS]
 * @param {number} [opts.minIntervalDays=DEFAULT_MIN_INTERVAL_DAYS]
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @param {()=>Date} [opts.now]
 * @returns {{run:(phase?:object,opts?:object)=>Promise<object>, dispose:()=>void}}
 */
export function mountReflectInHost(scope, opts = {}) {
  const {
    paths,
    statePath,
    isEnabled = () => true,
    canWrite,
    getModel = () => null,
    getFallbackModels = () => [],
    reasoningEffort = DEFAULT_FACT_REASONING_EFFORT,
    timeoutMs = 60000,
    maxTokens = DEFAULT_FACT_MAX_TOKENS,
    minIntervalDays = DEFAULT_MIN_INTERVAL_DAYS,
    userName = '用户',
    assistantName = '助手',
    log: logFn = () => {},
    now = () => new Date(),
  } = opts

  const run = async (phase, runOpts = {}) => {
    const trigger = phase?.phase ?? 'reflect'
    if (isEnabled() !== true) {
      logFn('reflect-inhost-skip', { trigger, reason: 'disabled' })
      return { skippedRun: true, reason: 'disabled' }
    }
    if (typeof canWrite === 'function' && !canWrite()) {
      logFn('reflect-inhost-skip', { trigger, reason: 'instance-lock-not-owner' })
      return { skippedRun: true, reason: 'instance-lock-not-owner' }
    }
    const llmCall = scope?.llm
      ? makeFactLlmCall(scope, {
        getModel, getFallbackModels, timeoutMs, maxTokens, reasoningEffort,
        log: (event, data) => logFn(event, data),
        label: 'reflect-inhost llm failed',
      })
      : null
    try {
      const summary = await runReflectPipeline({
        paths,
        llmCall,
        now: runOpts.startedAt ?? now(),
        statePath,
        force: runOpts.force === true,
        // phase 定义里的 minIntervalDays 优先（REGISTRY reflect=5；缺省用 5）
        minIntervalDays: Number(phase?.minIntervalDays) > 0 ? Number(phase.minIntervalDays) : minIntervalDays,
        userName,
        assistantName,
        log: logFn,
      })
      logFn('reflect-inhost-run', { trigger, ...summary })
      return summary
    } catch (err) {
      logFn('error', { where: 'reflect-inhost', trigger, message: String(err?.message ?? err) })
      throw err   // 让 phase 服务审计记失败 + 退避（不冒泡到主对话：service 已 catch）
    }
  }

  return { run, dispose: () => {} }
}
