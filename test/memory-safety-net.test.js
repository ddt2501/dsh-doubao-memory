/**
 * 每日 RAW 事实安全网单测（2026-11-28 接线）。
 *
 * 覆盖用户要求的全部分支：
 *   1. 首次跑：扫 RAW/conversations/*.md → 聚焦抽取 → 入库，并写去重状态；
 *   2. 重复跑：已处理日期跳过（不调 LLM、不重复插）；
 *   3. 新增日期继续处理；RAW 被 ingest "当日覆盖"重写 ⇒ 内容级重抽（不丢新事实）；
 *   4. 单文件失败不中断整次运行、不标记 ⇒ 下次重试；
 *   5. `factMemory.dailySafetyNet=false` ⇒ 不跑（不建库、不调 LLM）；
 *   6. mount catch-up 非阻塞跑一次；
 *   7. upsert 幂等（同值不重复插，只 skip）；
 *   8. ingest 成功退出的确定性触发点（`fireIngestDone`：仅 ingest + code 0、
 *      非阻塞、钩子抛错只记日志）。
 *
 * LLM 一律 mock（真抽事实要花钱）；SQLite 用真库（临时目录）。
 * 跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runSafetyNet, mountDailySafetyNet } from '../lib/memory/safety-net.js'
import { fireIngestDone } from '../lib/phases/service.js'
import { openMemoryStore } from '../lib/memory/store.js'

// ── 夹具 ─────────────────────────────────────────────────────────────

/**
 * 每天一个互不相同的事实（predicate/object 都带序号 ⇒ 各日期互不干扰，
 * 断言"入库条数"才有意义；同 predicate 不同 object 会走 supersede，不是本套件的重点）。
 */
function fixture(n) {
  const quote = `我的飞书 open_id 是 ou_sn_${n}，记一下`
  return {
    quote,
    line: `- 他说：${quote}`,
    predicate: `open_id_${n}`,
    object: `ou_sn_${n}`,
  }
}

/** 一条合格事实的 LLM JSON 回复（quote 必须是 RAW 原文里的逐字片段） */
const replyFor = (f) => JSON.stringify({
  memories: [{ subject: '用户', predicate: f.predicate, object: f.object, type: 'fact', quote: f.quote, confidence: 0.9 }],
})

/** 按 prompt 里出现的原话挑 fixture 回包（多文件测试用） */
function responderFor(fixtures, fallback = fixtures[0]) {
  return (n, prompt) => replyFor(fixtures.find((f) => prompt.includes(f.quote)) ?? fallback)
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'safety-net-'))
  const rawDir = join(dir, 'RAW', 'conversations')
  mkdirSync(rawDir, { recursive: true })
  const paths = {
    raw: join(dir, 'RAW'),
    rawConversations: rawDir,
    state: join(dir, 'state'),
    memoryDb: join(dir, 'RUNTIME', 'memory', 'memory.db'),
  }
  return { dir, paths, rawDir }
}

function writeRaw(paths, date, lines) {
  const body = `# ${date}\n\n## 用户提到的新偏好/习惯/梗\n${lines.join('\n')}\n`
  writeFileSync(join(paths.rawConversations, `${date}.md`), body, 'utf8')
  return body
}

/** mock llmCall：记录 prompt，按 responder 回包 */
function makeLlm(responder) {
  const prompts = []
  const fn = async (prompt) => {
    prompts.push(prompt)
    return typeof responder === 'function' ? responder(prompts.length, prompt) : responder
  }
  fn.prompts = prompts
  return fn
}

/** 另开连接读库（安全网自己开/关连接，避免测试依赖其内部句柄） */
function readRows(paths) {
  const store = openMemoryStore(paths.memoryDb)
  try { return store.list() } finally { store.close() }
}

function readState(paths) {
  return JSON.parse(readFileSync(join(paths.state, 'fact-safety-net.json'), 'utf8'))
}

