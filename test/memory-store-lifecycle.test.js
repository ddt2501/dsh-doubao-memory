/**
 * 事实记忆主 store 生命周期回归测试（2026-11-28 高危 bug，独立审计 + 实测确认）。
 *
 * ## 背景：`ctx.effect` 的 body / disposer 语义写反了
 *   `lib/index.js` 里 factMemory 的清理原来写成 **body 形式**：
 *     `ctx.effect(() => { clearInterval(viewTimer); setFactMemoryStore(null); store.close() })`
 *   Cordis 4.1 的 `effect(fn)` 语义是「**立即执行 fn**，把 fn 的**返回值**当 disposer」
 *   （实测 `ctx.effect(() => { ran++ })` 注册时 ran 已 =1）。
 *   ⇒ 挂载瞬间就清了视图定时器、关闭主 store、把 holder 置 null。
 *   后果：`getFactMemoryStore()` 恒为 null ⇒ `lib/memory/idle-extract.js` 的事件驱动
 *   主写入路径每轮都记 `fact-extract-skip reason:no-store`（实际不工作）、
 *   `.doubao-facts.json` 卡 count:0、每 10 分钟的视图刷新从不发生。
 *
 * ## 为什么原测试没抓到
 *   `test/support/host-doubles.js` 的 `effect(fn)` 当时实现成**相反的**"disposer 语义"
 *   （把 fn 推入数组、等 dispose 再执行 fn）。⇒ 既让"挂载即清理"的错误写法看不到，
 *   又让正确写法（setup 立即执行 + 返回清理函数）永远不执行 cleanup。本文件用
 *   **真实 Cordis 语义**的 `makeHostCtx` 双打锁定：
 *     - mount 后主 store 必须可用（非 null、count() 可读、可写）；
 *     - dispose 后才置 null 且 store 关闭。
 *
 * 只挂 factMemory（其它子系统全关）。不修改 idle 触发逻辑——最后一条用例只是
 * 走真实的 `agent/pre-step` → `agent/status idle` 事件路径做端到端验证。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { getFactMemoryStore } from '../lib/memory/store.js'
import { makeHostCtx } from './support/host-doubles.js'

/**
 * 用真实 effect 语义的宿主双打挂载插件（只开 factMemory）。
 * `memory.targetCwd` 指向临时目录 ⇒ mount 时把设置页视图 `.doubao-facts.json` 写在那里。
 *
 * @param {object} [opts]
 * @param {() => AsyncIterable<object>} [opts.llmStream] - 宿主 `ctx.llm.stream` 双打（默认空流）
 * @returns {{dir: string, host: object, disposeAll: () => void}}
 */
