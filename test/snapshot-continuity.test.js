/**
 * PR1-d 死代码清理（施工单 `docs/PR1-v2.2-住相修复施工单.md` §3.d）——行为/观测测试。
 *
 * 本文件覆盖：
 * 1. `similarity2gram`：去标点 + 去高频虚词后的 2-gram Jaccard
 *    （同文本=1 / 完全无关=0 / 停用词不影响判定 / 标点被剔除 / 空输入=0），
 *    以及旧 `similarity`（字符 Jaccard）导出保留；
 * 2. B-reuse 不再拼接「(轮 N)」：连续 3 轮都逐字等于上轮原文；`lastSnapshot` 为空时
 *    `text: null`（不是中性句）、`tokens` 为 0；
 * 3. continuity 基于 **prevSnapshot** 而非自身：两轮不同文本时 `continuity_sim` 等于
 *    `similarity2gram(上轮, 本轮)`、不恒为 1，且只出现在 metrics/log，不告警；
 * 4. 兜底轮（`fallback_used: true`）与 B-reuse 轮**不写** `continuity_sim` 字段。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ModeTracker, generateSnapshot } from '../lib/snapshot/generator.js'
import { similarity, similarity2gram, tokenEstimate } from '../lib/snapshot/instrumental.js'
import { mount as mountSnapshot } from '../lib/snapshot/index.js'

const CFG = {
  model: { provider: 'minimax-cn', model: 'MiniMax-M3' },
  maxTokens: 160,
  temperature: 0.7,
  timeoutMs: 90000,
  maxAttempts: 2,
}

/** 两轮不同的合法住相（第一人称 / 中文 / 30-150 token / 无工具理性词 / 无第二人称） */
const TEXT_A = '我看着他赶进度，代码改得很急，桌上的灯一直亮到深夜。他把白天的争执先搁下，只留一句先跑通再说，我听得出来那里面还有没散完的火气。'
const TEXT_B = '我看着他赶进度，代码改到一半又停住，像是被什么绊了一下。他没有再提白天的争执，只说等这版跑通再谈，我心里那点紧跟着松了松。'

const EMPTY_STREAM = [{ type: 'finish', reason: { kind: 'stop' } }]
const textStream = (text) => [
  { type: 'block-start', blockType: 'text' },
  { type: 'finish', reason: { kind: 'stop' } },
  { type: 'text-delta', text },
]

// ─────────────────── 1. similarity2gram 单元 ───────────────────

test('PR1-d similarity2gram：同文本=1，完全无关=0，空输入=0', () => {
  const sentence = '我看到他赶进度，代码改得很急，桌上的灯一直亮到深夜。'
  assert.equal(similarity2gram(sentence, sentence), 1)
  assert.equal(similarity2gram('我看到他赶进度', '养猫铲屎遛狗晒太阳'), 0)
  assert.equal(similarity2gram('', sentence), 0)
  assert.equal(similarity2gram(null, sentence), 0)
  assert.equal(similarity2gram(undefined, undefined), 0)
})

test('PR1-d similarity2gram：停用词不影响判定（只共享虚词 ⇒ 0）', () => {
  // 两句话共享「我/真/的/很/了/他/们/都/是」里的虚词，但剔除后没有共享 2-gram
  assert.equal(similarity2gram('我真的很累了', '他们都是坏蛋'), 0)
  // 插入/去掉虚词不改变判定（归一化后都是「看赶进度」）
  assert.equal(
    similarity2gram('我看到他赶进度', '我看到他赶进度的'),
    1,
  )
})

test('PR1-d similarity2gram：标点与符号一律剔除（不影响同一文本的相似度）', () => {
  assert.equal(similarity2gram('我看着他赶进度。', '我看着他赶进度！'), 1)
  assert.equal(
    similarity2gram('我看着他赶进度，代码改得很急。', '我看着他赶进度!!!代码改得很急……'),
    1,
  )
  // 英文/数字/符号不参与 2-gram：只剩汉字部分
  assert.equal(similarity2gram('我看着他赶进度abc123', '我看着他赶进度xyz!!!'), 1)
})

