/**
 * 事实抽取 LLM 调用单测（2026-11-28 修空响应不降级）。
 *
 * ## 背景
 *   安全网 catch-up 处理有内容的 RAW 全部 `fact-safety-net llm failed: empty-response`：
 *   主模型 deepseek-flash 把 800 输出预算全烧在 reasoning 上、正文一个 token 都不给，
 *   而 `makeFactLlmCall` 旧逻辑 `!isModelUnavailable(null) ⇒ break` 直接判整次抽取失败。
 *
 * ## 覆盖（用户要求的分支）
 *   1. 模型 A 空文本 ⇒ 继续模型 B，B 回 JSON ⇒ 成功；
 *   2. 全链都空 ⇒ 抛 `empty-response`，带**每个模型**的失败摘要（含 reasoning-only 诊断）；
 *   3. 偶发失败（非"模型不可用"）⇒ 按原语义 break，不放大成整链调用；
 *   4. 模型不可用（429/配额）⇒ 按原语义换下一个模型；
 *   5. 有文本立即返回，不再调后续模型；
 *   6. 默认输出预算 4000（推理+正文）且为**下限**：schema 默认 160 会被抬到 4000，
 *      模型自带更大预算（推理模型）仍可上调；
 *   7. 安全网端到端：主模型空、fallback 出字 ⇒ RAW 正常入库（预算 4000 真的传下去）。
 *   8. **deepseek-* 路由显式传 `reasoningEffort:'off'`**（2026-11-28 修：不传 ⇒ DSH
 *      物化默认 high ⇒ 大 RAW 上 reasoning 吃光预算、正文块没开始 ⇒ reasoning-only）；
 *   9. **非 deepseek provider 不传该字段**（不广告 reasoning 的路由传了会被 runtime 判
 *      UNSUPPORTED_REASONING_EFFORT）——混合链按路由逐个决定；
 *  10. reasoningEffort 可配置（off/low/high/max），函数形式每次现读（volatile 配置）；
 *  11. `finish` reason `max-tokens` 记 failure（以前只认 error/aborted ⇒ 预算烧光
 *      在日志里和"模型真没字"分不清）；**正文空 + max-tokens 视为可继续降级**
 *      （与空响应同处理，修 P4 冲突）；只有"正文已出但被截断"才 break。
 *
 * 配置默认值见末尾 `config:` 用例（off / 30000 / 4000）。
 *
 * LLM 一律 mock（无网络、不花钱）。跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeFactLlmCall, DEFAULT_FACT_MAX_TOKENS } from '../lib/memory/llm-call.js'
import { mountDailySafetyNet } from '../lib/memory/safety-net.js'
import { openMemoryStore } from '../lib/memory/store.js'
import { Config } from '../lib/config.js'

// ── 夹具：模型链（与活日志同口径）──────────────────────────────────────
const FLASH = { provider: 'deepseek-official', model: 'deepseek-flash' }
const CHAT = { provider: 'deepseek-official', model: 'deepseek-chat' }
const PRO = { provider: 'deepseek-official', model: 'deepseek-v4-pro', maxTokens: 4000 }

const REPLY = '{"memories":[]}'

/**
 * scope 双打：按模型名给不同流行为；记录每次请求的 provider/model/maxTokens，
 * 以及 reasoningEffort 是否**被显式传下去**（undefined vs 缺字段要能区分）。
 * behaviour[model] = { text?: string, reasoning?: boolean, error?: string, finish?: string }
 *  - error ⇒ finish(error)（failure 非空）
 *  - reasoning ⇒ 先发一条 reasoning-delta
 *  - text ⇒ block-end 整段文本（本机适配器形状）
 *  - finish ⇒ 自定义 finish reason.kind（如 'max-tokens'；默认 'stop'）
 */
function makeScope(behaviour) {
  const calls = []
  return {
    calls,
    llm: {
      stream(req) {
        calls.push({
          provider: req.provider,
          model: req.model,
          maxTokens: req.maxTokens,
          reasoningEffort: req.reasoningEffort,
          hasReasoningEffort: Object.prototype.hasOwnProperty.call(req, 'reasoningEffort'),
        })
        const b = behaviour[req.model] ?? {}
        return (async function* () {
          if (b.error) {
            yield { type: 'finish', reason: { kind: 'error', failure: { message: b.error } } }
            return
          }
          if (b.reasoning) yield { type: 'reasoning-delta', text: '让我想想…' }
          if (b.text != null) yield { type: 'block-end', block: { type: 'text', text: b.text } }
          yield { type: 'finish', reason: { kind: b.finish ?? 'stop' } }
        })()
      },
    },
  }
}