/** scope 双打：真 llm.stream 形状，块优先 */
function makeScope(reply) {
  const state = { calls: 0 }
  return {
    state,
    llm: {
      stream() {
        state.calls++
        return (async function* () {
          yield { type: 'block-end', block: { type: 'text', text: reply } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
}

async function waitFor(fn, timeoutMs = 3000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return fn()
}

const cleanup = (d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }

// ── 1. 首次跑：抽取入库 + 状态 ────────────────────────────────────────

test('safety-net: 首次跑处理未处理 RAW → 抽取入库并写去重状态', async () => {
  const { dir, paths } = setup()
  try {
    const f1 = fixture(1)
    writeRaw(paths, '2026-11-27', [f1.line])
    const llm = makeLlm(replyFor(f1))
    const summary = await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-28T06:00:00Z') })

    assert.deepEqual(summary.processed, ['2026-11-27'])
    assert.equal(summary.inserted, 1)
    assert.equal(summary.skipped, 0)
    assert.equal(summary.failed.length, 0)
    assert.equal(llm.prompts.length, 1)
    assert.ok(llm.prompts[0].includes(f1.quote), '抽取 prompt 应含 RAW 原文')

    const rows = readRows(paths)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].predicate, f1.predicate)
    assert.equal(rows[0].object, f1.object)
    assert.equal(rows[0].source_ref, 'RAW/conversations/2026-11-27')
    assert.equal(rows[0].quote, f1.quote)

    const st = readState(paths)
    assert.deepEqual(st.processedDates, ['2026-11-27'])
    assert.equal(st.lastProcessedDate, '2026-11-27')
    assert.equal(typeof st.hashes['2026-11-27'], 'string', '应记内容哈希（供覆盖重写检测）')
  } finally { cleanup(dir) }
})

// ── 2. 重复跑：跳过已处理（不调 LLM / 不重复插）──────────────────────

test('safety-net: 重复跑跳过已处理日期（不调 LLM、不重复插）', async () => {
  const { dir, paths } = setup()
  try {
    const f1 = fixture(1)
    writeRaw(paths, '2026-11-27', [f1.line])
    const llm = makeLlm(replyFor(f1))
    await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-28T06:00:00Z') })
    const second = await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-28T07:00:00Z') })

    assert.deepEqual(second.processed, [])
    assert.equal(llm.prompts.length, 1, '已处理日期不该再调 LLM')
    assert.equal(readRows(paths).length, 1, '不该重复插')
  } finally { cleanup(dir) }
})

// ── 3. 新增日期续处理 + 覆盖重写内容级重抽 ───────────────────────────

test('safety-net: 新增日期续处理；RAW 被 ingest 覆盖重写 ⇒ 重抽新事实', async () => {
  const { dir, paths } = setup()
  try {
    const f1 = fixture(1)
    const f2 = fixture(2)
    writeRaw(paths, '2026-11-27', [f1.line])
    const llm = makeLlm(responderFor([f1, f2]))
    const first = await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-28T06:00:00Z') })
    assert.deepEqual(first.processed, ['2026-11-27'])

    // 新增一天
    writeRaw(paths, '2026-11-28', [f2.line])
    const second = await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-29T06:00:00Z') })
    assert.deepEqual(second.processed, ['2026-11-28'])
    assert.equal(second.inserted, 1)
    assert.equal(readRows(paths).length, 2)

    // ingest 补偿重跑 ⇒ 同一日期文件被重写（内容变了、含新事实）
    const REWRITE = '我的微信号是 wx_sn_1'
    const wx = { quote: REWRITE, predicate: '微信', object: 'wx_sn_1' }
    writeRaw(paths, '2026-11-28', [`- 他说：${REWRITE}`])
    const third = await runSafetyNet({
      paths,
      llmCall: makeLlm(responderFor([wx])),
      now: new Date('2026-11-29T07:00:00Z'),
    })
    assert.deepEqual(third.processed, ['2026-11-28'], '内容变过的日期应重新处理')
    assert.equal(third.reprocessed, 1)
    assert.equal(third.inserted, 1)
    const rows = readRows(paths)
    assert.equal(rows.length, 3)
    assert.ok(rows.some((r) => r.predicate === '微信' && r.object === 'wx_sn_1'), '新内容的事实应入库')
  } finally { cleanup(dir) }
})

// ── 4. 单文件失败不中断、不标记、下次重试 ────────────────────────────

test('safety-net: 单文件抽取失败不中断整次运行；失败日期下次重试', async () => {
  const { dir, paths } = setup()
  try {
    const f1 = fixture(1)
    const f2 = fixture(2)
    writeRaw(paths, '2026-11-26', [f1.line])
    writeRaw(paths, '2026-11-27', [f2.line])
    let calls = 0
    const flaky = async (prompt) => {
      calls++
      if (calls === 1) throw new Error('mock llm: 429 quota exceeded')
      const f = prompt.includes(f2.quote) ? f2 : f1
      return replyFor(f)
    }
    const summary = await runSafetyNet({ paths, llmCall: flaky, now: new Date('2026-11-28T06:00:00Z') })

    // 新日期先处理（11-27 失败）⇒ 11-26 仍应成功，整次运行不中断
    assert.deepEqual(summary.processed, ['2026-11-26'])
    assert.equal(summary.failed.length, 1)
    assert.equal(summary.failed[0].date, '2026-11-27')
    assert.match(summary.failed[0].reason, /429/)
    assert.equal(readRows(paths).length, 1)
    const st = readState(paths)
    assert.deepEqual(st.processedDates, ['2026-11-26'], '失败日期不该被标记已处理')

    // 下次运行：失败日期重试并成功
    const retry = await runSafetyNet({ paths, llmCall: flaky, now: new Date('2026-11-28T08:00:00Z') })
    assert.deepEqual(retry.processed, ['2026-11-27'])
    assert.equal(retry.failed.length, 0)
    assert.equal(readRows(paths).length, 2)
  } finally { cleanup(dir) }
})

// ── 5. upsert 幂等：同值不重复插 ─────────────────────────────────────

test('safety-net: 同值事实重抽走 upsert skip（不重复入库）', async () => {
  const { dir, paths } = setup()
  try {
    const f1 = fixture(1)
    writeRaw(paths, '2026-11-27', [f1.line])
    const llm = makeLlm(replyFor(f1))
    await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-28T06:00:00Z') })
    assert.equal(readRows(paths).length, 1)

    // 改写文件（内容哈希变 ⇒ 会重抽），但事实同值 ⇒ upsert skip
    writeRaw(paths, '2026-11-27', [f1.line, '- 当天还聊了别的（无新事实）'])
    const again = await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-28T07:00:00Z') })
    assert.deepEqual(again.processed, ['2026-11-27'])
    assert.equal(again.reprocessed, 1)
    assert.equal(again.inserted, 0, '同值不该新插')
    assert.equal(again.skipped, 1, '同值应计 skip')
    assert.equal(readRows(paths).length, 1)
  } finally { cleanup(dir) }
})

// ── 6. 无 RAW 目录：安静跳过，不报错 ─────────────────────────────────

test('safety-net: 没有 RAW 目录（新实例）安静跳过，不调 LLM', async () => {
  const { dir, paths } = setup()
  try {
    rmSync(paths.rawConversations, { recursive: true, force: true })
    const llm = makeLlm(replyFor(fixture(1)))
    const summary = await runSafetyNet({ paths, llmCall: llm })
    assert.deepEqual(summary.processed, [])
    assert.equal(summary.failed.length, 0)
    assert.equal(llm.prompts.length, 0)
    assert.ok(!existsSync(paths.memoryDb), '没有待处理文件不该建库')
  } finally { cleanup(dir) }
})

// ── 7. 新日期优先 + 单次上限（长期关机后不会一次性烧几百次）──────────

test('safety-net: 待处理积压时新日期优先，单次最多 maxFiles 个', async () => {
  const { dir, paths } = setup()
  try {
    const f1 = fixture(1)
    const f2 = fixture(2)
    const f3 = fixture(3)
    writeRaw(paths, '2026-11-24', [f1.line])
    writeRaw(paths, '2026-11-25', [f2.line])
    writeRaw(paths, '2026-11-26', [f3.line])
    const llm = makeLlm(responderFor([f1, f2, f3]))
    const first = await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-28T06:00:00Z'), maxFiles: 2 })
    assert.deepEqual(first.processed, ['2026-11-26', '2026-11-25'], '新日期优先')
    assert.equal(first.pending, 1)
    assert.equal(readRows(paths).length, 2)

    const second = await runSafetyNet({ paths, llmCall: llm, now: new Date('2026-11-28T07:00:00Z'), maxFiles: 2 })
    assert.deepEqual(second.processed, ['2026-11-24'])
    assert.equal(second.pending, 0)
    assert.equal(readRows(paths).length, 3)
  } finally { cleanup(dir) }
})

// ── 8. 开关 dailySafetyNet=false ⇒ 不跑（不建库、不调 LLM）────────────

test('safety-net: dailySafetyNet=false ⇒ run() 不跑（不建库、不调 LLM）', async () => {
  const { dir, paths } = setup()
  const events = []
  const scope = makeScope(replyFor(fixture(1)))
  const hook = mountDailySafetyNet(scope, {
    paths,
    statePath: paths.state,
    isEnabled: () => false,
    getModel: () => ({ provider: 'p', model: 'm' }),
    log: (event, data) => events.push({ event, ...data }),
    catchUpDelayMs: 60_000,   // 测试只手动 run，不等 catch-up
  })
  try {
    writeRaw(paths, '2026-11-27', [fixture(1).line])
    const summary = await hook.run('ingest')
    assert.equal(summary, null)
    assert.equal(scope.state.calls, 0, '关掉安全网不该调 LLM')
    assert.ok(!existsSync(paths.memoryDb), '关掉安全网不该建库')
    assert.ok(events.some((e) => e.event === 'fact-safety-net-skip' && e.reason === 'disabled'))
  } finally { hook.dispose(); cleanup(dir) }
})

// ── 9. mount catch-up：非阻塞跑一次（补关机期间漏掉的 RAW）────────────

test('safety-net: mount 时 catch-up 非阻塞跑一次（含 llm 模型链调用）', async () => {
  const { dir, paths } = setup()
  const f1 = fixture(1)
  writeRaw(paths, '2026-11-27', [f1.line])
  const events = []
  const scope = makeScope(replyFor(f1))
  const hook = mountDailySafetyNet(scope, {
    paths,
    statePath: paths.state,
    isEnabled: () => true,
    getModel: () => ({ provider: 'p', model: 'm' }),
    log: (event, data) => events.push({ event, ...data }),
    catchUpDelayMs: 10,
  })
  try {
    assert.ok(await waitFor(() => events.some((e) => e.event === 'fact-safety-net-run' && e.trigger === 'mount')),
      'mount 后应自动 catch-up 一次')
    assert.equal(scope.state.calls, 1)
    const rows = readRows(paths)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].object, f1.object)
  } finally { hook.dispose(); cleanup(dir) }
})

// ── 10. 确定性触发点：ingest 成功退出才触发，非阻塞、异常只记日志 ──────

test('trigger: fireIngestDone 仅 ingest+code0 触发；非阻塞；钩子异常只记日志', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'safety-net-trigger-'))
  const logPath = join(dir, 'test.log')
  try {
    const calls = []
    const hooks = { onIngestDone: (info) => { calls.push(info); return Promise.resolve() } }

    assert.equal(fireIngestDone(hooks, { phase: 'wiki' }, 0, logPath), false, '非 ingest 不触发')
    assert.equal(fireIngestDone(hooks, { phase: 'ingest' }, 1, logPath), false, '失败（code!=0）不触发')
    assert.equal(calls.length, 0)

    assert.equal(fireIngestDone(hooks, { phase: 'ingest' }, 0, logPath), true)
    assert.equal(calls.length, 0, '非阻塞：微任务前不应已同步执行')
    await new Promise((r) => setImmediate(r))
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], { phase: 'ingest', code: 0 })

    // 钩子抛错 ⇒ 不冒泡、落日志（phase 调度不受影响）
    const failing = { onIngestDone: async () => { throw new Error('safety net boom') } }
    assert.equal(fireIngestDone(failing, { phase: 'ingest' }, 0, logPath), true)
    assert.ok(await waitFor(() => {
      if (!existsSync(logPath)) return false
      return readFileSync(logPath, 'utf8').includes('fact-safety-net-ingest')
    }), '钩子异常应落日志')
  } finally { cleanup(dir) }
})
