/**
 * ingest · 宿主内管线编排（C2 续做，2026-11-29）—— **代码确定性执行 + 裸 LLM 摘要**。
 *
 * 设计：docs/DESIGN-C2-inhost-pipeline.md（§6 第 3 步、§12 落地记录）。
 * 范式对照 `lib/lint/pipeline.js`、`lib/wiki/pipeline.js`（C2 第一/二步）。
 *
 * ## 为什么要把 ingest 从 headless 迁到宿主内
 *
 * 旧实现 spawn `dsh --profile headless "<phase 任务>"`：DSH 会为它**持久化一条会话记录**
 * （title = 协议首行 `[schedule@{ASSISTANT}主对话] Ingest 触发`）⇒ 桌面会话列表每天 04:00
 * 多出一个"没人说过话的会话窗口"。迁移后 ingest 在**宿主进程内**用裸 `ctx.llm` 跑，
 * 没有 agent 回合 ⇒ 不产生会话记录（也不受 headless 的 grant/沙箱写边界限制）。
 *
 * ## 哪些归代码、哪些归 LLM
 *   | 步 | 归属 |
 *   |---|---|
 *   | 读 DSH 最近会话（sessionQuery）+ 近 7 天 RAW 清单 | **代码**（sessions.js） |
 *   | 时间口径（昨日宿主本地日）、窗口过滤、真人消息判定、prompt 预算 | **代码** |
 *   | 主题/关键时刻/新偏好/纠正/我做的事/风险/情绪语义判定/一句话摘要 | **LLM**（裸调用，schema.js 约束） |
 *   | JSON 形状校验、HH:MM 合法性、空值归一、防编造 | 代码（schema.js） |
 *   | RAW 日报渲染 + `last-ingest.json` | **代码**（schema.js/pipeline.js） |
 *   | proactive 状态更新（只前进不回退 / paused/energy 不碰） | **代码**，经 proactive 单写者 store |
 *   | 幂等（日期级 state + 内容哈希）、跳过语义、审计 | 代码 |
 *
 * ## 幂等
 *   - 日期级 state `<stateDir>/ingest-inhost.json`：`lastProcessedDate`（= RAW 日命名，昨日）
 *     + `hash`（输入会话内容哈希）。同日同内容重跑 ⇒ `already-today`（服务层记成功）。
 *   - 内容变化（补偿重跑/会话又长了）或 `force` ⇒ 重写 RAW（同日覆盖，协议口径）。
 *
 * ## 跳过语义（M4，与 lint/wiki 一致）
 *   `missing-paths` / `no-session-source` / `empty-corpus` / `session-read-failed` / `no-llm` /
 *   `already-running` / `disabled` / `instance-lock-not-owner`
 *   ⇒ `skippedRun:true`，**不刷 lastRunAt**（条件恢复后下一拍补跑）。
 *   `empty-corpus`（会话服务可用但 listSessions 返回 0 条）与"昨日确实没有真人对话"分开：
 *   session 索引/持久化可能尚未就绪，写"无新会话"会变成假日报 ⇒ 不写 RAW、不记幂等 state。
 *   `already-today` ⇒ 服务层按幂等**记成功**（markRan）。
 *
 * ## 失败语义
 *   LLM 输出坏 JSON / 无形状 ⇒ **抛出**（服务层记失败 + 退避），绝不把某天的对话
 *   静默吞成"成功空日报"。单会话读失败只是跳过该会话；只有候选全失败才 skip。
 *
 * ## 不弹 session
 *   裸 `ctx.llm`（makeFactLlmCall），无 agent 回合、无工具循环、无 schedule target。
 *
 * ## 分层
 *   归 components（lib/ingest）。跨域只经 memory facade（makeFactLlmCall/常量）、
 *   proactive facade（createProactiveStore 单写者）；core/time；根共享 log/statefile。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../statefile.js'
import { localDate, hostOffset } from '../core/time.js'
import {
  makeFactLlmCall, DEFAULT_FACT_MAX_TOKENS, DEFAULT_FACT_REASONING_EFFORT,
} from '../memory/index.js'
import { createProactiveStore, laterIso } from '../proactive/index.js'
import { collectDayConversations, sessionServicesOf } from './sessions.js'
import {
  buildIngestPrompt, parseIngestJson, renderRawReport,
  MAX_SUMMARY_CHARS,
} from './schema.js'

/** 日期级幂等状态文件 */
const STATE_FILE = 'ingest-inhost.json'
/** 近 N 天 RAW 清单进 prompt 的窗口（协议说最近 7 天对照） */
const RAW_LOOKBACK_DAYS = 7

