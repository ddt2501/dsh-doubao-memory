/**
 * C2 ingest 宿主内管线单测（2026-11-29 续做，第 3 步）。
 *
 * 覆盖验收要求：
 *   1. 读会话（sessionQuery）→ 裸 LLM 摘要 → 代码写 RAW/last-ingest/proactive/幂等 state；
 *   2. 会话筛选：子代理/分叉/quarantine 会话排除、phase 会话（cwd=dataRoot）排除、
 *      非真人 user 消息排除、窗口边界过滤、长会话按真人 prompt 时间入选；
 *   3. JSON 校验：坏 JSON/形状不对抛出（不静默吞某天）、moments HH:MM 校验、moodLow 归一；
 *   4. 幂等：同日同内容 already-today 跳过且不调 LLM；内容变化/force 重写；
 *   5. 跳过口径（M4）：no-session-source / session-read-failed / no-llm / missing-paths
 *      记 skipped 且不刷 lastRunAt；already-today 记成功；
 *   6. proactive 单写者：只前进不回退、unanswered/today 归零、paused/energy 不碰；
 *   7. 路由：inHost 开 + runner ⇒ 宿主内不 spawn、审计 inHost:true、成功触发 onIngestDone；
 *      关/无 runner ⇒ 原 headless 零变化；reject ⇒ 失败退避；
 *   8. 不弹 session：runner 只用 llm + 只读会话服务，不 spawn、不建会话。
 *
 * LLM/会话服务一律 mock；写操作只落 mkdtemp，绝不碰活目录/活会话。
 * 跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  runIngestPipeline, mountIngestInHost,
  buildIngestPrompt, parseIngestJson, renderRawReport,
  collectDayConversations, isHumanMessage, isDerivedSession,
} from '../lib/ingest/index.js'
import { mountPhaseService, readRuns, readPhaseState, duePhases } from '../lib/phases/index.js'
import { localDate } from '../lib/core/time.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const cleanup = (d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }

// ── 夹具 ─────────────────────────────────────────────────────────────

const NOW = new Date('2026-11-29T04:00:00+08:00')
const TODAY = localDate(NOW)
const TARGET = '2026-11-28'                    // 昨日（宿主本地日）
const ts = (iso) => Date.parse(iso)
const inWindow = {
  early: ts('2026-11-28T10:00:00+08:00'),
  late: ts('2026-11-28T23:56:00+08:00'),
}
const OUT_WINDOW = {
  before: ts('2026-11-27T23:59:00+08:00'),
  after: ts('2026-11-29T01:00:00+08:00'),
}

/** 临时实例：dataRoot(RAW/state/RUNTIME) 全在 mkdtemp */
function setup({ raw = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ingest-inhost-'))
  const rawc = join(dir, 'RAW', 'conversations')
  const state = join(dir, 'RUNTIME', 'state')
  mkdirSync(rawc, { recursive: true })
  mkdirSync(state, { recursive: true })
  if (raw) {
    for (const d of ['2026-11-22', '2026-11-25', '2026-11-27']) {
      writeFileSync(join(rawc, `${d}.md`), `# ${d}\n\n- 旧日报\n`, 'utf8')
    }
  }
  const paths = {
    dataRoot: dir,
    raw: join(dir, 'RAW'),
    rawConversations: rawc,
    state,
    proactiveState: join(state, 'proactive.json'),
  }
  return { dir, rawc, state, paths }
}

/** 拼一个 SessionHeader */
const header = (id, over = {}) => ({
  version: 4, id, createdAt: ts('2026-11-01T00:00:00+08:00'), cwd: 'D:\\dsh',
  isSeeded: false, delegationDepth: 0, ...over,
})

/** user 真人消息事件 */
const userEvent = (timeMs, text, kind = 'user') => ({
  type: 'user/message', seq: 0, time: timeMs,
  data: { content: [{ type: 'text', text }], source: { kind } },
})
/** assistant 文本事件 */
const assistantEvent = (timeMs, text) => ({
  type: 'assistant/message', seq: 1, time: timeMs,
  data: { message: { content: [{ type: 'text', text }] } },
})

/**
 * mock sessionQuery：只给只读方法（若管线试图 create/append 会直接抛 ⇒ 证明不建会话）。
 * @param {Array<{header:object, events:object[], lastPromptAt?:number, title?:string}>} sessions
 */
function makeSessionQuery(sessions) {
  const calls = { list: 0, read: [] }
  const byId = new Map(sessions.map((s) => [s.header.id, s]))
  return {
    calls,
    async listSessions() {
      calls.list++
      return sessions.map((s) => ({ header: s.header, live: false, persisted: true }))
    },
    getListMetadata() { return { blank: false, lastPromptAt: null } },
    async readSession(id) {
      calls.read.push(id)
      const s = byId.get(id)
      if (!s) throw new Error(`no such session ${id}`)
      return { session: s.header, inheritedEventCount: 0, events: s.events }
    },
    // 故意只读：任何写/建会话方法都不存在
  }
}

/** mock 投影缓存：零 I/O 返回 lastPromptAt/title/titleInput */
function makeProjectionCache(map) {
  return {
    cachedSnapshot(header, keys = []) {
      const rec = map[header.id]
      if (!rec) return undefined
      const values = {}
      if (!keys.length || keys.includes('sessionListMetadata')) values.sessionListMetadata = rec.meta
      if (!keys.length || keys.includes('title')) values.title = rec.title ?? null
      if ((!keys.length || keys.includes('titleInput')) && rec.titleInput !== undefined) {
        values.titleInput = rec.titleInput
      }
      return { asOfSeq: 0, values }
    },
  }
}

/** mock proactive 单写者 store */
function makeProactiveStore(initial) {
  const writes = []
  let state = JSON.parse(JSON.stringify(initial))
  return {
    writes,
    read: () => JSON.parse(JSON.stringify(state)),
    write: async (next) => {
      writes.push(JSON.parse(JSON.stringify(next)))
      state = { ...next }
      return { ok: true, writer: 'domain' }
    },
    getState: () => JSON.parse(JSON.stringify(state)),
  }
}

/** mock llm：记录 prompt，回固定 JSON */
function makeLlm(responder) {
  const prompts = []
  const fn = async (prompt) => {
    prompts.push(prompt)
    return typeof responder === 'function' ? responder(prompts.length, prompt) : responder
  }
  fn.prompts = prompts
  return fn
}

const llmReply = (over = {}) => JSON.stringify({
  summary: '记忆系统时效性修复与小说平台判断',
  topics: ['记忆系统时效性事故与修复', '小说发表判断'],
  moments: [{ time: '10:00', text: '排查事实抽取断供' }, { time: '23:56', text: 'ACL 修好' }],
  preferences: ['安全默认不为省事回退'],
  corrections: ['“等一下，动手前我还需要一个澄清”'],
  actions: ['落 S1 读新鲜 / S2 事件驱动抽取'],
  risks: ['写边界复验未完成'],
  moodLow: false,
  ...over,
})

/** 默认会话集：主会话（跨天，缓存 lastPromptAt 命中）+ 子代理 + phase + 注入消息 + 窗口外 */
function defaultSessions(dataRoot = 'D:/dsh/persona/豆包') {
  return [
    {
      header: header('session-main', { createdAt: ts('2026-11-10T09:00:00+08:00') }),
      lastPromptAt: inWindow.late,
      title: '主对话',
      events: [
        userEvent(inWindow.early, '查一下记忆为什么没起作用'),
        { ...userEvent(ts('2026-11-28T12:00:00+08:00'), 'runtime context 注入', 'runtime-context') },
        assistantEvent(ts('2026-11-28T12:01:00+08:00'), '查实事实库停在 11-23'),
        userEvent(inWindow.late, 'B 是拆安全墙换省事'),
        assistantEvent(ts('2026-11-28T23:57:00+08:00'), '23:56 修好 ACL'),
        userEvent(OUT_WINDOW.before, '窗口前的话不该进摘要'),
      ],
    },
    {
      header: header('session-sub', { origin: 'subagent', parentSession: 'session-main', delegationDepth: 1 }),
      lastPromptAt: inWindow.late,
      events: [userEvent(inWindow.late, '子代理里的话')],
    },
    {
      header: header('session-phase', { cwd: dataRoot }),
      lastPromptAt: inWindow.late,
      events: [userEvent(inWindow.late, 'phase 任务正文')],
    },
    {
      header: header('session-injected-only', { createdAt: ts('2026-11-28T09:00:00+08:00') }),
      lastPromptAt: inWindow.early,
      events: [userEvent(ts('2026-11-28T09:30:00+08:00'), '系统注入', 'time-context')],
    },
    {
      header: header('session-outside', { createdAt: ts('2026-11-20T09:00:00+08:00') }),
      lastPromptAt: OUT_WINDOW.before,
      events: [userEvent(OUT_WINDOW.before, '更早的对话')],
    },
  ]
}

function servicesFor(sessions) {
  return {
    sessionQuery: makeSessionQuery(sessions),
    sessions: null,
    projectionCache: makeProjectionCache(Object.fromEntries(
      sessions.map((s) => [s.header.id, {
        meta: { blank: false, lastPromptAt: s.lastPromptAt ?? null },
        title: s.title ?? null,
        titleInput: s.titleInput,
      }]),
    )),
  }
}

const proactiveInitial = () => ({
  energy: 0.38, energyDate: '2026-11-28', todayCount: 2,
  lastUserMessageAt: '2026-11-20T19:29:00+08:00', unansweredCount: 1,
  paused: false, quietHours: { start: '23:00', end: '08:00' },
  nextEligibleAt: '2026-11-29T01:00:00.000Z', lastProactiveAt: '2026-11-26T03:18:47.869Z',
  recentProactive: [{ at: '2026-11-26T03:18:47.869Z', motive: 'content', topic: 'x' }],
  moodLow: null, pausedReason: null,
})

// ── 1. 读→LLM→写（RAW/last-ingest/proactive/state 全代码落盘）────────

test('C2 ingest: 读会话→LLM 摘要→代码写 RAW/last-ingest/proactive/幂等 state', async () => {
  const { dir, rawc, state, paths } = setup()
  try {
    const sessions = defaultSessions(paths.dataRoot)
    const services = servicesFor(sessions)
    const store = makeProactiveStore(proactiveInitial())
    const llm = makeLlm(llmReply())
    const s = await runIngestPipeline({
      paths, now: NOW, llmCall: llm, services, proactiveStore: store,
      userName: '牢大', assistantName: '豆包',
    })
    assert.equal(s.skippedRun, undefined)
    assert.equal(s.targetDate, TARGET)
    assert.equal(s.llm.called, true)
    assert.equal(s.sessions.read, 1, '只精读主会话（子代理/phase/无真人/窗口外都排除）')
    assert.equal(s.sessions.humanMessages, 2, '窗口内真人消息 2 条（注入与窗口前排除）')

    // RAW：协议格式逐段
    const raw = readFileSync(join(rawc, `${TARGET}.md`), 'utf8')
    assert.match(raw, new RegExp(`^# ${TARGET}\\n`))
    for (const h of ['## 主题', '## 关键时刻', '## 牢大提到的新偏好/习惯/梗', '## 牢大纠正/纠正我', '## 我做了哪些事', '## 风险/待办']) {
      assert.ok(raw.includes(h), `RAW 缺段：${h}`)
    }
    assert.ok(raw.includes('- 10:00 - 排查事实抽取断供'))
    assert.ok(!raw.includes('子代理里的话'), '子代理会话不进 RAW')
    assert.ok(!raw.includes('phase 任务正文'), 'phase 会话不进 RAW')
    assert.ok(!raw.includes('runtime context 注入'), '非真人 user 消息不进 RAW')
    assert.ok(!raw.includes('窗口前的话不该进摘要'), '窗口外事件不进 RAW')

    // prompt 里带窗口内对话 + 真人发言时刻
    assert.equal(llm.prompts.length, 1)
    assert.ok(llm.prompts[0].includes('查一下记忆为什么没起作用'))
    assert.ok(llm.prompts[0].includes('23:56'), '把真人发言时刻喂给 LLM 约束关键时刻')

    // last-ingest.json：lastRun 带宿主偏移（item7），inHost:true
    const last = JSON.parse(readFileSync(join(state, 'last-ingest.json'), 'utf8'))
    assert.equal(last.phase, 'ingest')
    assert.equal(last.target, TARGET)
    assert.match(last.lastRun, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
    assert.ok(!/Z$/.test(last.lastRun), 'lastRun 不写裸 Z')
    assert.equal(last.inHost, true)
    assert.match(last.result, /Ingest done/)

    // proactive：单写者 store 一次写入；只前进不回退；归零；paused/energy/recent 不碰
    assert.equal(store.writes.length, 1)
    const st = store.getState()
    assert.equal(Date.parse(st.lastUserMessageAt), inWindow.late, 'lastUserMessageAt = 昨日最后一刻真人发言')
    assert.match(st.lastUserMessageAt, /[+-]\d{2}:\d{2}$/)
    assert.equal(st.unansweredCount, 0)
    assert.equal(st.todayCount, 0)
    assert.equal(st.nextEligibleAt, null)
    assert.equal(st.moodLow, false)
    assert.equal(st.energy, 0.38, 'energy 不动')
    assert.equal(st.paused, false, 'paused 不动')
    assert.equal(st.lastProactiveAt, '2026-11-26T03:18:47.869Z', 'lastProactiveAt 不动')
    assert.equal(st.recentProactive.length, 1, 'recentProactive 不动')

    // 幂等 state：日期级 + 内容哈希
    const stFile = JSON.parse(readFileSync(join(state, 'ingest-inhost.json'), 'utf8'))
    assert.equal(stFile.lastProcessedDate, TARGET)
    assert.ok(stFile.hash)
  } finally { cleanup(dir) }
})

test('C2 ingest: 长会话按真人 prompt 时间入选（缓存 lastPromptAt），cwd 在 dataRoot 内的会话排除', async () => {
  const { dir, paths } = setup()
  try {
    const sessions = defaultSessions(paths.dataRoot)
    const services = servicesFor(sessions)
    const got = await collectDayConversations({
      services, dataRoot: paths.dataRoot,
      windowStartMs: ts('2026-11-28T00:00:00+08:00'),
      windowEndMs: ts('2026-11-29T00:00:00+08:00'),
    })
    assert.equal(got.available, true)
    assert.deepEqual(got.sessions.map((x) => x.id), ['session-main'])
    assert.equal(got.stats.skippedDerived, 1)
    assert.equal(got.stats.skippedPhase, 1)
  } finally { cleanup(dir) }
})

// ── 2. JSON 校验 / 防编造 ────────────────────────────────────────────

test('C2 ingest JSON: 坏 JSON/无形状拒绝（不静默吞）；moments 时间/情绪字段归一', () => {
  assert.equal(parseIngestJson('not json').data, null)
  assert.equal(parseIngestJson('not json').rejected[0].reason, 'no-json')
  assert.equal(parseIngestJson('{"result":"ok"}').data, null)
  assert.equal(parseIngestJson('{"result":"ok"}').rejected[0].reason, 'no-shape')

  const bad = parseIngestJson(JSON.stringify({
    summary: 'x', moments: [{ time: '25:00', text: '非法' }, { time: '10:00', text: '合法' }], moodLow: 'low',
  }))
  assert.ok(bad.data)
  assert.deepEqual(bad.data.moments, [{ time: '10:00', text: '合法' }])
  assert.equal(bad.data.moodLow, null, '非布尔情绪判定归 null（宁可没判定，不误判）')
  assert.ok(bad.rejected.some((r) => r.reason.includes('moodLow')))

  const fenced = parseIngestJson('```json\n{"summary":"有围栏"}\n```')
  assert.ok(fenced.data)
  assert.equal(fenced.data.summary, '有围栏')

  const derived = parseIngestJson('{"topics":["主题甲"],"moments":[]}')
  assert.equal(derived.data.summary, '主题甲', 'summary 缺失由 topics 派生')
})

test('C2 ingest prompt: 空对话也给格式（无新会话），有对话时带时间标签与去重提示', () => {
  const empty = buildIngestPrompt({
    targetDate: TARGET, today: TODAY, sessions: [],
  })
  assert.ok(empty.includes('（昨日没有任何真人对话）'))
  assert.ok(empty.includes('无新会话'))

  const full = buildIngestPrompt({
    targetDate: TARGET, today: TODAY, userName: '牢大', assistantName: '豆包',
    sessions: [{ id: 'session-a', cwd: 'D:/dsh', messages: [
      { role: 'user', timeMs: inWindow.early, text: '早上的话' },
      { role: 'assistant', timeMs: inWindow.late, text: '晚上的回复' },
    ] }],
  })
  assert.ok(full.includes('[10:00] 牢大：早上的话'))
  assert.ok(full.includes('[23:56] 豆包：晚上的回复'))
  assert.ok(full.includes('真人发言时刻'))
})

test('C2 ingest RAW 渲染: 空日逐字节同形；正常日空段写 -（无）', () => {
  assert.equal(renderRawReport({ targetDate: TARGET, empty: true }), `# ${TARGET}\n\n-（无新会话）\n`)
  const normal = renderRawReport({
    targetDate: TARGET, userName: '牢大',
    data: { summary: 's', topics: ['t'], moments: [], preferences: [], corrections: [], actions: [], risks: [], moodLow: null },
  })
  for (const h of ['## 主题', '## 关键时刻', '## 牢大提到的新偏好/习惯/梗', '## 牢大纠正/纠正我', '## 我做了哪些事', '## 风险/待办']) {
    assert.ok(normal.includes(h), h)
  }
  assert.ok(normal.includes('-（无）'))
})

// ── 3. 幂等 / 跳过语义 ──────────────────────────────────────────────

test('C2 ingest 幂等: 同日同内容 already-today 跳过且不调 LLM；force 重跑覆盖', async () => {
  const { dir, rawc, paths } = setup()
  try {
    const store = makeProactiveStore(proactiveInitial())
    const llm1 = makeLlm(llmReply({ summary: '第一版' }))
    const s1 = await runIngestPipeline({ paths, now: NOW, llmCall: llm1, services: servicesFor(defaultSessions(paths.dataRoot)), proactiveStore: store })
    assert.equal(s1.skippedRun, undefined)
    const raw1 = readFileSync(join(rawc, `${TARGET}.md`), 'utf8')

    const llm2 = makeLlm(llmReply({ summary: '第二版不该被调用' }))
    const s2 = await runIngestPipeline({ paths, now: NOW, llmCall: llm2, services: servicesFor(defaultSessions(paths.dataRoot)), proactiveStore: store })
    assert.equal(s2.skippedRun, true)
    assert.equal(s2.reason, 'already-today')
    assert.equal(llm2.prompts.length, 0, '幂等跳过不调 LLM')
    assert.equal(readFileSync(join(rawc, `${TARGET}.md`), 'utf8'), raw1, 'RAW 字节不变')

    const llm3 = makeLlm(llmReply({ topics: ['force 重跑主题'] }))
    const s3 = await runIngestPipeline({ paths, now: NOW, llmCall: llm3, services: servicesFor(defaultSessions(paths.dataRoot)), proactiveStore: store, force: true })
    assert.equal(s3.skippedRun, undefined)
    assert.equal(llm3.prompts.length, 1)
    assert.ok(readFileSync(join(rawc, `${TARGET}.md`), 'utf8').includes('force 重跑主题'))
  } finally { cleanup(dir) }
})

test('C2 ingest 内容变化 ⇒ 哈希不同、重跑（补偿重写 RAW 口径）', async () => {
  const { dir, rawc, paths } = setup()
  try {
    const store = makeProactiveStore(proactiveInitial())
    const llm = makeLlm(llmReply({ summary: '第一次' }))
    await runIngestPipeline({ paths, now: NOW, llmCall: llm, services: servicesFor(defaultSessions(paths.dataRoot)), proactiveStore: store })

    // 会话又长了（同一日期，内容变化）
    const grown = defaultSessions(paths.dataRoot)
    grown[0].events.push(userEvent(ts('2026-11-28T23:58:00+08:00'), '又多了一句'), assistantEvent(ts('2026-11-28T23:59:00+08:00'), '好'))
    grown[0].lastPromptAt = ts('2026-11-28T23:58:00+08:00')
    const llm2 = makeLlm(llmReply({ topics: ['第二次（内容变了）'] }))
    const s = await runIngestPipeline({ paths, now: NOW, llmCall: llm2, services: servicesFor(grown), proactiveStore: store })
    assert.equal(s.skippedRun, undefined, '内容变化不该被 already-today 骗过')
    assert.equal(llm2.prompts.length, 1)
    assert.ok(readFileSync(join(rawc, `${TARGET}.md`), 'utf8').includes('第二次（内容变了）'))
  } finally { cleanup(dir) }
})

test('C2 ingest 跳过口径: no-session-source / session-read-failed / no-llm / missing-paths 都不写假日报', async () => {
  // no-session-source：没有 sessionQuery 服务
  {
    const { dir, rawc, paths } = setup()
    try {
      const llm = makeLlm(llmReply())
      const s = await runIngestPipeline({ paths, now: NOW, llmCall: llm, services: {}, proactiveStore: makeProactiveStore(proactiveInitial()) })
      assert.equal(s.skippedRun, true)
      assert.equal(s.reason, 'no-session-source')
      assert.ok(!existsSync(join(rawc, `${TARGET}.md`)), '读不到会话绝不写"无新会话"假日报')
      assert.equal(llm.prompts.length, 0)
    } finally { cleanup(dir) }
  }
  // session-read-failed：有候选但全部读失败
  {
    const { dir, paths } = setup()
    try {
      const sessions = defaultSessions(paths.dataRoot)
      const sq = makeSessionQuery(sessions)
      sq.readSession = async () => { throw new Error('persistence read failed') }
      const s = await runIngestPipeline({
        paths, now: NOW, llmCall: makeLlm(llmReply()),
        services: { sessionQuery: sq, projectionCache: servicesFor(sessions).projectionCache },
        proactiveStore: makeProactiveStore(proactiveInitial()),
      })
      assert.equal(s.skippedRun, true)
      assert.equal(s.reason, 'session-read-failed')
    } finally { cleanup(dir) }
  }
  // no-llm：有对话但没有裸 LLM ⇒ 跳过（不写空日报，不记 state）
  {
    const { dir, rawc, state, paths } = setup()
    try {
      const s = await runIngestPipeline({ paths, now: NOW, services: servicesFor(defaultSessions(paths.dataRoot)), proactiveStore: makeProactiveStore(proactiveInitial()) })
      assert.equal(s.skippedRun, true)
      assert.equal(s.reason, 'no-llm')
      assert.ok(!existsSync(join(rawc, `${TARGET}.md`)))
      assert.ok(!existsSync(join(state, 'ingest-inhost.json')), '跳过不记幂等 state（条件恢复后补跑）')
    } finally { cleanup(dir) }
  }
  // missing-paths
  {
    const s = await runIngestPipeline({ paths: {}, now: NOW, llmCall: makeLlm(llmReply()) })
    assert.equal(s.skippedRun, true)
    assert.equal(s.reason, 'missing-paths')
  }
})

test('C2 ingest 空日: 不调 LLM、写「无新会话」、proactive 的 lastUser/计数不动、moodLow 归 null', async () => {
  const { dir, rawc, paths } = setup()
  try {
    // 只有注入会话（无真人发言）⇒ 空日
    const sessions = [{
      header: header('session-injected', { createdAt: ts('2026-11-28T09:00:00+08:00') }),
      lastPromptAt: inWindow.early,
      events: [userEvent(ts('2026-11-28T09:30:00+08:00'), '系统注入', 'runtime-context')],
    }]
    const store = makeProactiveStore({ ...proactiveInitial(), moodLow: true })
    const llm = makeLlm(llmReply())
    const s = await runIngestPipeline({ paths, now: NOW, llmCall: llm, services: servicesFor(sessions), proactiveStore: store })
    assert.equal(s.skippedRun, undefined)
    assert.equal(s.empty, true)
    assert.equal(llm.prompts.length, 0, '空日不烧 token')
    assert.equal(readFileSync(join(rawc, `${TARGET}.md`), 'utf8'), `# ${TARGET}\n\n-（无新会话）\n`)
    const st = store.getState()
    assert.equal(st.lastUserMessageAt, '2026-11-20T19:29:00+08:00', '昨日无发言 ⇒ lastUserMessageAt 不动')
    assert.equal(st.unansweredCount, 1, '昨日无发言 ⇒ 计数不动')
    assert.equal(st.todayCount, 2, '昨日无发言 ⇒ todayCount 不动')
    assert.equal(st.nextEligibleAt, '2026-11-29T01:00:00.000Z', '昨日无发言 ⇒ nextEligibleAt 不动')
    assert.equal(st.moodLow, null, '空日 moodLow 归 null')
  } finally { cleanup(dir) }
})

test('C2 ingest proactive 只前进不回退: 现有 lastUserMessageAt 更晚 ⇒ 不被昨日旧值覆盖', async () => {
  const { dir, paths } = setup()
  try {
    const store = makeProactiveStore({
      ...proactiveInitial(),
      lastUserMessageAt: '2026-11-29T03:18:36+08:00',   // 跨日后插件实时记账的新值
    })
    await runIngestPipeline({ paths, now: NOW, llmCall: makeLlm(llmReply()), services: servicesFor(defaultSessions(paths.dataRoot)), proactiveStore: store })
    const st = store.getState()
    assert.equal(Date.parse(st.lastUserMessageAt), ts('2026-11-29T03:18:36+08:00'), '只前进不回退')
  } finally { cleanup(dir) }
})

// ── 4. 不弹 session / 不 spawn / 只读会话服务 ────────────────────────

test('C2 ingest 不弹 session: 管线只用 llm + 只读会话服务，源码不 import child_process/不调 spawn', async () => {
  const { dir, paths } = setup()
  try {
    const sessions = defaultSessions(paths.dataRoot)
    const sq = makeSessionQuery(sessions)
    // 只给只读服务，没有 agents/sessions.create 等写入口
    const scope = {
      calls: 0,
      llm: {
        stream() {
          scope.calls++
          return (async function* () {
            yield { type: 'block-end', block: { type: 'text', text: llmReply() } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }
    const mounted = mountIngestInHost(scope, {
      paths, statePath: paths.state,
      isEnabled: () => true,
      getServices: () => ({ sessionQuery: sq, sessions: null, projectionCache: servicesFor(sessions).projectionCache }),
      getProactiveStore: () => makeProactiveStore(proactiveInitial()),
      getModel: () => ({ provider: 'mock', model: 'm' }),
      now: () => NOW,
    })
    const s = await mounted.run({ phase: 'ingest' }, { startedAt: NOW })
    assert.equal(s.skippedRun, undefined)
    assert.equal(scope.calls, 1, '裸 llm 一次调用')
    assert.equal(sq.calls.list, 1)
    assert.ok(sq.calls.read.length >= 1)
    assert.ok(!('create' in sq), 'sessionQuery 双打没有 create ⇒ 建会话会抛')

    for (const file of ['lib/ingest/pipeline.js', 'lib/ingest/sessions.js', 'lib/ingest/schema.js']) {
      const src = readFileSync(join(PKG_ROOT, file), 'utf8')
      const specs = [...src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
      assert.ok(!specs.some((x) => x === 'node:child_process'), `${file} 不 import child_process`)
      assert.ok(!/spawn\s*\(|execFile\s*\(|fork\s*\(/.test(src), `${file} 不 spawn 子进程`)
      assert.ok(!/\.create\s*\(\s*[^)]*Session/i.test(src), `${file} 不调用 create Session`)
    }
  } finally { cleanup(dir) }
})

test('C2 ingest mount: disabled / 非锁持有者 ⇒ 跳过不调 LLM；LLM 坏输出 ⇒ 抛出（服务层退避）', async () => {
  const { dir, paths } = setup()
  try {
    const scope = {
      calls: 0,
      llm: {
        stream() {
          scope.calls++
          return (async function* () {
            yield { type: 'block-end', block: { type: 'text', text: '{}' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }
    const off = mountIngestInHost(scope, { paths, isEnabled: () => false })
    assert.equal((await off.run({ phase: 'ingest' }, { startedAt: NOW })).reason, 'disabled')
    const notOwner = mountIngestInHost(scope, { paths, isEnabled: () => true, canWrite: () => false })
    assert.equal((await notOwner.run({ phase: 'ingest' }, { startedAt: NOW })).reason, 'instance-lock-not-owner')

    const bad = mountIngestInHost(scope, {
      paths, isEnabled: () => true,
      getServices: () => servicesFor(defaultSessions(paths.dataRoot)),
      getProactiveStore: () => makeProactiveStore(proactiveInitial()),
      getModel: () => ({ provider: 'mock', model: 'm' }),
      now: () => NOW,
    })
    await assert.rejects(() => bad.run({ phase: 'ingest' }, { startedAt: NOW }), /输出不可用|no-json|no-shape/)
    assert.ok(!existsSync(join(paths.rawConversations, `${TARGET}.md`)), '坏输出不落半截 RAW')
  } finally { cleanup(dir) }
})

// ── 5. phase 服务路由 / 跳过 / 安全网触发 ────────────────────────────

/** 假 headless dshBin：若被 spawn 会写 marker 并结束 */
function fakeDsh(root) {
  const bin = join(root, 'fake-dsh.js')
  const marker = join(root, 'spawned.marker')
  writeFileSync(bin, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'spawned'); process.exit(0)`, 'utf8')
  return { bin, marker }
}

async function waitRun(state, count = 1) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const runs = readRuns(state, 10)
    if (runs.length >= count) return runs
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('超时：无审计记录')
}

test('C2 ingest 路由: inHost 开 + runner ⇒ 宿主内执行、不 spawn、审计 inHost:true、成功触发 onIngestDone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ingest-route-on-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  let gate = true
  let safetyNetCalls = 0
  let runnerCalled = 0
  try {
    const { bin, marker } = fakeDsh(dir)
    const cfg = {
      statePath: state, initialTickMs: 10, nodeExe: process.execPath, dshBin: bin,
      list: [{ phase: 'ingest', cron: '0 4 * * *', task: 'ingest 任务' }],
    }
    const dispose = mountPhaseService({}, cfg, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
      canWrite: () => gate,
      ingestInHostEnabled: () => true,
      runIngestInHost: async (phase, opts) => {
        runnerCalled++
        assert.equal(phase.phase, 'ingest')
        assert.ok(opts.startedAt instanceof Date)
        return { targetDate: TARGET, sessions: { read: 1 } }
      },
      onIngestDone: () => { safetyNetCalls++ },
    })
    try {
      const runs = await waitRun(state)
      const run = runs[0]
      assert.equal(run.phase, 'ingest')
      assert.equal(run.inHost, true)
      assert.equal(run.ok, true)
      assert.equal(run.exitCode, 0)
      assert.equal(runnerCalled, 1)
      assert.ok(!existsSync(marker), '宿主内路径绝不 spawn headless')
      const st = readPhaseState(state)
      assert.ok(st.phases.ingest?.lastRunAt, '成功应 markRan')
      assert.ok(!existsSync(join(state, 'phase-current.json')))
      // 每日 RAW 事实安全网：in-host ingest 成功也要确定性触发
      const deadline = Date.now() + 3000
      while (safetyNetCalls === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
      assert.equal(safetyNetCalls, 1, 'in-host ingest 成功 ⇒ onIngestDone（安全网）触发一次')
    } finally { gate = false; dispose() }
  } finally { cleanup(dir) }
})

test('C2 ingest 路由: inHost 关/无 runner ⇒ 仍 headless spawn（回退零变化）', async () => {
  for (const hooks of [{}, { ingestInHostEnabled: () => false, runIngestInHost: async () => ({}) }]) {
    const dir = mkdtempSync(join(tmpdir(), 'ingest-route-off-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    let gate = true
    try {
      const { bin, marker } = fakeDsh(dir)
      const cfg = {
        statePath: state, initialTickMs: 10, nodeExe: process.execPath, dshBin: bin,
        list: [{ phase: 'ingest', cron: '0 4 * * *', task: 'ingest 任务' }],
      }
      const dispose = mountPhaseService({}, cfg, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
        canWrite: () => gate, ...hooks,
      })
      try {
        const runs = await waitRun(state)
        assert.equal(runs[0].exitCode, 0)
        assert.ok(!runs[0].inHost, '回退路径不是 in-host')
        assert.ok(existsSync(marker), '回退路径确实 spawn 了 headless（行为零变化）')
      } finally { gate = false; dispose() }
    } finally { cleanup(dir) }
  }
})

test('C2 ingest 路由 M4: 跳过记 skipped:true 不刷 lastRunAt；already-today 记成功；reject⇒失败退避', async () => {
  for (const reason of ['empty-corpus', 'no-session-source', 'session-read-failed', 'no-llm', 'missing-paths', 'disabled', 'instance-lock-not-owner', 'already-running']) {
    const dir = mkdtempSync(join(tmpdir(), 'ingest-m4-skip-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    let gate = true
    try {
      const cfg = {
        statePath: state, initialTickMs: 10, nodeExe: process.execPath,
        dshBin: join(dir, 'nonexistent.js'),
        list: [{ phase: 'ingest', cron: '0 4 * * *', task: 'ingest 任务' }],
      }
      const dispose = mountPhaseService({}, cfg, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
        canWrite: () => gate,
        ingestInHostEnabled: () => true,
        runIngestInHost: async () => ({ skippedRun: true, reason }),
      })
      try {
        const run = (await waitRun(state))[0]
        assert.equal(run.skipped, true, `${reason} 记 skipped:true`)
        assert.equal(run.reason, reason)
        assert.equal(run.inHost, true)
        assert.ok(!readPhaseState(state).phases.ingest?.lastRunAt, `${reason} 不刷 lastRunAt`)
        assert.ok(!readPhaseState(state).phases.ingest?.failCount, `${reason} 不是失败`)
        const due = duePhases([{ phase: 'ingest', cron: '0 4 * * *' }], { statePath: state, now: new Date() })
        assert.ok(due.some((p) => p.phase === 'ingest'), `${reason} 跳过后仍 due（条件恢复即补跑）`)
      } finally { gate = false; dispose() }
    } finally { cleanup(dir) }
  }
  // already-today ⇒ 成功
  {
    const dir = mkdtempSync(join(tmpdir(), 'ingest-m4-today-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    let gate = true
    try {
      const cfg = {
        statePath: state, initialTickMs: 10, nodeExe: process.execPath,
        dshBin: join(dir, 'nonexistent.js'),
        list: [{ phase: 'ingest', cron: '0 4 * * *', task: 'ingest 任务' }],
      }
      const dispose = mountPhaseService({}, cfg, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
        canWrite: () => gate,
        ingestInHostEnabled: () => true,
        runIngestInHost: async () => ({ skippedRun: true, reason: 'already-today' }),
      })
      try {
        const run = (await waitRun(state))[0]
        assert.equal(run.ok, true)
        assert.ok(!run.skipped, 'already-today 记成功（幂等），不标 skipped')
        assert.ok(readPhaseState(state).phases.ingest?.lastRunAt, 'already-today 应 markRan')
      } finally { gate = false; dispose() }
    } finally { cleanup(dir) }
  }
  // reject ⇒ 失败退避
  {
    const dir = mkdtempSync(join(tmpdir(), 'ingest-m4-fail-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    let gate = true
    try {
      const cfg = {
        statePath: state, initialTickMs: 10, nodeExe: process.execPath,
        list: [{ phase: 'ingest', cron: '0 4 * * *', task: 'ingest 任务' }],
      }
      const dispose = mountPhaseService({}, cfg, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
        canWrite: () => gate,
        ingestInHostEnabled: () => true,
        runIngestInHost: async () => { throw new Error('ingest in-host boom') },
      })
      try {
        const run = (await waitRun(state))[0]
        assert.equal(run.inHost, true)
        assert.equal(run.ok, false)
        assert.match(run.error, /ingest in-host boom/)
        assert.equal(readPhaseState(state).phases.ingest?.failCount, 1, '失败应 markFail 触发退避')
      } finally { gate = false; dispose() }
    } finally { cleanup(dir) }
  }
})

// ── 6. 会话消息判定的小单测（防回归）────────────────────────────────

test('C2 ingest sessions: 真人判定/子代理判定/文本块提取', () => {
  assert.equal(isHumanMessage({ role: 'user', text: 'hi', sourceKind: 'user' }), true)
  assert.equal(isHumanMessage({ role: 'user', text: 'hi', sourceKind: 'schedule' }), false)
  assert.equal(isHumanMessage({ role: 'user', text: 'hi', sourceKind: null }), true)
  assert.equal(isHumanMessage({ role: 'assistant', text: 'hi' }), false)
  assert.equal(isDerivedSession({ origin: 'subagent' }), true)
  assert.equal(isDerivedSession({ delegationDepth: 2 }), true)
  assert.equal(isDerivedSession({ parentSession: 'x' }), true)
  assert.equal(isDerivedSession({ isSeeded: true }), true)
  assert.equal(isDerivedSession({ isSeeded: false, delegationDepth: 0 }), false)
  assert.equal(TODAY, '2026-11-29')
})

// ── 7. 放行前必修缺陷回归（D1/D2/D3/D4 + 低项，2026-11-29 审计）────────
//
// 每一项对应审计实证的缺陷：
//   D1 ingest prompt JSON 示例语法错误（模型照抄 ⇒ parse 失败 ⇒ RAW 落空）
//   D2 phase 会话只靠 cwd 排除（phases.cwd 在 dataRoot 外时协议正文进 RAW）
//   D3 in-host 无超时（runner 卡住 ⇒ running 永不清 ⇒ 四 phase 停摆）
//   D4 空语料写假日报（写"无新会话" + 记哈希 ⇒ 该日被永久标已处理）
//   低项：last-ingest writesTo 按实际写者标注 / assistantMessages 计数时机

test('C2 ingest D1: prompt 的 ```json 示例是合法 JSON（可 JSON.parse；moodLow 是布尔字面量）', () => {
  const sampleSessions = [
    [],
    [{
      id: 'session-a', cwd: 'D:/dsh',
      messages: [
        { role: 'user', timeMs: inWindow.early, text: '早上的话' },
        { role: 'assistant', timeMs: inWindow.late, text: '晚上的回复' },
      ],
    }],
  ]
  for (const sessions of sampleSessions) {
    const prompt = buildIngestPrompt({ targetDate: TARGET, today: TODAY, userName: '牢大', assistantName: '豆包', sessions })
    const block = /```json\n([\s\S]*?)```/.exec(prompt)
    assert.ok(block, 'prompt 必须含 ```json 示例块')
    // 模型会照抄示例 ⇒ 示例本身必须能 JSON.parse（旧版 risks 后少逗号 + "true | false | null" 会炸）
    const parsed = JSON.parse(block[1])
    assert.equal(typeof parsed.moodLow, 'boolean', 'moodLow 示例必须是 JSON 布尔字面量')
    for (const key of ['summary', 'topics', 'moments', 'preferences', 'corrections', 'actions', 'risks', 'moodLow']) {
      assert.ok(Object.hasOwn(parsed, key), `示例缺字段 ${key}`)
    }
    assert.ok(!prompt.includes('true | false | null'), '示例不再含非法 JSON 写法')
  }
})

test('C2 ingest D1b: userName 含 " / \\ 等 JSON 特殊字符时示例仍合法；默认名渲染不变', () => {
  const trickyNames = ['A"B', 'A\\B', 'A"B\\C', '引号"与\\反斜杠']
  for (const userName of trickyNames) {
    const prompt = buildIngestPrompt({ targetDate: TARGET, today: TODAY, userName, assistantName: '豆包', sessions: [] })
    const block = /```json\n([\s\S]*?)```/.exec(prompt)
    assert.ok(block, `${JSON.stringify(userName)}：prompt 必须有 \`\`\`json 示例块`)
    // 旧实现直接把称呼拼进 "…" ⇒ 前者 Unexpected token / 后者 Bad escaped character
    const parsed = JSON.parse(block[1])
    assert.equal(parsed.preferences[0], `${userName}提到的新偏好/习惯/梗`, '示例内容应还原成原始称呼')
    assert.equal(parsed.corrections[0], `${userName}纠正我的地方`)
  }
  // 默认名无特殊字符 ⇒ 渲染逐字不变，不引入多余反斜杠
  const def = buildIngestPrompt({ targetDate: TARGET, today: TODAY, sessions: [] })
  const defBlock = /```json\n([\s\S]*?)```/.exec(def)
  assert.ok(defBlock, '默认名也必须含 JSON 示例块')
  assert.ok(defBlock[1].includes('"preferences": ["用户提到的新偏好/习惯/梗"]'), '默认名示例逐字不变')
  assert.ok(defBlock[1].includes('"corrections": ["用户纠正我的地方"]'), '默认名示例逐字不变')
  assert.equal(JSON.parse(defBlock[1]).preferences[0], '用户提到的新偏好/习惯/梗')
})

test('C2 ingest D2: phase 会话第二判据——title/titleInput 触发头（cwd 在 dataRoot 外）也排除', async () => {
  const { dir, paths } = setup()
  try {
    const cwdOutside = 'D:/dsh'   // dataRoot 是 mkdtemp，cwd 不在其内 ⇒ 旧实现会当真人会话
    const sessions = [
      {
        header: header('phase-title', { cwd: cwdOutside }),
        lastPromptAt: inWindow.late,
        title: 'Ingest 触发 · 2026-11-29T04:00:00.000Z',
        events: [userEvent(inWindow.late, '标题命中的协议会话')],
      },
      {
        header: header('phase-title-input', { cwd: cwdOutside }),
        lastPromptAt: inWindow.late,
        titleInput: {
          first: { seq: 1, text: '[schedule@助手主对话] Reflect 触发 · 2026-11-29T00:00:00.000Z' },
          count: 1,
        },
        events: [userEvent(inWindow.late, '[schedule@助手主对话] Reflect 触发 · 2026-11-29T00:00:00.000Z')],
      },
      {
        // 冷会话：缓存里没有 title/titleInput ⇒ 读后按窗口内首条真人消息的触发头兜底
        header: header('phase-cold', { cwd: cwdOutside }),
        lastPromptAt: inWindow.late,
        events: [userEvent(inWindow.late, '[schedule@助手主对话] Wiki 触发 · 2026-11-29T00:00:00.000Z')],
      },
      {
        header: header('session-real', { cwd: cwdOutside }),
        lastPromptAt: inWindow.late,
        title: '正常会话',
        events: [userEvent(inWindow.late, '真实对话')],
      },
    ]
    const services = servicesFor(sessions)
    const got = await collectDayConversations({
      services,
      dataRoot: paths.dataRoot,
      windowStartMs: ts('2026-11-28T00:00:00+08:00'),
      windowEndMs: ts('2026-11-29T00:00:00+08:00'),
    })
    assert.deepEqual(got.sessions.map((s) => s.id), ['session-real'], 'cwd 外的 phase 会话一律不进摘要')
    assert.equal(got.stats.skippedPhase, 3, 'title/titleInput/首条消息三种判据各排除一个')
    assert.deepEqual(
      [...services.sessionQuery.calls.read].sort(),
      ['phase-cold', 'session-real'],
      'title/titleInput 命中走零 I/O 排除；只有冷会话需要读后再排除',
    )
  } finally { cleanup(dir) }
})

test('C2 ingest D3: 会话读取有每会话/总预算超时——卡死会话只跳过、不拖住整批', async () => {
  const { dir, paths } = setup()
  try {
    const windowStartMs = ts('2026-11-28T00:00:00+08:00')
    const windowEndMs = ts('2026-11-29T00:00:00+08:00')
    // 每会话超时：hang 永不返回，good 正常
    {
      const sessions = [
        { header: header('hang', { createdAt: windowStartMs }), lastPromptAt: inWindow.early, events: [] },
        { header: header('good', { createdAt: windowStartMs }), lastPromptAt: inWindow.late, events: [userEvent(inWindow.late, '好')] },
      ]
      const sq = makeSessionQuery(sessions)
      sq.readSession = async (id) => {
        if (id === 'hang') return new Promise(() => {})   // 永久挂起
        return { session: sessions.find((s) => s.header.id === id)?.header ?? null, inheritedEventCount: 0, events: sessions.find((s) => s.header.id === id)?.events ?? [] }
      }
      const t0 = Date.now()
      const got = await collectDayConversations({
        services: { sessionQuery: sq, projectionCache: servicesFor(sessions).projectionCache },
        dataRoot: paths.dataRoot,
        windowStartMs, windowEndMs,
        readTimeoutMs: 80,
        totalTimeoutMs: 800,
      })
      assert.ok(Date.now() - t0 < 5_000, '超时到点必须返回，不能等挂起会话')
      assert.deepEqual(got.sessions.map((s) => s.id), ['good'], '卡死会话只跳过，正常会话照常进摘要')
      assert.equal(got.stats.failed, 1)
      assert.equal(got.stats.timedOut, 1)
      assert.equal(got.available, true)
    }
    // 总预算：两个慢会话 ⇒ 到点停止精读，剩余候选如实记 budgetSkipped
    {
      const sessions = [
        { header: header('slow1', { createdAt: windowStartMs }), lastPromptAt: inWindow.early, events: [] },
        { header: header('slow2', { createdAt: windowStartMs }), lastPromptAt: inWindow.early, events: [] },
      ]
      const sq = makeSessionQuery(sessions)
      sq.readSession = async () => { await new Promise((r) => setTimeout(r, 300)); return { events: [] } }
      const t0 = Date.now()
      const got = await collectDayConversations({
        services: { sessionQuery: sq, projectionCache: servicesFor(sessions).projectionCache },
        dataRoot: paths.dataRoot,
        windowStartMs, windowEndMs,
        readTimeoutMs: 1_000,
        totalTimeoutMs: 80,
      })
      assert.ok(Date.now() - t0 < 5_000, '总预算到点必须返回')
      assert.equal(got.stats.failed, 1)
      assert.equal(got.stats.timedOut, 1)
      assert.equal(got.stats.budgetSkipped, 1, '预算耗尽后剩余候选不再精读，如实计数')
    }
    // listSessions 卡死：有超时 ⇒ 抛错交给服务层退避，绝不无限等
    {
      const sq = { listSessions: () => new Promise(() => {}) }
      const t0 = Date.now()
      await assert.rejects(
        () => collectDayConversations({
          services: { sessionQuery: sq },
          dataRoot: paths.dataRoot,
          windowStartMs, windowEndMs,
          listTimeoutMs: 80,
        }),
        /listSessions timeout/,
      )
      assert.ok(Date.now() - t0 < 5_000, 'listSessions 超时必须有界')
    }
  } finally { cleanup(dir) }
})

test('C2 phase D3: in-host runner 卡住 ⇒ 看门狗超时失败、清 running、下一拍可跑（另一 phase 照常）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase-watchdog-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  let gate = true
  try {
    const { bin, marker } = fakeDsh(dir)
    const dispose = mountPhaseService({}, {
      statePath: state, initialTickMs: 10, nodeExe: process.execPath, dshBin: bin,
      // 看门狗用 cfg.inHostTimeoutMs 或 cfg.timeoutMs；测试缩短到 150ms
      timeoutMs: 150,
      list: [
        { phase: 'ingest', cron: '* * * * *', task: 'ingest 任务' },
        { phase: 'reflect', cron: '* * * * *', task: 'reflect 任务' },
      ],
    }, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
      canWrite: () => gate,
      ingestInHostEnabled: () => true,
      runIngestInHost: () => new Promise(() => {}),   // 卡住不返回
      reflectInHostEnabled: () => true,
      runReflectInHost: async () => ({ cycleDate: '2026-11-29' }),
    })
    try {
      const runs = await waitRun(state, 2)
      const ingestRun = runs.find((r) => r.phase === 'ingest')
      const reflectRun = runs.find((r) => r.phase === 'reflect')
      assert.ok(ingestRun, '卡住的 ingest 应有失败审计')
      assert.equal(ingestRun.ok, false)
      assert.equal(ingestRun.inHost, true)
      assert.match(ingestRun.error, /timeout/, '看门狗超时记为失败原因')
      assert.ok(reflectRun, '看门狗清 running 后，下一拍应能起下一个 phase')
      assert.equal(reflectRun.ok, true)
      assert.ok(readPhaseState(state).phases.ingest?.failCount >= 1, '超时要进失败退避')
      assert.ok(!existsSync(join(state, 'phase-current.json')), '超时后清在途记录')
      assert.ok(!existsSync(marker), 'in-host 路径不 spawn headless')
    } finally { gate = false; dispose() }
  } finally { cleanup(dir) }
})

test('C2 ingest D4: 空语料（0 会话）⇒ empty-corpus 跳过、不写假 RAW、不记 state；会话恢复后补跑', async () => {
  const { dir, rawc, state, paths } = setup()
  try {
    const store = makeProactiveStore(proactiveInitial())
    const llm = makeLlm(llmReply())
    const s1 = await runIngestPipeline({
      paths, now: NOW, llmCall: llm,
      services: servicesFor([]),   // listSessions 成功但 0 条
      proactiveStore: store,
    })
    assert.equal(s1.skippedRun, true)
    assert.equal(s1.reason, 'empty-corpus')
    assert.equal(s1.emptyCorpus, true)
    assert.equal(llm.prompts.length, 0, '空语料不烧 token')
    assert.ok(!existsSync(join(rawc, `${TARGET}.md`)), '空语料绝不写"无新会话"假日报')
    assert.ok(!existsSync(join(state, 'ingest-inhost.json')), '空语料不记幂等 state（否则该日被永久标已处理）')
    assert.equal(store.writes.length, 0, '空语料不动 proactive 状态')
    // 会话索引恢复（下一拍）⇒ 同一 targetDate 能补跑
    const s2 = await runIngestPipeline({
      paths, now: NOW, llmCall: makeLlm(llmReply()),
      services: servicesFor(defaultSessions(paths.dataRoot)),
      proactiveStore: store,
    })
    assert.equal(s2.skippedRun, undefined, '会话恢复后能补跑')
    assert.ok(existsSync(join(rawc, `${TARGET}.md`)), '补跑写出真实 RAW')
    assert.ok(existsSync(join(state, 'ingest-inhost.json')), '补跑成功后才记幂等 state')
  } finally { cleanup(dir) }
})

test('C2 ingest 低项: last-ingest.writesTo 按实际 proactive 写者标注（domain 不声称写 proactive.json）', async () => {
  // domain 单写者可用：只写 domain，writesTo 不得声称写 proactive.json
  {
    const { dir, state, paths } = setup()
    try {
      await runIngestPipeline({
        paths, now: NOW, llmCall: makeLlm(llmReply()),
        services: servicesFor(defaultSessions(paths.dataRoot)),
        proactiveStore: makeProactiveStore(proactiveInitial()),
      })
      const last = JSON.parse(readFileSync(join(state, 'last-ingest.json'), 'utf8'))
      assert.ok(last.writesTo.some((x) => x.includes('domain')), JSON.stringify(last.writesTo))
      assert.ok(!last.writesTo.some((x) => x.includes('proactive.json')), 'domain 轨不写文件，不得声称')
    } finally { cleanup(dir) }
  }
  // 无注入 store ⇒ 文件镜像轨：确实写 proactive.json，writesTo 如实标注
  {
    const { dir, state, paths } = setup()
    try {
      await runIngestPipeline({
        paths, now: NOW, llmCall: makeLlm(llmReply()),
        services: servicesFor(defaultSessions(paths.dataRoot)),
      })
      const last = JSON.parse(readFileSync(join(state, 'last-ingest.json'), 'utf8'))
      assert.ok(last.writesTo.some((x) => x.includes('proactive.json')), JSON.stringify(last.writesTo))
      assert.ok(existsSync(join(state, 'proactive.json')), '文件轨确实写了 proactive.json')
    } finally { cleanup(dir) }
  }
})

test('C2 ingest 低项: 无真人的会话被丢弃时不计 assistantMessages（统计在判定之后）', async () => {
  const { dir, paths } = setup()
  try {
    const sessions = [{
      header: header('injected-only', { createdAt: inWindow.early }),
      lastPromptAt: inWindow.early,
      events: [
        userEvent(ts('2026-11-28T09:00:00+08:00'), '系统注入', 'runtime-context'),
        assistantEvent(ts('2026-11-28T09:01:00+08:00'), '回复一'),
        assistantEvent(ts('2026-11-28T09:02:00+08:00'), '回复二'),
      ],
    }]
    const got = await collectDayConversations({
      services: servicesFor(sessions),
      dataRoot: paths.dataRoot,
      windowStartMs: ts('2026-11-28T00:00:00+08:00'),
      windowEndMs: ts('2026-11-29T00:00:00+08:00'),
    })
    assert.equal(got.sessions.length, 0)
    assert.equal(got.stats.skippedNoHuman, 1)
    assert.equal(got.stats.assistantMessages, 0, '被丢弃会话里的助手消息不该计数')
    assert.equal(got.stats.humanMessages, 0)
  } finally { cleanup(dir) }
})
