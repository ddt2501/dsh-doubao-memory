/**
 * PR1-a 空响应埋点（施工单 `docs/PR1-v2.2-住相修复施工单.md` §3.a）——**纯观测，行为零变化**。
 *
 * 背景：17.9% 的住相走路兜底，其中 ~70% 是 `empty_response`。假设是
 * "reasoning token 吃光 maxTokens:160" 或 "provider 空响应"。不动任何预算/重试/prompt
 * 的前提下，先把"看得见"补上：`usage` / `blockTypes` / `finishReason`。
 *
 * 本文件覆盖：
 * 1. `callLLM` 收集 usage（多 chunk 逐字段合并、**保留适配器原键名**）/ blockTypes（顺序、封顶 16）/
 *    finishReason（'stop' / 'error' / 'aborted' / 无 finish ⇒ null），`text`/`ms`/`failure` 语义不变；
 * 2. `onChunks` 门控**没被放宽**：可识别 chunk 一个都不进兜底分支（0 次），
 *    兜底分支仍是 `chunks.length + blocks.length <= 3`；
 * 3. `generateSnapshot` 三个观测字段透传；多模型/多重试时取**最后一次实际调用**的值；
 *    B-reuse 与兜底路径返回 `usage:null, blockTypes:[], finishReason:null`；
 * 4. `snapshot/index.js` 的 `generated` 日志与 `store.record()` 真的带上了这三个观测字段，
 *    且 metrics **没有**新增任何分数型字段。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { callLLM } from '../lib/core/llm.js'
import { ModeTracker, generateSnapshot } from '../lib/snapshot/generator.js'
import { mount as mountSnapshot } from '../lib/snapshot/index.js'

const CFG = {
  model: { provider: 'minimax-cn', model: 'MiniMax-M3' },
  maxTokens: 160,
  temperature: 0.7,
  timeoutMs: 90000,
  maxAttempts: 2,
}

/** 一次能过 validate 的合法住相（第一人称 / 中文 / 30-150 token / 无工具理性词 / 无第二人称） */
const GOOD_TEXT = '我看到他在赶进度，话很短，要的是直接给方案，不用我铺垫。他今天像是在等一个确定的答复，我把手里的事先放下。'

/**
 * 造一个只为 `ctx.llm.stream` 服务的假 ctx。
 * 每次调用按顺序取下一个 chunk 序列（最后一个会重复使用）。
 */
function mockCtx(...seqs) {
  let i = 0
  const calls = []
  return {
    calls,
    llm: {
      stream: (req) => {
        calls.push(req)
        const seq = seqs[Math.min(i, seqs.length - 1)] ?? []
        i++
        return (async function* () {
          for (const chunk of seq) yield chunk
        })()
      },
    },
  }
}

function emptyStream() {
  // 只发 finish(stop)、一个 delta 都没有 ⇒ callLLM.text === '' ⇒ empty_response
  return [{ type: 'finish', reason: { kind: 'stop' } }]
}

// ─────────────────── 1. callLLM 的观测字段 ───────────────────

test('PR1-a callLLM：block-start / usage / finish 被收集，text 与旧语义一致', async () => {
  const seq = [
    { type: 'block-start', blockType: 'text' },
    { type: 'usage', usage: { inputTokens: 120, outputTokens: 30, reasoningTokens: 12, totalTokens: 162 } },
    { type: 'finish', reason: { kind: 'stop' } },
    { type: 'text-delta', text: '我看到他在赶进度。' },
  ]
  const res = await callLLM(mockCtx(seq), CFG, 'sys', 'user', 1000)

  // text / ms / failure 语义不变
  assert.equal(res.text, '我看到他在赶进度。')
  assert.equal(res.failure, null)
  assert.equal(typeof res.ms, 'number')

  // 新增观测字段
  assert.deepEqual(res.usage, { inputTokens: 120, outputTokens: 30, reasoningTokens: 12, totalTokens: 162 })
  assert.deepEqual(res.blockTypes, ['text'])
  assert.equal(res.finishReason, 'stop')
})