/** 当前是否有一次运行在途（防挂载/调度重复触发撞车） */
let inFlight = false
/** 测试/诊断用 */
export function isIngestInHostRunning() { return inFlight }

const stripBom = (s) => (s && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

/** 人类日历 ISO 8601 带宿主偏移（last-ingest.lastRun / lastUserMessageAt 用，item7） */
function isoLocalMs(ms, now = new Date()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T`
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${hostOffset(now)}`
}

/** 日期平移（YYYY-MM-DD ± 天，纯日历） */
function shiftDate(dateStr, deltaDays) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10)
}

/** 昨日窗口 [start,end)（宿主本地日） */
function yesterdayWindow(now) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return { start, end }
}

/** 读日期级幂等状态（缺失/损坏当空） */
function readState(stateFile) {
  try {
    if (!existsSync(stateFile)) return { lastProcessedDate: null, hash: null }
    const obj = JSON.parse(stripBom(readFileSync(stateFile, 'utf8')))
    return {
      lastProcessedDate: typeof obj?.lastProcessedDate === 'string' ? obj.lastProcessedDate : null,
      hash: typeof obj?.hash === 'string' ? obj.hash : null,
    }
  } catch { return { lastProcessedDate: null, hash: null } }
}

function writeState(stateFile, state, now, logFn) {
  try {
    mkdirSync(join(stateFile, '..'), { recursive: true })
    writeFileAtomicSync(stateFile, JSON.stringify({
      lastProcessedDate: state.lastProcessedDate,
      hash: state.hash,
      updatedAt: now.toISOString(),
    }, null, 2))
  } catch (err) {
    logFn('error', { where: 'ingest-inhost-state', message: String(err?.message ?? err) })
  }
}

/** 近 N 天 RAW 文件（YYYY-MM-DD.md，< 今日），升序 */
function listRecentRaw(rawDir, today, days = RAW_LOOKBACK_DAYS) {
  const from = shiftDate(today, -(days - 1))
  let files = []
  try { files = readdirSync(rawDir) } catch { return [] }
  const out = []
  for (const f of files) {
    const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(f)
    if (!m) continue
    if (m[1] >= from && m[1] <= today) out.push(m[1])
  }
  return out.sort()
}

/** 读前一日 RAW（供 LLM 连贯；缺失 ⇒ null） */
function readPrevRaw(rawDir, targetDate) {
  const prevDate = shiftDate(targetDate, -1)
  const file = join(rawDir, `${prevDate}.md`)
  try {
    return { date: prevDate, content: stripBom(readFileSync(file, 'utf8')) }
  } catch { return null }
}

/** 会话内容哈希（幂等判据；不含时间戳分隔符以外的随机量） */
function hashConversations(targetDate, sessions) {
  const normalized = (sessions ?? []).map((s) => ({
    id: s.id,
    msgs: (s.messages ?? []).map((m) => [m.role, m.timeMs, m.text]),
  }))
  return createHash('sha256')
    .update(targetDate)
    .update(JSON.stringify(normalized))
    .digest('hex')
    .slice(0, 32)
}

/** 取 proactive 单写者 store：wiring 注入优先（domain 可用），否则文件镜像轨 */
function resolveProactiveStore({ proactiveStore, paths }) {
  if (proactiveStore && typeof proactiveStore.read === 'function' && typeof proactiveStore.write === 'function') {
    return { store: proactiveStore, source: 'injected' }
  }
  const statePath = paths?.proactiveState
  if (!statePath) return { store: null, source: 'none' }
  return { store: createProactiveStore({ statePath }), source: 'file' }
}