/** 绑定到固定模型链的 llmCall（flash → chat → v4-pro） */
function makeLlm(scope, overrides = {}) {
  return makeFactLlmCall(scope, {
    getModel: () => FLASH,
    getFallbackModels: () => [CHAT, PRO],
    timeoutMs: 1000,
    ...overrides,
  })
}

// ── 1. 空响应 ⇒ 继续下一个模型并成功（本次修复的核心）────────────────────
test('llm-call: 模型 A 空文本 ⇒ 继续模型 B，B 出 JSON 即成功', async () => {
  const scope = makeScope({ 'deepseek-flash': { text: '' }, 'deepseek-chat': { text: REPLY } })
  const logs = []
  const llm = makeLlm(scope, { log: (event, data) => logs.push({ event, ...data }) })

  assert.equal(await llm('抽事实'), REPLY)

  assert.deepEqual(scope.calls.map((c) => c.model), ['deepseek-flash', 'deepseek-chat'],
    '空文本不是终点：应继续链上下一个模型')
  assert.equal(scope.calls[0].maxTokens, DEFAULT_FACT_MAX_TOKENS, '默认预算应为 4000（推理+正文）')
  assert.equal(DEFAULT_FACT_MAX_TOKENS, 4000)
  assert.deepEqual(logs, [{
    event: 'fact-llm-empty-response',
    model: 'deepseek-official/deepseek-flash',
    reasoningOnly: false,
  }], '空响应要落诊断日志（fallback 成功也保留，便于活日志定位）')
})

test('llm-call: 空响应 + 模型不可用都继续，第三个模型出字 ⇒ 成功', async () => {
  const scope = makeScope({
    'deepseek-flash': { reasoning: true, text: '' },   // 只推理、无正文
    'deepseek-chat': { error: '429 quota exceeded' },  // 不可用 ⇒ 降级（原语义）
    'deepseek-v4-pro': { text: REPLY },
  })
  const llm = makeLlm(scope)

  assert.equal(await llm('抽事实'), REPLY)
  assert.deepEqual(scope.calls.map((c) => c.model),
    ['deepseek-flash', 'deepseek-chat', 'deepseek-v4-pro'])
})

// ── 2. 全链都空 ⇒ 抛 empty-response，带每模型摘要 ──────────────────────
test('llm-call: 全部模型空正文 ⇒ 抛 empty-response，错误里带每个模型摘要', async () => {
  const scope = makeScope({
    'deepseek-flash': { reasoning: true, text: '' },   // 推理-only 诊断
    'deepseek-chat': { text: '' },
    'deepseek-v4-pro': { text: '   ' },                // 只有空白 ⇒ trim 后也算空
  })
  const logs = []
  const llm = makeLlm(scope, { log: (event, data) => logs.push({ event, ...data }) })

  await assert.rejects(llm('抽事实'), (err) => {
    assert.match(err.message, /empty-response/)
    assert.match(err.message, /deepseek-official\/deepseek-flash/)
    assert.match(err.message, /deepseek-official\/deepseek-chat/)
    assert.match(err.message, /deepseek-official\/deepseek-v4-pro/)
    assert.match(err.message, /reasoning-only/, '只出 reasoning 的模型应在摘要里标出便于诊断')
    return true
  })
  assert.equal(scope.calls.length, 3, '全链都应试过，不能提前 break')
  assert.deepEqual(logs.map((l) => [l.model, l.reasoningOnly]), [
    ['deepseek-official/deepseek-flash', true],   // 只推理、无正文
    ['deepseek-official/deepseek-chat', false],
    ['deepseek-official/deepseek-v4-pro', false],
  ], '每个空响应模型都应记 reasoning-only 诊断')
})

