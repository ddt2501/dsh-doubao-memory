/**
 * ingest · 宿主内读会话（C2 续做，2026-11-29）—— **读归代码**。
 *
 * ## 为什么需要本文件
 *
 * headless ingest 以前靠**子进程里的 shell/工具**自己解压
 * `$DSH_HOME/sessions/<project>/<id>/session.v4.jsonl.zstd` 去读昨日对话。
 * 迁到宿主内以后不能 spawn（spawn 会落一条会话记录），也不能依赖子进程工具；
 * 而宿主**已经有**官方会话读取服务：
 *
 *   - `ctx.sessionQuery`（`@deepseek-ai/dsh-session-query`）：
 *     `listSessions()` / `readSession(id)` / `filterEvents(...)` / `getListMetadata(session)`，
 *     对 live 优先、持久化兜底，返回**克隆**的合法事件日志（自动完成 zstd 解压与
 *     session 格式迁移）。⇒ 宿主内最干净、最不耦合文件格式的读法。
 *   - `ctx.sessions`（`@deepseek-ai/dsh-session`）：内存会话表，仅 live 会话有。
 *   - `ctx.sessionProjectionCache`：持久化投影缓存（`sessionListMetadata.lastPromptAt`
 *     = 最近一次**真人 prompt** 的时间、`title` = 会话标题），可零 I/O 判断
 *     "这个会话昨天有没有人说话"，避免为每天把 160 个会话日志全读一遍。
 *
 * ## 读法（分层降级，best-effort）
 *
 *   1. **候选筛选**（便宜信号，任一命中即候选）：
 *      a. 投影缓存 `lastPromptAt >= 窗口起点`（最准：真人 prompt 时间）；
 *      b. live 会话（`ctx.sessions.get(id)` + `sessionQuery.getListMetadata`）；
 *      c. `header.createdAt >= 窗口起点`（新建会话兜底）。
 *   2. **排除**（不是"人跟助手的对话"）：
 *      - 子代理/分叉（`origin='subagent'` / `delegationDepth>0` / `parentSession` / `isSeeded`）；
 *      - phase 会话：**两条判据**——① cwd 落在 dataRoot 内；② 标题/标题输入（titleInput）
 *        以 `[schedule@` 开头或含「触发 · 」（headless phase 会持久化一条协议会话，
 *        其首条 user 消息就是 `[schedule@{ASSISTANT}主对话] <phase> 触发 · ...`）。
 *        只靠 cwd 不够：`phases.cwd` 被配到 dataRoot 外（如 danger-full-access + 自定义 cwd）时，
 *        04:00 的协议正文会被当真人对话写进 RAW；读不到 titleInput 的冷会话再用
 *        窗口内首条真人消息的触发头兜底；
 *      - 窗口内没有**真人消息**的会话（纯系统/插件注入会话）。
 *   3. **精读**：`sessionQuery.readSession(id)` → 只取窗口内事件；
 *      `user/message` 只认 `data.source.kind==='user'`（真人），
 *      `assistant/message` 取正文 text 块；reasoning/tool 块不进摘要。
 *
 * ## 超时（D3：串行读 20 个冷会话也不能把 phase 串行槽卡住）
 *
 * - `listSessions` 单次超时（默认 60s）；
 * - **每个会话**读取单独超时（默认 15s）——一个冷会话卡死只跳过它，不拖住整批；
 * - 整批读取总预算（默认 120s）——到点停止精读剩余候选并如实计数（`stats.budgetSkipped`）。
 * 超时按"读失败"处理：`stats.failed++`（并另记 `stats.timedOut++`），不写假日报。
 *
 * ## 时间基（item7）
 *
 * 窗口 = **宿主本地日**的昨日 00:00:00 → 今日 00:00:00（RAW 日报名用本地日）；
 * 事件 `time` 是 epoch ms（机器瞬时 UTC），仅用于窗口过滤与 HH:MM 展示。
 *
 * ## 边界
 *
 * - 本文件只**读**；不写任何文件、不建会话、不调 LLM。
 * - 服务缺失（旧 DSH / 精简 profile）⇒ 返回 `{available:false}`，由 pipeline 记
 *   `no-session-source` 跳过（**绝不在读不到会话时写"无新会话"假日报**）。
 * - 单个会话读失败 ⇒ 跳过该会话并记日志；全部失败由 pipeline 判 `session-read-failed`。
 */