/**
 * 按协议更新 proactive 状态（**代码**，单写者 store）。
 *
 * 规则（RUNTIME/prompts/ingest.md）：
 *   - 昨日**有**真人发言 ⇒ `lastUserMessageAt = max(现有, 昨日最后一刻)`（只前进不回退，
 *     store.write 还会再单调合并一次）；`unansweredCount`/`todayCount` 归零；
 *     `nextEligibleAt=null`；
 *   - 昨日**没有**发言 ⇒ 这四个字段**不动**（静默计时继续累积）；
 *   - `moodLow` = LLM 的语义判定（true/false/null）；
 *   - `paused` / `recentProactive` / `lastProactiveAt` / `energy` **一律不动**。
 *
 * @returns {Promise<{ok:boolean, writer?:string, source:string, updated:boolean}>}
 */
async function updateProactiveState({ store, source, lastHumanMs, moodLow, now, logFn }) {
  if (!store) {
    logFn('ingest-inhost-proactive-skip', { reason: 'no-store' })
    return { ok: false, source, updated: false }
  }
  try {
    const current = store.read()
    const next = { ...(current && typeof current === 'object' ? current : {}) }
    let updated = false
    if (Number.isFinite(lastHumanMs)) {
      // 只前进不回退：现在值可能已被插件实时记账到更晚（跨日后 03:18 也在记），
      // 不能拿"昨日最后一刻"把新值拨回去。store.write 还会再兜一层单调合并，这里先挡。
      next.lastUserMessageAt = laterIso(current.lastUserMessageAt, isoLocalMs(lastHumanMs, now))
      next.unansweredCount = 0
      next.todayCount = 0
      next.nextEligibleAt = null
      updated = true
    }
    if (moodLow === true || moodLow === false || moodLow === null) {
      next.moodLow = moodLow
      updated = true
    }
    if (!updated) return { ok: true, source, updated: false }
    const r = await store.write(next)
    logFn('ingest-inhost-proactive', {
      source, writer: r?.writer ?? null, ok: r?.ok === true, lastHumanAt: next.lastUserMessageAt ?? null,
    })
    return { ok: r?.ok === true, writer: r?.writer ?? null, source, updated: true }
  } catch (err) {
    logFn('error', { where: 'ingest-inhost-proactive', message: String(err?.message ?? err) })
    return { ok: false, source, updated: false, error: String(err?.message ?? err) }
  }
}

/**
 * 跑一次宿主内 ingest（幂等、best-effort；LLM 坏输出抛出交给 phase 服务退避）。
 *
 * @param {object} opts
 * @param {object} opts.paths - resolvePaths()（要 rawConversations / state / proactiveState）
 * @param {(prompt:string)=>Promise<string>} [opts.llmCall] - 裸 LLM 摘要（缺 ⇒ 非空日 skip no-llm）
 * @param {Date|number} [opts.now]
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @param {string} [opts.statePath] - 状态目录（默认 paths.state）
 * @param {boolean} [opts.force=false] - 绕过日期级幂等（测试/手动重跑）
 * @param {object} [opts.services] - {sessionQuery,sessions,projectionCache}（宿主服务）
 * @param {(opts:object)=>Promise<object>} [opts.readConversations] - 读会话（测试可注入）
 * @param {object} [opts.proactiveStore] - proactive 单写者 store（wiring 注入；缺则文件镜像轨）
 * @returns {Promise<object>} summary（含 skippedRun 标记）
 */