// ── 3. 偶发失败（非不可用）⇒ 原语义 break，不降级 ───────────────────────
test('llm-call: 偶发失败（超时/内容错，非"模型不可用"）⇒ break 不调后续模型', async () => {
  const scope = makeScope({ 'deepseek-flash': { error: 'timeout: request aborted' }, 'deepseek-chat': { text: REPLY } })
  const llm = makeLlm(scope)

  await assert.rejects(llm('抽事实'), /timeout/)
  assert.deepEqual(scope.calls.map((c) => c.model), ['deepseek-flash'],
    '偶发失败不降级（原语义：不把偶发错误放大成整链调用）')
})

// ── 4. 模型不可用 ⇒ 原语义换下一个模型 ─────────────────────────────────
test('llm-call: 模型不可用（429/配额）⇒ 换下一个模型（原语义保留）', async () => {
  const scope = makeScope({ 'deepseek-flash': { error: '429 quota exceeded' }, 'deepseek-chat': { text: REPLY } })
  const llm = makeLlm(scope)

  assert.equal(await llm('抽事实'), REPLY)
  assert.deepEqual(scope.calls.map((c) => c.model), ['deepseek-flash', 'deepseek-chat'])
})

// ── 5. 有文本立即返回 ──────────────────────────────────────────────────
test('llm-call: 首个模型就有文本 ⇒ 立即返回，不再调后续模型', async () => {
  const scope = makeScope({ 'deepseek-flash': { text: REPLY } })
  const llm = makeLlm(scope)

  assert.equal(await llm('抽事实'), REPLY)
  assert.equal(scope.calls.length, 1)
})

// ── 6. maxTokens：默认 4000 且是下限；模型自带预算只能上调 ──────────────
test('llm-call: maxTokens 默认 4000 且为下限；模型自带预算只能上调', async () => {
  const scope1 = makeScope({ 'deepseek-flash': { text: REPLY } })
  await makeLlm(scope1)('抽事实')
  assert.equal(scope1.calls[0].maxTokens, 4000)

  // 真实回归：snapshot.model 的 schema 默认 maxTokens=160 会被解析进运行时配置，
  // 必须被抬到 4000（否则 deepseek-flash 推理吃光预算、正文照旧为空）。
  const scope2 = makeScope({ 'deepseek-flash': { text: REPLY } })
  const llmLive = makeLlm(scope2, { getModel: () => ({ ...FLASH, maxTokens: 160 }) })
  await llmLive('抽事实')
  assert.equal(scope2.calls[0].maxTokens, 4000, 'schema 默认 160 不能把抽取预算压回 160')

  // 显式配更大的预算（推理模型）应生效
  const scope3 = makeScope({ 'deepseek-flash': { text: REPLY } })
  const llmBig = makeLlm(scope3, { getModel: () => ({ ...FLASH, maxTokens: 8000 }) })
  await llmBig('抽事实')
  assert.equal(scope3.calls[0].maxTokens, 8000, '模型自带更大预算应覆盖默认值')

  // fallback 自带预算同样受"只能上调"约束
  const scope4 = makeScope({ 'deepseek-flash': { text: '' }, 'deepseek-chat': { text: REPLY } })
  await makeLlm(scope4, { getFallbackModels: () => [{ ...CHAT, maxTokens: 777 }, PRO] })('抽事实')
  assert.equal(scope4.calls[1].maxTokens, 4000, 'fallback 低于下限的预算应被抬高')
})

// ── 8. deepseek-* 路由显式传 reasoningEffort:off（本次修复的核心之一）────
test('llm-call: deepseek-* 路由显式传 reasoningEffort:off（关思考，防预算被 reasoning 吃光）', async () => {
  const scope = makeScope({ 'deepseek-flash': { text: REPLY } })
  await makeLlm(scope)('抽事实')

  assert.equal(scope.calls[0].hasReasoningEffort, true,
    'deepseek 路由必须显式传该字段：不传 ⇒ DSH 物化默认 high ⇒ 正文被 reasoning 饿死')
  assert.equal(scope.calls[0].reasoningEffort, 'off', '默认档位是 off（DEFAULT_FACT_REASONING_EFFORT）')
})