test('PR1-a callLLM：usage 逐字段合并、保留适配器原键名（不归一化）', async () => {
  const seq = [
    // 适配器自家键名（thinkingTokens / output_tokens）必须原样保留
    { type: 'usage', usage: { output_tokens: 30, thinkingTokens: 12 } },
    // 后到的只覆盖它自己带的字段
    { type: 'usage', usage: { output_tokens: 35, cacheReadInputTokens: 88 } },
    { type: 'text-delta', text: '我听见他松了一口气。' },
  ]
  const res = await callLLM(mockCtx(seq), CFG, 'sys', 'user', 1000)

  assert.deepEqual(res.usage, {
    output_tokens: 35,              // 被后到的覆盖
    thinkingTokens: 12,             // 前一个 chunk 的字段保留
    cacheReadInputTokens: 88,
  })
  assert.equal(res.text, '我听见他松了一口气。')
})

test('PR1-a callLLM：无 usage / 无 block-start / 无 finish ⇒ null / [] / null', async () => {
  const res = await callLLM(mockCtx([{ type: 'text-delta', text: '我看着他。' }]), CFG, 'sys', 'user', 1000)
  assert.equal(res.text, '我看着他。')
  assert.equal(res.usage, null)
  assert.deepEqual(res.blockTypes, [])
  assert.equal(res.finishReason, null)
})

test('PR1-a callLLM：失败路径 finishReason 保留 error / aborted，failure 详情不丢', async () => {
  const aborted = await callLLM(
    mockCtx([{ type: 'finish', reason: { kind: 'aborted' } }]), CFG, 'sys', 'user', 1000,
  )
  assert.equal(aborted.text, null)
  assert.equal(aborted.failure, 'aborted')
  assert.equal(aborted.finishReason, 'aborted')

  const errored = await callLLM(
    mockCtx([{ type: 'finish', reason: { kind: 'error', failure: { message: '429 已达到 Token Plan 用量上限' } } }]),
    CFG, 'sys', 'user', 1000,
  )
  assert.equal(errored.text, null)
  assert.equal(errored.failure, 'error: 429 已达到 Token Plan 用量上限')
  assert.equal(errored.finishReason, 'error')
})

test('PR1-a callLLM：blockTypes 按出现顺序、封顶 16 个', async () => {
  const seq = [
    { type: 'block-start', blockType: 'thinking' },
    { type: 'block-start', blockType: 'text' },
    ...Array.from({ length: 20 }, () => ({ type: 'block-start', blockType: 'thinking' })),
    { type: 'text-delta', text: '我把呼吸放慢。' },
  ]
  const res = await callLLM(mockCtx(seq), CFG, 'sys', 'user', 1000)
  assert.equal(res.blockTypes.length, 16)
  assert.deepEqual(res.blockTypes.slice(0, 2), ['thinking', 'text'])
})

// ─────────────────── 2. onChunks 门控没被放宽 ───────────────────

test('PR1-a onChunks：可识别 chunk 不进兜底分支（10 个 ⇒ 0 次回调）', async () => {
  let calls = 0
  const seq = Array.from({ length: 10 }, () => ({ type: 'text-delta', text: '字' }))
  const res = await callLLM(mockCtx(seq), CFG, 'sys', 'user', 1000, () => { calls += 1 })

  assert.equal(calls, 0, 'onChunks 只该在兜底分支调用，text-delta 不得进')
  assert.equal(res.text, '字'.repeat(10))
})

test('PR1-a onChunks：兜底分支门控仍是 chunks.length + blocks.length <= 3', async () => {
  let calls = 0
  // 无 type 的 chunk 走"兜底：适配器可能给不出 type"那条路，才会到 onChunks
  const seq = Array.from({ length: 6 }, () => ({ text: '甲' }))
  await callLLM(mockCtx(seq), CFG, 'sys', 'user', 1000, () => { calls += 1 })

  assert.equal(calls, 3, '第 1/2/3 个 chunk 各回调一次，第 4 个起（len>3）不再回调')
})

// ─────────────────── 3. generateSnapshot 透传与降级 ───────────────────