export async function runIngestPipeline(opts = {}) {
  const logFn = typeof opts.log === 'function' ? opts.log : () => {}
  if (inFlight) {
    logFn('ingest-inhost-skip', { reason: 'already-running' })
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
  services = {},
  readConversations = null,
  proactiveStore = null,
  userName = '用户',
  assistantName = '助手',
}, logFn) {
  const nowObj = now instanceof Date ? now : new Date(Number(now) || Date.now())
  const today = localDate(nowObj)
  const { start, end } = yesterdayWindow(nowObj)
  const targetDate = localDate(start)
  const stateDir = statePath || paths?.state
  const rawDir = paths?.rawConversations
    || (paths?.raw ? join(paths.raw, 'conversations') : '')

  const summary = {
    today,
    targetDate,
    sessions: { read: 0, humanMessages: 0, assistantMessages: 0 },
    empty: false,
    emptyCorpus: false,
    llm: { called: false },
    rejected: [],
    rawFile: null,
    proactive: null,
    state: null,
  }

  if (!stateDir || !rawDir || !paths?.dataRoot) {
    logFn('error', { where: 'ingest-inhost', message: '缺少必需路径（state / rawConversations / dataRoot）' })
    return { ...summary, skippedRun: true, reason: 'missing-paths' }
  }
  const stateFile = join(stateDir, STATE_FILE)
  const state = readState(stateFile)

  // ── 0. 读昨日对话（代码）────────────────────────────────────────
  let collected
  try {
    const reader = typeof readConversations === 'function'
      ? readConversations
      : (o) => collectDayConversations(o)
    collected = await reader({
      services,
      dataRoot: paths.dataRoot,
      windowStartMs: start.getTime(),
      windowEndMs: end.getTime(),
      log: logFn,
    })
  } catch (err) {
    // 会话服务读取失败 ⇒ 抛出，服务层记失败 + 退避（不伪装"无会话"）
    logFn('error', { where: 'ingest-inhost-read', message: String(err?.message ?? err) })
    throw err
  }
  if (!collected || collected.available !== true) {
    logFn('ingest-inhost-skip', { reason: 'no-session-source', detail: collected?.reason ?? null })
    return { ...summary, skippedRun: true, reason: 'no-session-source' }
  }
  const sessions = Array.isArray(collected.sessions) ? collected.sessions : []
  const stats = collected.stats ?? {}
  summary.sessions = {
    read: stats.read ?? sessions.length,
    humanMessages: stats.humanMessages ?? 0,
    assistantMessages: stats.assistantMessages ?? 0,
    candidates: stats.candidates ?? 0,
    failed: stats.failed ?? 0,
    timedOut: stats.timedOut ?? 0,
    budgetSkipped: stats.budgetSkipped ?? 0,
  }
  // 空语料（session 服务可用但一条会话都没有）≠ "昨日没有真人对话"（不写假日报）。
  // 这种情况多为 session 索引/持久化尚未就绪 ⇒ 跳过、不刷 lastRunAt、不记幂等 state，
  // 下一拍/下一轮还能补跑（D4：设计红线"不写假日报"）。
  const listed = Number(stats.listed)
  if (collected.emptyCorpus === true || (Number.isFinite(listed) && listed === 0)) {
    logFn('ingest-inhost-skip', { reason: 'empty-corpus', listed: Number.isFinite(listed) ? listed : null })
    summary.emptyCorpus = true
    return { ...summary, skippedRun: true, reason: 'empty-corpus' }
  }
  // 有候选但一个都读不出来（服务抖动）⇒ 跳过、不写假日报
  if (!sessions.length && (stats.candidates ?? 0) > 0 && (stats.failed ?? 0) > 0) {
    logFn('ingest-inhost-skip', { reason: 'session-read-failed', candidates: stats.candidates, failed: stats.failed })
    return { ...summary, skippedRun: true, reason: 'session-read-failed' }
  }

  const lastHumanMs = sessions.reduce((max, s) => {
    for (const m of s.messages ?? []) {
      if (m.role === 'user' && Number.isFinite(m.timeMs) && m.timeMs > max) max = m.timeMs
    }
    return max
  }, -Infinity)

  const empty = !sessions.length
  summary.empty = empty
  const hash = hashConversations(targetDate, sessions)

  // ── 1. 幂等（日期级 state + 内容哈希）────────────────────────────
  if (!force && state.lastProcessedDate === targetDate && state.hash === hash) {
    logFn('ingest-inhost-skip', { reason: 'already-today', targetDate, hash })
    return { ...summary, skippedRun: true, reason: 'already-today' }
  }

  // ── 2. LLM 摘要（仅非空日；空日不烧 token）────────────────────────
  let data = null
  if (!empty) {
    if (typeof llmCall !== 'function') {
      logFn('ingest-inhost-skip', { reason: 'no-llm', targetDate })
      return { ...summary, skippedRun: true, reason: 'no-llm' }
    }
    const prevRaw = readPrevRaw(rawDir, targetDate)
    const prompt = buildIngestPrompt({
      targetDate,
      today,
      userName,
      assistantName,
      sessions,
      prevRaw,
    })
    summary.llm.called = true
    const reply = await llmCall(prompt)   // 失败抛出 ⇒ 服务层退避
    const parsed = parseIngestJson(reply)
    summary.rejected = parsed.rejected
    if (!parsed.data) {
      throw new Error(`ingest-inhost llm 输出不可用（${parsed.rejected.map((r) => r.reason).join('; ') || 'no-json'}）`)
    }
    data = parsed.data
  }

  // ── 3. 代码落盘：RAW 日报（当日覆盖）────────────────────────────
  mkdirSync(rawDir, { recursive: true })
  const rawFile = join(rawDir, `${targetDate}.md`)
  const rawText = renderRawReport({
    targetDate,
    userName,
    data,
    empty,
  })
  writeFileAtomicSync(rawFile, rawText)
  summary.rawFile = rawFile

  // ── 4. proactive 状态（单写者 store；只前进不回退）────────────────
  const storeInfo = resolveProactiveStore({ proactiveStore, paths })
  summary.proactive = await updateProactiveState({
    store: storeInfo.store,
    source: storeInfo.source,
    lastHumanMs: empty ? NaN : lastHumanMs,
    // 空日/没判定 ⇒ null（不把陈旧的低落判定一直挂在新的一天上）
    moodLow: data ? (data.moodLow ?? null) : null,
    now: nowObj,
    logFn,
  })

  // ── 5. last-ingest.json（覆盖）───────────────────────────────────
  const resultLine = empty
    ? `Ingest done · ${targetDate} · 无新会话`
    : `Ingest done · ${targetDate} · ${data.topics.length} topics · ${data.moments.length} moments · `
      + `${data.preferences.length} new preferences · ${data.corrections.length} corrections`
  // 按**实际写者**标注（低项）：domain 可用时只写 domain、不写 proactive.json；
  // 文件镜像轨（domain 不可用）才写 proactive.json；没更新则不声称写。
  const proactiveWriteTarget = summary.proactive?.updated === true
    ? (summary.proactive.writer === 'domain' || summary.proactive.source === 'injected'
      ? 'proactive 状态（domain 单写者 store；只写 domain，不落文件）'
      : 'RUNTIME/state/proactive.json（文件镜像轨，单写者）')
    : null
  try {
    writeFileAtomicSync(join(stateDir, 'last-ingest.json'), JSON.stringify({
      phase: 'ingest',
      lastRun: isoLocalMs(nowObj.getTime(), nowObj),
      result: resultLine,
      target: targetDate,
      summary: (data?.summary ?? '无新会话').slice(0, MAX_SUMMARY_CHARS),
      inHost: true,
      writesTo: [
        `RAW/conversations/${targetDate}.md`,
        ...(proactiveWriteTarget ? [proactiveWriteTarget] : []),
        'RUNTIME/state/last-ingest.json',
      ],
      readFrom: [
        'DSH sessions（ctx.sessionQuery：listSessions + readSession，宿主内只读）',
        `RAW/conversations/（近 ${RAW_LOOKBACK_DAYS} 天清单：${listRecentRaw(rawDir, today).join('、') || '（无）'}）`,
      ],
      sessionStats: summary.sessions,
    }, null, 2))
  } catch (err) {
    logFn('error', { where: 'ingest-inhost-last', message: String(err?.message ?? err) })
  }

  // ── 6. 记日期级幂等（成功才记 ⇒ 失败下次重试）────────────────────
  writeState(stateFile, { lastProcessedDate: targetDate, hash }, nowObj, logFn)
  summary.state = { lastProcessedDate: targetDate, hash }

  logFn('ingest-inhost-done', {
    targetDate,
    empty,
    sessions: summary.sessions.read,
    humanMessages: summary.sessions.humanMessages,
    rejected: summary.rejected.length,
    rawFile,
  })
  return { ...summary, result: resultLine }
}