// ── 9. 非 deepseek provider 不传 reasoningEffort ────────────────────────
test('llm-call: 非 deepseek provider 不传 reasoningEffort（防 UNSUPPORTED_REASONING_EFFORT）', async () => {
  const MINIMAX = { provider: 'minimax-cn', model: 'MiniMax-M3' }
  const scope = makeScope({ 'MiniMax-M3': { text: REPLY } })
  const llm = makeFactLlmCall(scope, {
    getModel: () => MINIMAX,
    getFallbackModels: () => [],
    timeoutMs: 1000,
  })

  assert.equal(await llm('抽事实'), REPLY)
  assert.equal(scope.calls.length, 1)
  assert.equal(scope.calls[0].hasReasoningEffort, false,
    '不广告 reasoning efforts 的路由不能收到该字段（否则 runtime 抛 UNSUPPORTED_REASONING_EFFORT）')
})

test('llm-call: 混合降级链按路由逐个决定是否传 reasoningEffort', async () => {
  const MINIMAX = { provider: 'minimax-cn', model: 'MiniMax-M3' }
  const scope = makeScope({ 'deepseek-flash': { reasoning: true, text: '' }, 'MiniMax-M3': { text: REPLY } })
  const llm = makeFactLlmCall(scope, {
    getModel: () => FLASH,
    getFallbackModels: () => [MINIMAX],
    timeoutMs: 1000,
  })

  assert.equal(await llm('抽事实'), REPLY)
  assert.deepEqual(scope.calls.map((c) => c.model), ['deepseek-flash', 'MiniMax-M3'])
  assert.equal(scope.calls[0].reasoningEffort, 'off', 'deepseek 段传 off')
  assert.equal(scope.calls[1].hasReasoningEffort, false, 'minimax 段不传')
})

// ── 10. reasoningEffort 可配置，函数形式现读 ────────────────────────────
test('llm-call: reasoningEffort 可配置（low/high…），函数形式每次现读（volatile）', async () => {
  const scope = makeScope({ 'deepseek-flash': { text: REPLY } })
  let effort = 'low'
  const llm = makeLlm(scope, { reasoningEffort: () => effort })

  await llm('抽事实')
  effort = 'high'
  await llm('抽事实')

  assert.deepEqual(scope.calls.map((c) => c.reasoningEffort), ['low', 'high'],
    '函数形式应现读：设置页改档位后下一次抽取立即生效')
})

// ── 11. max-tokens：正文空 ⇒ 继续降级；正文已出被截断 ⇒ break ─────────────
test('llm-call: max-tokens + 正文空 ⇒ 继续降级（推理吃光预算，与空响应同处理）', async () => {
  const scope = makeScope({
    'deepseek-flash': { reasoning: true, text: '', finish: 'max-tokens' },
    'deepseek-chat': { text: REPLY },
  })
  const logs = []
  const llm = makeLlm(scope, { log: (event, data) => logs.push({ event, ...data }) })

  assert.equal(await llm('抽事实'), REPLY,
    '正文空 + max-tokens 不是终点：旧逻辑按偶发失败 break ⇒ 主写入路径整轮失败')
  assert.deepEqual(scope.calls.map((c) => c.model), ['deepseek-flash', 'deepseek-chat'],
    '正文空 + max-tokens 应继续试链上下一个模型')
  assert.deepEqual(logs, [{
    event: 'fact-llm-empty-response',
    model: 'deepseek-official/deepseek-flash',
    reasoningOnly: true,
    failure: 'max-tokens',
  }], '预算烧光的空响应也要落诊断日志（与 failure=null 的空响应同口径区分）')
})

test('llm-call: max-tokens + 正文已出但被截断 ⇒ 按偶发失败 break（不降级）', async () => {
  const scope = makeScope({
    'deepseek-flash': { text: '{"memories":[{"subject":"用户"', finish: 'max-tokens' },
    'deepseek-chat': { text: REPLY },
  })
  const llm = makeLlm(scope)

  await assert.rejects(llm('抽事实'), (err) => {
    assert.match(err.message, /max-tokens/, '预算烧光要出现在失败摘要里')
    return true
  })
  assert.deepEqual(scope.calls.map((c) => c.model), ['deepseek-flash'],
    '正文已出但被截断（JSON 不完整）⇒ 偶发失败，不放大成整链调用')
})