test('PR1-a generateSnapshot：取最后一次实际调用（空响应重试后成功）的观测值', async () => {
  const ctx = mockCtx(
    // 第 1 次：只出 thinking、一个 delta 都没有（正是要排查的形态）
    [
      { type: 'block-start', blockType: 'thinking' },
      { type: 'usage', usage: { outputTokens: 160, reasoningTokens: 160 } },
      ...emptyStream(),
    ],
    // 第 2 次：正常出字
    [
      { type: 'block-start', blockType: 'text' },
      { type: 'usage', usage: { outputTokens: 45, reasoningTokens: 0 } },
      { type: 'finish', reason: { kind: 'stop' } },
      { type: 'text-delta', text: GOOD_TEXT },
    ],
  )
  const tracker = new ModeTracker()
  const result = await generateSnapshot(ctx, CFG, {
    inputs: { current_message: '今天好累' }, tracker, lastSnapshot: null,
  })

  assert.equal(result.reason, 'ok')
  assert.equal(result.text, GOOD_TEXT)
  assert.equal(result.retryCount, 1)
  // 观测值只反映**最后一次**调用，不能混进第一次的 reasoning 数
  assert.deepEqual(result.usage, { outputTokens: 45, reasoningTokens: 0 })
  assert.deepEqual(result.blockTypes, ['text'])
  assert.equal(result.finishReason, 'stop')
})

test('PR1-a generateSnapshot：兜底路径带出最后一次失败的观测值', async () => {
  const ctx = mockCtx(
    [{ type: 'block-start', blockType: 'thinking' }, ...emptyStream()],
    [{ type: 'block-start', blockType: 'thinking' }, ...emptyStream()],
  )
  const tracker = new ModeTracker()
  const result = await generateSnapshot(ctx, CFG, {
    inputs: { current_message: '晚安' }, tracker, lastSnapshot: null,
  })

  assert.equal(result.fallbackUsed, true)
  assert.equal(result.text, '对话继续，我在认真听。')
  assert.equal(result.finishReason, 'stop')     // 空响应也可能是"正常结束但 0 字节"
  assert.deepEqual(result.blockTypes, ['thinking'])   // ← 定位"reasoning 吃光预算"的关键证据
  assert.equal(result.usage, null)
})

test('PR1-a generateSnapshot：B-reuse 路径不调模型，三个字段形状一致', async () => {
  const ctx = mockCtx([{ type: 'text-delta', text: '不该被调用' }])
  const tracker = new ModeTracker()
  tracker.mode = 'B'      // nextTurn() ⇒ 1，1 % 5 !== 0 ⇒ 复用轮
  const result = await generateSnapshot(ctx, CFG, {
    inputs: { current_message: '嗯' }, tracker, lastSnapshot: '上一轮的住相',
  })

  assert.equal(result.mode, 'B-reuse')
  assert.equal(ctx.calls.length, 0)
  assert.equal(result.usage, null)
  assert.deepEqual(result.blockTypes, [])
  assert.equal(result.finishReason, null)
})

// ─────────────────── 4. 接线：日志 + metrics ───────────────────

/**
 * 旧 metrics 字段集（PR1-a 之前）。白名单写法是刻意的：
 * 本步红线是"只加观测、不加分数"，所以新增字段必须**恰好**是这三个。
 * 后续步骤（b/c/d/e）再加审计字段时，把它们补进这个列表即可
 *（只在部分轮次出现的条件字段放下面的 CONDITIONAL_METRIC_KEYS）。
 */
const OLD_METRIC_KEYS = [
  'timestamp', 'session_id', 'mode', 'tokens_estimate', 'generation_time_ms',
  'fallback_used', 'retry_count', 'reason', 'channel', 'warnings',
  // PR1-b 追加（称谓双端解耦 + 指纹重置）：版本字段供样本切分，不是分数
  'prompt_schema_version', 'persona_fingerprint',
  // PR1-c 追加（第 5 项输入去 credit）：逐轮观测字段，聚合由离线脚本算
  'relevant_themes_null', 'relevant_themes_count', 'relevant_themes_combo_hash',
  // PR1-e 追加（末那识种子接线）：恒写键，纯二值/枚举，不是分数
  'manas_anchored', 'anchor_reason', 'seeded',
]

/**
 * 条件字段白名单：只在特定轮次出现，**不能**放进 OLD_METRIC_KEYS ——
 * 上面那条断言要求「旧字段一个不少」，而条件字段本来就可能缺席。
 *
 * PR1-d：continuity_sim 只在「真生成 + 有上轮住相」时写；
 * 兜底轮 / B-reuse 轮 / 首轮**不写该字段**（避免兜底文本==上轮原文把相似度推到 1.0）。
 * 放进这里只是让下面 `added` 的严格断言认得它，不改变断言强度。
 */