// ── 宿主侧挂载（照 mountLintInHost / mountWikiInHost 范式）─────────────

/**
 * 挂载宿主内 ingest runner（wiring 见 lib/index.js）。
 *
 * 触发：**phase 服务**在 ingest 到期（cron 04:00）且 ingest 宿主内开关开时调 `run()`，
 * 不 spawn 子进程、不弹 session。开关由 wiring 用 `resolveInHost(phases,'ingest')` 解析
 * （`phases.ingestInHost` 覆盖、缺省跟随 `phases.inHost`）。
 * 裸 `ctx.llm` 只做摘要；缺 llm ⇒ 非空日跳过（no-llm，条件恢复后补跑）。
 * best-effort：失败记日志并**抛出**让 phase 服务审计记失败 + 退避（truthful）。
 *
 * @param {object} scope - 已 inject ['agents','llm'] 的 cordis scope
 * @param {object} opts
 * @param {object} opts.paths
 * @param {string} [opts.statePath]
 * @param {()=>boolean} [opts.isEnabled]
 * @param {()=>boolean} [opts.canWrite] - 锁所有权 gate
 * @param {()=>({sessionQuery?:object|null,sessions?:object|null,projectionCache?:object|null})} [opts.getServices]
 * @param {()=>object|null} [opts.getProactiveStore] - proactive 单写者 store（domain-aware）
 * @param {()=>object|null} [opts.getModel]
 * @param {()=>Array} [opts.getFallbackModels]
 * @param {string|(()=>string)} [opts.reasoningEffort]
 * @param {number} [opts.timeoutMs=30000]
 * @param {number} [opts.maxTokens=DEFAULT_FACT_MAX_TOKENS]
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @param {()=>Date} [opts.now]
 * @returns {{run:(phase?:object,opts?:object)=>Promise<object>, dispose:()=>void}}
 */