test('PR1-d similarity2gram：旧 similarity（字符 Jaccard）导出保留', () => {
  assert.equal(typeof similarity, 'function')
  assert.equal(similarity('我看着他', '我看着他'), 1)
  assert.equal(similarity('abc', 'xyz'), 0)
})

// ─────────────────── 2. B-reuse 去后缀 ───────────────────

test('PR1-d B-reuse：连续 3 轮不产生「(轮 N)」后缀，text 逐字等于上轮原文', async () => {
  const ctx = {
    llm: { stream: () => { throw new Error('B-reuse 轮不得调用模型') } },
  }
  const tracker = new ModeTracker()

  for (let i = 1; i <= 3; i++) {
    // 每轮显式回到 B 模式：recordSuccess() 在复用完即切回 A 是既有语义（B→A 一次成功即恢复），
    // 这里要测的是「连续走 B-reuse 分支」时文本不叠罗汉，所以每轮复位模式、轮次号继续累加。
    tracker.mode = 'B'          // nextTurn() ⇒ 1/2/3，都不是 5 的倍数 ⇒ 复用分支
    const result = await generateSnapshot(ctx, CFG, {
      inputs: { current_message: `第${i}轮` }, tracker, lastSnapshot: TEXT_A,
    })
    assert.equal(result.mode, 'B-reuse')
    assert.equal(result.text, TEXT_A, `第${i}轮不得拼接后缀: ${result.text}`)
    assert.ok(!/\(轮 \d+\)/.test(result.text), `第${i}轮出现「(轮 N)」后缀`)
    assert.equal(result.tokens, tokenEstimate(TEXT_A))
    assert.equal(result.turnCounter, i, '轮次号只作为观测字段带出')
  }
})

test('PR1-d B-reuse：lastSnapshot 为空 ⇒ text: null（不是中性句），tokens=0', async () => {
  const ctx = {
    llm: { stream: () => { throw new Error('B-reuse 轮不得调用模型') } },
  }
  const tracker = new ModeTracker()
  tracker.mode = 'B'

  const result = await generateSnapshot(ctx, CFG, {
    inputs: { current_message: '嗯' }, tracker, lastSnapshot: null,
  })
  assert.equal(result.mode, 'B-reuse')
  assert.equal(result.text, null)
  assert.equal(result.tokens, 0, 'tokenEstimate(null) 必须是 0，metrics 不会炸')
  assert.equal(result.usage, null)
  assert.deepEqual(result.blockTypes, [])
  assert.equal(result.finishReason, null)
})

// ─────────────────── 3/4. 接线：continuity_sim 只写不读 ───────────────────

function readJsonl(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
}