/** 单会话进 prompt 的字符上限（防一个超长会话吃光预算） */
const DEFAULT_MAX_CHARS_PER_SESSION = 12_000
/** 单条消息进 prompt 的字符上限 */
const DEFAULT_MAX_CHARS_PER_MESSAGE = 1_200
/** 一次最多精读多少个候选会话（候选按活跃时间降序） */
const DEFAULT_MAX_SESSIONS = 20
/** listSessions 超时（null/0 ⇒ 不限） */
const DEFAULT_LIST_TIMEOUT_MS = 60_000
/** 单个会话 readSession 超时（冷会话 zstd 解压可能慢，卡死不能拖住整批） */
const DEFAULT_READ_TIMEOUT_MS = 15_000
/** 整批精读总预算（到点停止读剩余候选，结果如实计数） */
const DEFAULT_TOTAL_READ_TIMEOUT_MS = 120_000

const stripBom = (s) => (s && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

/**
 * 给 promise 加超时（ms 非正/非有限 ⇒ 原样返回）。
 *
 * `Promise.race` 同时挂了 resolve/reject 处理器 ⇒ 超时后原 promise 再 reject 也不会 unhandled。
 *
 * @template T
 * @param {Promise<T>|T} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, label) {
  const budget = Number(ms)
  if (!Number.isFinite(budget) || budget <= 0) return Promise.resolve(promise)
  let timer = null
  const deadline = new Promise((_, reject) => {
    // 不 unref：这个计时器负责**让等待方结束**；unref 会在宿主无其它句柄时
    // 让进程先退出（node --test 顶层 await 会报 "unsettled top-level await"）。
    timer = setTimeout(() => reject(new Error(`${label} timeout（${budget}ms）`)), budget)
  })
  return Promise.race([Promise.resolve(promise), deadline]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 文本是否是 headless phase 的**协议触发头**。
 *
 * headless phase 会持久化一条会话，其首条 user 消息 / 标题就是以
 * `[schedule@{ASSISTANT}主对话] <phase> 触发 · <ISO>` 开头的协议正文。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isPhaseTriggerText(text) {
  const t = String(text ?? '').trim()
  if (!t) return false
  return t.startsWith('[schedule@') || t.includes('触发 · ')
}

/**
 * phase 会话的**缓存侧**判据（零 I/O）：标题或标题输入（titleInput 首条消息）命中触发头。
 *
 * @param {{title?:string|null, firstUserText?:string|null}} [hint]
 * @returns {boolean}
 */
export function isPhaseSessionHint(hint = {}) {
  return isPhaseTriggerText(hint.title) || isPhaseTriggerText(hint.firstUserText)
}

/** 取安全服务：cordis proxy 直接取未注入服务会抛，`get(name,false)` 容错 */
export function safeService(scope, name) {
  try {
    const v = scope?.get?.(name, false)
    return v ?? null
  } catch {
    return null
  }
}

/**
 * 定位宿主会话读取服务集合（wiring 用）。
 *
 * @param {object} scope - 已 inject ['agents','llm'] 的 cordis scope
 * @returns {{sessionQuery:object|null, sessions:object|null, projectionCache:object|null}}
 */
export function sessionServicesOf(scope) {
  return {
    sessionQuery: safeService(scope, 'sessionQuery'),
    sessions: safeService(scope, 'sessions'),
    projectionCache: safeService(scope, 'sessionProjectionCache'),
  }
}

/** content 块 → 纯文本（只取 text 块；tool-call/reasoning 不进摘要） */
export function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/**
 * 事件 → 摘要消息（role/text/timeMs），不需要的返回 null。
 *
 * @param {object} event - SessionEvent
 * @returns {{role:'user'|'assistant', text:string, timeMs:number, sourceKind?:string}|null}
 */
export function messageOfEvent(event) {
  if (!event || typeof event !== 'object') return null
  const timeMs = Number(event.time)
  if (!Number.isFinite(timeMs)) return null
  if (event.type === 'user/message') {
    const text = contentText(event.data?.content)
    if (!text) return null
    return { role: 'user', text, timeMs, sourceKind: event.data?.source?.kind ?? null }
  }
  if (event.type === 'assistant/message') {
    const text = contentText(event.data?.message?.content)
    if (!text) return null
    return { role: 'assistant', text, timeMs, sourceKind: null }
  }
  return null
}

/**
 * 这条 user/message 是不是**真人**发言？
 *
 * - `source.kind === 'user'` ⇒ 是（DSH 真实口径，见 lib/memory/idle-extract.js）；
 * - 其余显式 kind（runtime-context / time-context / schedule / manas-proactive …）⇒ 否；
 * - kind 缺失（旧 Host）⇒ 保守按真人（有文本即可，摘要阶段仍会过滤问候）。
 *
 * @param {object} msg
 * @returns {boolean}
 */
export function isHumanMessage(msg) {
  if (!msg || msg.role !== 'user') return false
  if (!msg.text) return false
  if (msg.sourceKind == null) return true
  return msg.sourceKind === 'user'
}

/** 路径是否在 dir 之内（Windows 大小写不敏感；仅用于排除 phase 会话） */
export function isInsideDir(child, dir) {
  if (!child || !dir) return false
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const c = norm(child)
  const d = norm(dir)
  return c === d || c.startsWith(`${d}/`)
}

/** 从 header 判断是否是子代理/分叉会话（不是人机对话主体） */
export function isDerivedSession(header) {
  if (!header) return true
  if (header.origin === 'subagent') return true
  if (Number(header.delegationDepth ?? 0) > 0) return true
  if (header.parentSession) return true
  if (header.isSeeded === true) return true
  return false
}

/**
 * 读昨日对话（宿主内、只读、best-effort）。
 *
 * @param {object} opts
 * @param {{sessionQuery:object|null, sessions:object|null, projectionCache:object|null}} opts.services
 * @param {string} opts.dataRoot - 人格实例目录（排除 cwd 落在其中的 phase 会话）
 * @param {number} opts.windowStartMs - 窗口起点（含）
 * @param {number} opts.windowEndMs - 窗口终点（不含）
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @param {number} [opts.maxSessions]
 * @param {number} [opts.maxCharsPerSession]
 * @param {number} [opts.maxCharsPerMessage]
 * @param {number} [opts.listTimeoutMs] - listSessions 超时（默认 60s；0/负 ⇒ 不限）
 * @param {number} [opts.readTimeoutMs] - 单会话读取超时（默认 15s；0/负 ⇒ 只受总预算约束）
 * @param {number} [opts.totalTimeoutMs] - 整批精读总预算（默认 120s）
 * @returns {Promise<{
 *   available:boolean,
 *   emptyCorpus?:boolean,
 *   sessions:Array<{id:string,title:string|null,cwd:string|null,createdAt:number|null,
 *                   messages:Array<{role:'user'|'assistant', timeMs:number, text:string}>}>,
 *   stats:{listed:number,candidates:number,read:number,skippedDerived:number,skippedPhase:number,
 *          skippedNoHuman:number,failed:number,timedOut:number,budgetSkipped:number,
 *          humanMessages:number,assistantMessages:number},
 *   reason?:string,
 * }>}
 */
export async function collectDayConversations(opts = {}) {
  const {
    services = {},
    dataRoot = '',
    windowStartMs,
    windowEndMs,
    log = () => {},
    maxSessions = DEFAULT_MAX_SESSIONS,
    maxCharsPerSession = DEFAULT_MAX_CHARS_PER_SESSION,
    maxCharsPerMessage = DEFAULT_MAX_CHARS_PER_MESSAGE,
    listTimeoutMs = DEFAULT_LIST_TIMEOUT_MS,
    readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
    totalTimeoutMs = DEFAULT_TOTAL_READ_TIMEOUT_MS,
  } = opts

  const stats = {
    listed: 0, candidates: 0, read: 0,
    skippedDerived: 0, skippedPhase: 0, skippedNoHuman: 0, failed: 0, timedOut: 0, budgetSkipped: 0,
    humanMessages: 0, assistantMessages: 0,
  }
  const out = { available: false, sessions: [], stats, reason: null }

  const sessionQuery = services?.sessionQuery
  if (!sessionQuery || typeof sessionQuery.listSessions !== 'function') {
    out.reason = 'no-session-query'
    log('ingest-inhost-session-skip', { reason: 'no-session-query' })
    return out
  }
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs) || windowEndMs <= windowStartMs) {
    out.reason = 'bad-window'
    log('error', { where: 'ingest-inhost-sessions', message: '窗口非法', windowStartMs, windowEndMs })
    return out
  }

  let records = []
  try {
    records = await withTimeout(
      Promise.resolve().then(() => sessionQuery.listSessions()),
      listTimeoutMs,
      'listSessions',
    )
  } catch (err) {
    // 会话服务存在但读取失败/超时 ⇒ 抛出去让 phase 服务记失败 + 退避（不伪装"无会话"）
    log('error', { where: 'ingest-inhost-sessions-list', message: String(err?.message ?? err) })
    throw err
  }
  if (!Array.isArray(records)) records = []
  stats.listed = records.length
  out.available = true
  // 空语料（服务可用但一条会话都没有）≠ "昨日没有真人对话"：可能 session 索引/持久化
  // 尚未就绪。标出来交给 pipeline 按 skip 处理（不写假日报、不记幂等 state，下一拍可补）。
  out.emptyCorpus = records.length === 0

  /** 候选：{record, activityMs, title} */
  const candidates = []
  for (const rec of records) {
    const header = rec?.header
    if (!header?.id) continue
    if (isDerivedSession(header)) { stats.skippedDerived++; continue }
    if (dataRoot && isInsideDir(header.cwd, dataRoot)) { stats.skippedPhase++; continue }
    let activityMs = null
    let title = typeof header.title === 'string' ? header.title : null
    let titleInputFirst = null
    // a. 持久化投影缓存：lastPromptAt / title（零 I/O）
    try {
      const snap = services?.projectionCache?.cachedSnapshot?.(header, ['sessionListMetadata', 'title'])
      const meta = snap?.values?.sessionListMetadata
      if (meta && typeof meta.lastPromptAt === 'number') activityMs = meta.lastPromptAt
      if (typeof snap?.values?.title === 'string') title = snap.values.title
    } catch { /* 缓存读失败不影响候选（退回 createdAt） */ }
    // titleInput 单独读：旧 Host 的投影缓存可能不认识该 key，别让它连带丢 lastPromptAt/title
    try {
      const ti = services?.projectionCache?.cachedSnapshot?.(header, ['titleInput'])
      const firstInput = ti?.values?.titleInput?.first
      if (firstInput && typeof firstInput.text === 'string') titleInputFirst = firstInput.text
    } catch { /* 旧 Host 无 titleInput ⇒ 读后按首条消息兜底 */ }
    // phase 会话**第二判据**（D2）：不只看 cwd。headless 协议会话的标题/标题输入
    // 就是 `[schedule@...] <phase> 触发 · ...`；cwd 被配到 dataRoot 外时靠这条挡住。
    if (isPhaseSessionHint({ title, firstUserText: titleInputFirst })) { stats.skippedPhase++; continue }
    // b. live 会话：内存投影，最新
    if (rec.live && services?.sessions && typeof services.sessions.get === 'function') {
      try {
        const session = services.sessions.get(header.id)
        if (session && typeof sessionQuery.getListMetadata === 'function') {
          const meta = sessionQuery.getListMetadata(session)
          if (meta && typeof meta.lastPromptAt === 'number') activityMs = meta.lastPromptAt
        }
      } catch { /* 旧 Host 无该 API ⇒ 用上面缓存值 */ }
      // live 会话无论 lastPromptAt 读没读到都要进候选（主对话可能是跨天长会话）
      if (activityMs == null) activityMs = header.createdAt ?? null
      else if (typeof header.createdAt === 'number') activityMs = Math.max(activityMs, header.createdAt)
      candidates.push({ record: rec, activityMs: activityMs ?? 0, title })
      continue
    }
    // c. createdAt 兜底
    if (activityMs == null && typeof header.createdAt === 'number') activityMs = header.createdAt
    if (activityMs == null) continue
    if (activityMs < windowStartMs) continue
    candidates.push({ record: rec, activityMs, title })
  }

  // 「活跃过」的会话才值得精读；按最近活跃降序，截断防大历史全读
  candidates.sort((a, b) => (b.activityMs ?? 0) - (a.activityMs ?? 0))
  stats.candidates = candidates.length
  const picked = candidates.slice(0, Math.max(0, Number(maxSessions) || DEFAULT_MAX_SESSIONS))

  const readDeadline = Number(totalTimeoutMs) > 0 ? Date.now() + Number(totalTimeoutMs) : Infinity
  let attempted = 0
  for (const c of picked) {
    const remaining = readDeadline - Date.now()
    if (remaining <= 0) {
      const byBudget = picked.length - attempted
      if (byBudget > 0) {
        stats.budgetSkipped += byBudget
        log('ingest-inhost-sessions-budget', { totalTimeoutMs: Number(totalTimeoutMs), skipped: byBudget })
      }
      break
    }
    const id = c.record.header.id
    // 每会话超时取 min(单会话预算, 整批剩余) ⇒ 一个卡死会话不会吃掉整批预算
    const perReadMs = Number(readTimeoutMs) > 0 ? Math.min(Number(readTimeoutMs), remaining) : remaining
    attempted++
    let snapshot
    try {
      snapshot = await withTimeout(sessionQuery.readSession(id), perReadMs, 'readSession')
    } catch (err) {
      stats.failed++
      if (/timeout/i.test(String(err?.message ?? ''))) stats.timedOut++
      log('error', { where: 'ingest-inhost-session-read', sessionId: id, message: String(err?.message ?? err) })
      continue
    }
    const events = Array.isArray(snapshot?.events) ? snapshot.events : []
    // 会话标题：缓存没有时按事件标题无法拿到（title 是投影，不是事件）⇒ 留 null，
    // 提示词里用会话 id 前 8 位与 cwd 区分即可。
    const title = c.title ?? null
    const messages = []
    let chars = 0
    for (const event of events) {
      const timeMs = Number(event?.time)
      if (!(timeMs >= windowStartMs && timeMs < windowEndMs)) continue
      const msg = messageOfEvent(event)
      if (!msg) continue
      if (msg.role === 'user' && !isHumanMessage(msg)) continue
      let text = msg.text
      if (text.length > maxCharsPerMessage) text = `${text.slice(0, maxCharsPerMessage)}…`
      if (chars + text.length > maxCharsPerSession) break
      chars += text.length
      messages.push({ role: msg.role, timeMs, text })
    }
    // phase 会话兜底（D2）：缓存里没有 titleInput 的冷会话，用窗口内**首条真人消息**的
    // 触发头识别（headless phase 持久化的首条 user 消息就是协议正文）。
    const firstHuman = messages.find((m) => m.role === 'user')
    if (firstHuman && isPhaseTriggerText(firstHuman.text)) { stats.skippedPhase++; continue }
    // 「无真人被丢弃」判定**之后**再计数：被丢弃会话里的助手消息不该算进摘要统计。
    if (!firstHuman) { stats.skippedNoHuman++; continue }
    for (const m of messages) {
      if (m.role === 'user') stats.humanMessages++
      else stats.assistantMessages++
    }
    stats.read++
    out.sessions.push({
      id,
      title,
      cwd: c.record.header.cwd ?? null,
      createdAt: c.record.header.createdAt ?? null,
      messages,
    })
  }

  log('ingest-inhost-sessions', { ...stats })
  return out
}