export function mountIngestInHost(scope, opts = {}) {
  const {
    paths,
    statePath,
    isEnabled = () => true,
    canWrite,
    getServices = () => sessionServicesOf(scope),
    getProactiveStore = () => null,
    getModel = () => null,
    getFallbackModels = () => [],
    reasoningEffort = DEFAULT_FACT_REASONING_EFFORT,
    timeoutMs = 60000,
    maxTokens = DEFAULT_FACT_MAX_TOKENS,
    userName = '用户',
    assistantName = '助手',
    log: logFn = () => {},
    now = () => new Date(),
  } = opts

  const run = async (phase, runOpts = {}) => {
    const trigger = phase?.phase ?? 'ingest'
    if (isEnabled() !== true) {
      logFn('ingest-inhost-skip', { trigger, reason: 'disabled' })
      return { skippedRun: true, reason: 'disabled' }
    }
    if (typeof canWrite === 'function' && !canWrite()) {
      logFn('ingest-inhost-skip', { trigger, reason: 'instance-lock-not-owner' })
      return { skippedRun: true, reason: 'instance-lock-not-owner' }
    }
    // 裸 ctx.llm（无 agent 回合、不弹 session）；缺 llm ⇒ 非空日会 skip no-llm
    const llmCall = scope?.llm
      ? makeFactLlmCall(scope, {
        getModel, getFallbackModels, timeoutMs, maxTokens, reasoningEffort,
        log: (event, data) => logFn(event, data),
        label: 'ingest-inhost llm failed',
      })
      : null
    try {
      const summary = await runIngestPipeline({
        paths,
        llmCall,
        now: runOpts.startedAt ?? now(),
        statePath,
        force: runOpts.force === true,
        services: getServices() ?? {},
        proactiveStore: getProactiveStore() ?? null,
        userName,
        assistantName,
        log: logFn,
      })
      logFn('ingest-inhost-run', { trigger, ...summary })
      return summary
    } catch (err) {
      logFn('error', { where: 'ingest-inhost', trigger, message: String(err?.message ?? err) })
      throw err   // 让 phase 服务审计记失败 + 退避（不冒泡到主对话：service 已 catch）
    }
  }

  return { run, dispose: () => {} }
}