function mountFactMemory({ llmStream = () => (async function* () {})() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fact-store-lifecycle-'))
  const host = makeHostCtx({
    tools: { guard: () => () => {}, register: () => () => {} },
    systemPrompt: { section: (def) => def },
    agents: { roots: () => [] },
    llm: { stream: llmStream },
  })
  plugin(host.ctx, {
    dataRoot: dir,
    stateDir: dir,
    proactive: { enabled: false },
    snapshot: { enabled: false },
    memory: { enabled: false, targetCwd: dir },
    factMemory: { enabled: true, dailySafetyNet: false },
  })
  // cordis dispose 是 LIFO：倒序执行登记的 disposer。
  const disposeAll = () => {
    for (const d of host.effects.splice(0).reverse()) {
      try { d() } catch { /* 清理失败不影响断言 */ }
    }
  }
  return { dir, host, disposeAll }
}

test('mount 后 getFactMemoryStore() 非 null 且 count() 可读（旧 bug：挂载即清空）', () => {
  const { dir, disposeAll } = mountFactMemory()
  try {
    const store = getFactMemoryStore()
    assert.ok(store, 'mount 后主 store 必须可用：body 形式 effect 会在挂载瞬间把 holder 置 null')
    assert.equal(store.count(), 0, '新库应为空，但 store 本身可用')

    // 可写：主写入路径（idle 抽取 / 安全网）依赖这个句柄
    const id = store.insert({
      subject: '用户',
      predicate: 'open_id',
      object: 'ou_lifecycle_1',
      type: 'fact',
      source_ref: 'test/lifecycle',
      quote: '我的飞书 open_id 是 ou_lifecycle_1',
    })
    assert.equal(store.count(), 1)
    assert.equal(store.get(id)?.object, 'ou_lifecycle_1')
    assert.equal(getFactMemoryStore(), store, 'holder 应始终指向同一个可用句柄')
  } finally {
    disposeAll()
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

test('mount 时写入设置页视图 <stateDir>/views/facts.json（store 可用才写得出来）', () => {
  const { dir, disposeAll } = mountFactMemory()
  try {
    // 2026-11-28 · P1-1：视图从"工作区根"移到实例 stateDir（本例 stateDir=dir），
    // 不再写 `.doubao-facts.json` 到 targetCwd。
    const viewPath = join(dir, 'views', 'facts.json')
    assert.ok(existsSync(viewPath), 'mount 后应写一次设置页视图（<stateDir>/views/facts.json）')
    assert.ok(!existsSync(join(dir, '.doubao-facts.json')), '不得再写工作区根视图')
    const view = JSON.parse(readFileSync(viewPath, 'utf8'))
    assert.equal(view.count, 0)
    assert.equal(view.total, 0)
    assert.ok(Array.isArray(view.facts))
  } finally {
    disposeAll()
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

test('dispose 后才置 null 并关闭 store（清理必须挂在返回的 disposer 上）', () => {
  const { host, disposeAll } = mountFactMemory()
  const store = getFactMemoryStore()
  assert.ok(store, '前提：mount 后 store 可用')
  assert.ok(host.effects.length >= 1, '真实 effect 语义下，清理函数应作为 disposer 被登记（而不是挂载时执行）')

  disposeAll()

  assert.equal(getFactMemoryStore(), null, 'dispose 后 holder 应置 null')
  assert.throws(() => store.count(), 'dispose 后主 store 应已关闭（句柄不可再用）')
})

/** 轮询等一个条件成立（idle 抽取是 fire-and-forget） */
async function waitFor(fn, { timeoutMs = 3000, stepMs = 20 } = {}) {
  const started = Date.now()
  for (;;) {
    if (await fn()) return true
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

test('mount 后 idle 事件驱动抽取真的入库（主写入路径端到端，旧 bug 下恒 no-store）', async () => {
  const reply = JSON.stringify({
    memories: [{
      subject: '用户',
      predicate: 'open_id',
      object: 'ou_lifecycle_42',
      type: 'fact',
      quote: '我的飞书 open_id 是 ou_lifecycle_42',
      confidence: 0.9,
    }],
  })
  const llmStream = () => (async function* () {
    yield { type: 'block-end', block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const { dir, host, disposeAll } = mountFactMemory({ llmStream })
  try {
    const userText = '我的飞书 open_id 是 ou_lifecycle_42，记一下'
    const userMsg = { role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } }
    const agent = {
      id: 'session-lifecycle',
      session: {
        header: { delegationDepth: 0 },
        deriveMessages: () => [userMsg, { role: 'assistant', content: [{ type: 'text', text: '好的，记下了' }] }],
      },
    }
    // 一轮对话：pre-step 武装（本批含真人消息）→ idle 触发抽取
    await host.handlers['agent/pre-step']({ agent, messages: [userMsg], step: 1 }, () => 'next')
    await host.handlers['agent/status']({ agent, status: 'idle' })

    await waitFor(() => {
      const store = getFactMemoryStore()
      return !!store && store.count() === 1
    })
    const store = getFactMemoryStore()
    const rows = store.list()
    assert.equal(rows.length, 1, 'idle 抽取应把事实写入主 store（旧 bug：holder 为 null ⇒ no-store 跳过）')
    assert.equal(rows[0].object, 'ou_lifecycle_42')
    assert.equal(rows[0].predicate, 'open_id')
  } finally {
    disposeAll()
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})