test('llm-call: 全链都是 max-tokens 空正文 ⇒ 抛 empty-response，摘要含 max-tokens', async () => {
  const scope = makeScope({
    'deepseek-flash': { text: '', finish: 'max-tokens' },
    'deepseek-chat': { text: '', finish: 'max-tokens' },
    'deepseek-v4-pro': { text: '', finish: 'max-tokens' },
  })
  const llm = makeLlm(scope)

  await assert.rejects(llm('抽事实'), (err) => {
    assert.match(err.message, /empty-response/)
    assert.match(err.message, /max-tokens/)
    return true
  })
  assert.equal(scope.calls.length, 3, '全链都应试过，不能提前 break')
})

// ── 7. 安全网端到端：主模型空 ⇒ fallback 出字 ⇒ RAW 正常入库 ───────────
test('safety-net: 主模型空响应 ⇒ 降级链下一个模型出字，RAW 抽取入库', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extract-llm-'))
  try {
    const rawDir = join(dir, 'RAW', 'conversations')
    mkdirSync(rawDir, { recursive: true })
    const quote = '我的飞书 open_id 是 ou_llm_1，记一下'
    writeFileSync(join(rawDir, '2026-11-25.md'),
      `# 2026-11-25\n\n## 用户提到的新信息\n- 他说：${quote}\n`, 'utf8')
    const paths = {
      raw: join(dir, 'RAW'),
      rawConversations: rawDir,
      state: join(dir, 'state'),
      memoryDb: join(dir, 'RUNTIME', 'memory', 'memory.db'),
    }
    const reply = JSON.stringify({
      memories: [{ subject: '用户', predicate: 'open_id', object: 'ou_llm_1', type: 'fact', quote, confidence: 0.9 }],
    })
    const scope = makeScope({ 'deepseek-flash': { reasoning: true, text: '' }, 'deepseek-chat': { text: reply } })
    const monitorEvents = []
    const hook = mountDailySafetyNet(scope, {
      paths,
      statePath: paths.state,
      isEnabled: () => true,
      // 与线上一致：getModel 来自 snapshot.model，schema 默认 maxTokens=160 会随配置解析带出来
      getModel: () => ({ ...FLASH, maxTokens: 160 }),
      getFallbackModels: () => [CHAT],
      log: (event, data) => monitorEvents.push({ event, ...data }),
      catchUpDelayMs: 60_000,   // 只手动 run，不等 catch-up
    })
    try {
      const summary = await hook.run('manual')
      assert.equal(summary.inserted, 1, '主模型空响应不应再导致整次失败')
      assert.equal(summary.failed.length, 0)
      assert.deepEqual(scope.calls.map((c) => c.model), ['deepseek-flash', 'deepseek-chat'])
      assert.equal(scope.calls[0].maxTokens, 4000, '安全网要抬到 4000 预算（旧默认 800/schema 160 被推理吃光）')
      assert.equal(scope.calls[0].reasoningEffort, 'off',
        '安全网也必须传 off：不传 ⇒ DSH 物化默认 high ⇒ 大 RAW 报 reasoning-only')
      assert.equal(scope.calls[0].hasReasoningEffort, true)
      assert.ok(monitorEvents.some((e) => e.event === 'fact-llm-empty-response'
        && e.model === 'deepseek-official/deepseek-flash'
        && e.reasoningOnly === true), '活日志应能看到 reasoning-only 空响应诊断')
      const store = openMemoryStore(paths.memoryDb)
      try {
        const rows = store.list()
        assert.equal(rows.length, 1)
        assert.equal(rows[0].object, 'ou_llm_1')
      } finally { store.close() }
    } finally { hook.dispose() }
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

// ── 12. 配置默认值：off / 30000 / 4000（两处调用方透传的源头）───────────
test('config: factMemory 思考强度默认 off、超时 30000、预算下限 4000', () => {
  const cfg = Config({})
  // volatile 字段在 schema 里是引用，必须 .get() 拿当前值
  assert.equal(cfg.factMemory.reasoningEffort.get(), 'off')
  assert.equal(cfg.factMemory.timeoutMs, 30000)
  assert.equal(cfg.factMemory.maxTokens, 4000)
  // 模型自带预算默认值也必须是 4000：旧默认 800 被"下限 4000"架空（设置页显示 800、
  // 实际生效 4000），默认值与实际生效值应一致。
  assert.equal(cfg.factMemory.model.maxTokens, 4000)
})