const CONDITIONAL_METRIC_KEYS = ['continuity_sim']

async function waitUntil(pred, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

function readJsonl(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
}

test('PR1-a 接线：generated 日志与 store.record 都带上观测字段，且无分数型字段', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'snapshot-obs-'))
  const metricsDir = join(tmp, 'metrics')
  const logFile = join(tmp, 'doubao-memory.log')
  const rawDir = join(tmp, 'raw')
  mkdirSync(rawDir, { recursive: true })

  const handlers = new Map()
  const ctx = mockCtx([
    { type: 'block-start', blockType: 'text' },
    { type: 'usage', usage: { outputTokens: 45, reasoningTokens: 0 } },
    { type: 'finish', reason: { kind: 'stop' } },
    { type: 'text-delta', text: GOOD_TEXT },
  ])
  const scope = {
    llm: ctx.llm,
    effect: (fn) => { fn() },
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    systemPrompt: { section: () => {} },
  }

  try {
    mountSnapshot(scope, { ...CFG, enabled: true, dedupe: true }, {
      vault: tmp, metrics: metricsDir, log: logFile, raw: rawDir, state: join(tmp, 'state'),
    })

    // 顶层会话（header 在、字段缺 ⇒ 顶层），且非 phase 会话
    const agent = { id: 'agent-1', session: { header: {} } }
    const preStep = handlers.get('agent/pre-step')?.[0]
    assert.ok(preStep, 'agent/pre-step 监听器应已注册')
    await preStep(
      {
        agent,
        step: 1,
        messages: [{ role: 'user', content: [{ type: 'text', text: '今天有点累' }], source: { kind: 'user' } }],
      },
      async () => ({}),
    )

    const onStatus = handlers.get('agent/status')?.[0]
    assert.ok(onStatus, 'agent/status 监听器应已注册')
    await onStatus({ status: 'idle', agent })

    const ok = await waitUntil(() => {
      const lines = readJsonl(logFile)
      return lines.some((l) => l.event === 'generated')
    })
    assert.ok(ok, `3s 内没等到 generated 日志：${readFileSync(logFile, 'utf8')}`)

    const generated = readJsonl(logFile).find((l) => l.event === 'generated')
    assert.equal(generated.model, 'minimax-cn/MiniMax-M3')
    assert.deepEqual(generated.triedModels, ['minimax-cn/MiniMax-M3'])
    assert.deepEqual(generated.usage, { outputTokens: 45, reasoningTokens: 0 })
    assert.deepEqual(generated.blockTypes, ['text'])
    assert.equal(generated.finishReason, 'stop')
    assert.equal(generated.text, GOOD_TEXT)

    const date = generated.at.slice(0, 10)
    const records = readJsonl(join(metricsDir, `${date}.jsonl`))
    const rec = records.find((r) => r.session_id === 'agent-1')
    assert.ok(rec, 'metrics 里应有一条本会话的记录')

    assert.equal(rec.used_model, 'minimax-cn/MiniMax-M3')
    assert.equal(rec.finish_reason, 'stop')
    assert.deepEqual(rec.usage, { outputTokens: 45, reasoningTokens: 0 })
    // PR1-c：第 5 项输入的逐轮形态字段（本用例 vault 没有 07-INDEX.md ⇒ null 形态）
    assert.equal(rec.relevant_themes_null, true)
    assert.equal(rec.relevant_themes_count, 0)
    assert.equal(rec.relevant_themes_combo_hash, null)
    // 既有字段一个不少（行为零变化的另一半：没把旧字段挤掉）
    for (const key of OLD_METRIC_KEYS) assert.ok(key in rec, `metrics 丢了旧字段 ${key}`)
    // 红线：只多这三个观测字段，没有任何分数型字段进审计
    const added = Object.keys(rec)
      .filter((k) => !OLD_METRIC_KEYS.includes(k) && !CONDITIONAL_METRIC_KEYS.includes(k))
      .sort()
    assert.deepEqual(added, ['finish_reason', 'usage', 'used_model'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