async function waitUntil(pred, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

function makeHarness(responses) {
  const tmp = mkdtempSync(join(tmpdir(), 'snapshot-continuity-'))
  const metricsDir = join(tmp, 'metrics')
  const logFile = join(tmp, 'doubao-memory.log')
  const rawDir = join(tmp, 'raw')
  mkdirSync(rawDir, { recursive: true })

  let call = 0
  const handlers = new Map()
  const scope = {
    llm: {
      stream: () => {
        const seq = responses[Math.min(call, responses.length - 1)] ?? []
        call += 1
        return (async function* () {
          for (const chunk of seq) yield chunk
        })()
      },
    },
    effect: (fn) => { fn() },
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    systemPrompt: { section: () => {} },
  }

  mountSnapshot(scope, { ...CFG, enabled: true, dedupe: true }, {
    vault: tmp, metrics: metricsDir, log: logFile, raw: rawDir, state: join(tmp, 'state'),
  })

  const agent = { id: 'agent-continuity', session: { header: {} } }

  async function round(message) {
    const before = readJsonl(logFile).filter((l) => l.event === 'generated').length
    await handlers.get('agent/pre-step')[0](
      {
        agent,
        step: 1,
        messages: [{ role: 'user', content: [{ type: 'text', text: message }], source: { kind: 'user' } }],
      },
      async () => ({}),
    )
    await handlers.get('agent/status')[0]({ status: 'idle', agent })

    const ok = await waitUntil(
      () => readJsonl(logFile).filter((l) => l.event === 'generated').length > before,
    )
    assert.ok(ok, `没等到第 ${before + 1} 条 generated 日志`)
    const generated = readJsonl(logFile)
      .filter((l) => l.event === 'generated')
      .at(-1)
    const date = generated.at.slice(0, 10)
    const rec = readJsonl(join(metricsDir, `${date}.jsonl`))
      .filter((r) => r.session_id === agent.id)
      .at(-1)
    assert.ok(rec, 'metrics 里应有一条本会话记录')
    return { generated, rec }
  }

  return {
    round,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

test('PR1-d continuity：基于 prevSnapshot（prev≠cur ⇒ 不恒为 1），只写 metrics/log', async () => {
  const harness = makeHarness([textStream(TEXT_A), textStream(TEXT_B)])
  try {
    const first = await harness.round('第一轮的消息')
    // 首轮没有上轮住相 ⇒ 不算相似度
    assert.equal('continuity_sim' in first.rec, false, '首轮不该有 continuity_sim')
    assert.equal(first.generated.continuitySim, null)

    const second = await harness.round('第二轮的消息')
    const expected = similarity2gram(TEXT_A, TEXT_B)
    // 若实现仍拿 st.snapshot（已覆写成本轮）自比，这里会是 1.0 —— 断言必须抓到
    assert.notEqual(expected, 1)
    assert.ok(expected > 0 && expected < 1, `构造的两轮文本应有部分重合: ${expected}`)
    assert.equal(second.rec.continuity_sim, expected)
    assert.equal(second.generated.continuitySim, expected, '相似度只写日志，不告警')
    // 只记录、不决策：不得把 continuity 塞进 warnings，也不得影响模式
    assert.ok(!second.rec.warnings.some((w) => /continuity/i.test(w)), `不应告警: ${second.rec.warnings}`)
    assert.equal(second.rec.mode, 'A')
    assert.equal(second.rec.fallback_used, false)
  } finally {
    harness.cleanup()
  }
})

test('PR1-d 兜底 / B-reuse 轮不写 continuity_sim 字段', async () => {
  const responses = [
    textStream(TEXT_A),   // 第 1 轮：成功
    EMPTY_STREAM,         // 2-4 轮：连续兜底（第 4 轮起 tracker 进入模式 B）
    EMPTY_STREAM,         // 第 5 轮：B 模式演化轮（turnCounter=5），仍失败
  ]
  const harness = makeHarness(responses)
  try {
    await harness.round('第一轮的消息')

    // 兜底轮（上轮住相非空，旧实现会把相似度推到 1.0）
    const fallback = await harness.round('第二轮的消息')
    assert.equal(fallback.rec.fallback_used, true)
    assert.equal(fallback.generated.fallback, true)
    assert.equal(fallback.rec.mode, 'A')
    assert.equal('continuity_sim' in fallback.rec, false, '兜底轮不得写 continuity_sim')
    assert.equal(fallback.generated.continuitySim, null)

    // 继续失败到进入模式 B（第 3、4 轮），第 5 轮是 B 模式演化轮（仍失败）
    await harness.round('第三轮的消息')
    await harness.round('第四轮的消息')
    await harness.round('第五轮的消息')

    // 第 6 轮：turnCounter=6 ⇒ 6 % 5 !== 0 ⇒ B-reuse
    const reuse = await harness.round('第六轮的消息')
    assert.equal(reuse.rec.mode, 'B-reuse')
    assert.equal('continuity_sim' in reuse.rec, false, 'B-reuse 轮不得写 continuity_sim')
    assert.equal(reuse.generated.continuitySim, null)
    // 轮次号只进日志；住相文本不得再带「(轮 N)」后缀
    assert.equal(reuse.rec.tokens_estimate, tokenEstimate(TEXT_A))
    assert.equal(reuse.generated.text, TEXT_A)
    assert.ok(!/\(轮 \d+\)/.test(reuse.generated.text), `B-reuse 文本出现后缀: ${reuse.generated.text}`)
    assert.equal(reuse.generated.bReuseTurn, 6)
  } finally {
    harness.cleanup()
  }
})
