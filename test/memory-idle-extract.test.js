/**
 * S2 事件驱动抽取挂载单测（2026-11-28；同日修 P1 后改用**真实 payload 形状**）。
 *
 * ## 真实 DSH 语义（对照安装版源码，删掉了旧的"累计历史"假绿 mock）
 *   - `agent/pre-step` 的 `payload.messages` = **本 step 新 claim 的 inbox 消息**
 *     （dsh-agent-loop/src/agent.ts preStep → inbox.claim；inbox.ts claim 只取走
 *     pending 的 next-step/next-turn）。**不含历史、不含助手消息**。
 *   - step 每轮重置 1（agent.ts turn()：phase.step=0 后 step=phase.step+1）；
 *     step≥2 无 steering ⇒ claim = **空批**。
 *   - 助手回复/完整历史在 idle 时经 `agent.session.deriveMessages()` 读
 *     （dsh-session/src/index.ts Session.deriveMessages）。
 *
 * 因此本套件的双打：
 *   - preStep 只喂**当步 claim**（首步=[真人消息]，后续步=[]）；
 *   - agent.session.deriveMessages() 返回测试维护的 history（模拟 durable log：
 *     用户消息在 step 准入时入 log，助手回复在 step 结束时入 log）；
 *   - 断言：多 step 轮仍抽取 / 连续纯聊天轮每轮抽取 / 助手回复进抽取输入。
 *
 * LLM 一律 mock。跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mountFactExtract } from '../lib/memory/idle-extract.js'
import { openMemoryStore } from '../lib/memory/store.js'

// ── 真实消息形状（UserMessage / AssistantMessage，照 dsh-llm message.ts）──────────
let mid = 0
const userMsg = (text, kind = 'user') => ({
  id: `m${++mid}`, role: 'user', source: { kind }, content: [{ type: 'text', text }],
})
const asstMsg = (text) => ({
  id: `m${++mid}`, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
  content: [{ type: 'text', text }],
})

/**
 * agent 双打：session.deriveMessages() 返回测试维护的 history（模拟 durable log）。
 * header={} ⇒ isRootAgent 判顶层（无 origin/delegationDepth）。
 */
function makeAgent(id = 'a1', header = {}) {
  const history = []
  return {
    id,
    history,
    session: { header, deriveMessages: () => [...history] },
  }
}

const FACT_TEXT = '我的飞书 open_id 是 ou_idle_1，记一下'
const replyFor = (quote, object = 'ou_idle_1') => JSON.stringify({
  memories: [{ subject: '用户', predicate: 'open_id', object, type: 'fact', quote, confidence: 0.9 }],
})
const EMPTY_REPLY = '{"memories":[]}'

/** scope 双打：多监听器 + pre-step 中间件链（next）+ mock llm（记录 prompt，按队列回包） */
function makeScope(llmReplies) {
  const handlers = {}
  const prompts = []
  const requests = []
  let callCount = 0
  const scope = {
    prompts,
    requests,
    llmCalls: () => callCount,
    on(event, fn) { (handlers[event] ??= []).push(fn); return () => {} },
    get: () => undefined,
    agents: { roots: () => [], list: () => [] },
    llm: {
      stream(req) {
        callCount++
        requests.push({
          provider: req.provider,
          model: req.model,
          reasoningEffort: req.reasoningEffort,
          hasReasoningEffort: Object.prototype.hasOwnProperty.call(req, 'reasoningEffort'),
        })
        prompts.push(req.messages[0].content[0].text)
        const reply = typeof llmReplies === 'function' ? llmReplies(callCount) : llmReplies
        return (async function* () {
          if (reply && reply.error) {
            yield { type: 'finish', reason: { kind: 'error', failure: { message: reply.error } } }
            return
          }
          yield { type: 'block-end', block: { type: 'text', text: reply ?? EMPTY_REPLY } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    async preStep(payload) {
      const list = handlers['agent/pre-step'] ?? []
      let i = 0
      const next = async () => {
        const fn = list[i++]
        return fn ? fn(payload, next) : { allow: true }
      }
      return next()
    },
    emit(event, payload) { for (const fn of handlers[event] ?? []) fn(payload) },
  }
  return scope
}

function setup(llmReplies, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'idle-extract-'))
  const dbPath = join(dir, 'memory.db')
  const store = openMemoryStore(dbPath)
  const logPath = join(dir, 'extract.log')
  const scope = makeScope(llmReplies)
  mountFactExtract(scope, { getStore: () => store, logPath, ...opts })
  return { dir, dbPath, store, logPath, scope }
}

/**
 * 模拟一个真实 turn 的 step 序列（只喂当步 claim，history 由测试维护）：
 *   step1 claim=[human]（next-turn）；loop 把 human 准入 history；助手回复入 history；
 *   step2..steps claim=[]（无 steering 的空批）。
 * @param {object} scope
 * @param {object} agent
 * @param {object} o - { human, reply, steps=1, turn=1, steer=[] }
 */
async function runTurn(scope, agent, { human, reply, steps = 1, turn = 1, steer = [] }) {
  // step 1：claim 只有本批新消息（真人），无历史/无助手
  agent.history.push(human)                       // loop 准入 user/message
  await scope.preStep({ agent, turn, step: 1, messages: [human], signal: new AbortController().signal, modelSelection: { provider: 'p', model: 'm' } })
  if (reply != null) agent.history.push(asstMsg(reply))   // step 结束 assistant/message 入 log
  // step≥2：无 steering ⇒ 空批（真实 claim=[]）
  for (let s = 2; s <= steps; s++) {
    const batch = steer[s - 2] ? [steer[s - 2]] : []
    if (steer[s - 2]) agent.history.push(steer[s - 2])
    await scope.preStep({ agent, turn, step: s, messages: batch, signal: new AbortController().signal, modelSelection: { provider: 'p', model: 'm' } })
    if (reply != null && s === steps) agent.history.push(asstMsg(reply))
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

const events = (logPath) => existsSync(logPath)
  ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []

test('idle: 真人消息 + idle ⇒ 抽一次入库（source_ref=session/<id>）', async () => {
  const { dir, store, logPath, scope } = setup(replyFor(FACT_TEXT))
  try {
    const agent = makeAgent()
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '记住了。' })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1), '应入库一条')
    const row = store.list()[0]
    assert.equal(row.object, 'ou_idle_1')
    assert.equal(row.source_ref, 'session/a1')
    assert.equal(row.quote, FACT_TEXT)
    assert.equal(scope.llmCalls(), 1)
    assert.ok(events(logPath).some((e) => e.event === 'fact-extract-done'))
    store.close()
  } finally { cleanup(dir) }
})

test('idle: reasoningEffort 透传到 LLM 请求（deepseek 路由默认 off，函数形式现读）', async () => {
  let effort = 'off'
  const { dir, store, scope } = setup(replyFor(FACT_TEXT), {
    getModel: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
    getFallbackModels: () => [],
    reasoningEffort: () => effort,
  })
  try {
    const agent = makeAgent()
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '记住了。' })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1))
    assert.deepEqual(scope.requests[0], {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'off',
      hasReasoningEffort: true,
    }, '事件驱动抽取必须把 off 传下去（不传 ⇒ DSH 物化默认 high ⇒ 正文被 reasoning 饿死）')

    // volatile 配置：函数形式每次抽取现读，改档位后下一轮立即生效
    effort = 'high'
    const agent2 = makeAgent('a2')
    await runTurn(scope, agent2, { human: userMsg('第二轮：我住在杭州', 'user'), reply: '记下了。' })
    scope.emit('agent/status', { agent: agent2, status: 'idle' })
    assert.ok(await waitFor(() => scope.requests.length === 2))
    assert.equal(scope.requests[1].reasoningEffort, 'high', '设置页改档位后下一次抽取应现读生效')
    store.close()
  } finally { cleanup(dir) }
})

test('idle: 多 step 轮（step≥2 空批）仍抽取——空批不刷空 transcript', async () => {
  const { dir, store, scope } = setup(replyFor(FACT_TEXT))
  try {
    const agent = makeAgent()
    // 5 个 step：首步 claim=[真人]，其余 4 步全是空批（无 steering）
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '记住了。', steps: 5 })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1), '多 step 空批后仍应抽取入库')
    assert.equal(scope.llmCalls(), 1)
    store.close()
  } finally { cleanup(dir) }
})

test('idle: 助手回复经 session 历史进抽取输入（quote 取自助手回复也收）', async () => {
  const assistantReply = '记住了，你的 open_id 是 ou_idle_1'
  const { dir, store, scope } = setup(replyFor(assistantReply))
  try {
    const agent = makeAgent()
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: assistantReply, steps: 3 })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1))
    assert.ok(scope.prompts[0].includes('[助手] 记住了'), 'prompt 应含助手回复（来自 session 历史）')
    assert.ok(scope.prompts[0].includes('[用户] ' + FACT_TEXT), 'prompt 应含真人发言')
    store.close()
  } finally { cleanup(dir) }
})

test('idle: 连续纯聊天轮——每轮都武装、每轮都抽（step 每轮重置 1）', async () => {
  const { dir, store, logPath, scope } = setup(EMPTY_REPLY)
  try {
    const agent = makeAgent()
    const chats = [['今天天气不错', '是啊'], ['晚上吃什么', '随便'], ['哈哈', '😄']]
    for (let i = 0; i < chats.length; i++) {
      await runTurn(scope, agent, { human: userMsg(chats[i][0]), reply: chats[i][1], turn: i + 1 })
      scope.emit('agent/status', { agent, status: 'idle' })
      // 等本轮抽取**完成**（empty 事件落日志）再进下一轮——模拟真实节奏，
      // 否则 running 防重入会正确跳过重叠轮（那是节流，不是 bug）。
      assert.ok(await waitFor(() => events(logPath).filter((e) => e.event === 'fact-extract-empty').length === i + 1), `第 ${i + 1} 轮应抽取完成`)
    }
    assert.equal(scope.llmCalls(), 3, '连续纯聊天每轮都抽')
    assert.equal(store.count(), 0, '纯聊天无事实入库')
    assert.equal(events(logPath).filter((e) => e.event === 'fact-extract-empty').length, 3)
    store.close()
  } finally { cleanup(dir) }
})

test('idle: 节流——每轮一次；重复 idle 不重抽；同值 upsert 跳过', async () => {
  const { dir, store, logPath, scope } = setup(replyFor(FACT_TEXT))
  try {
    const agent = makeAgent()
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '记住了。', turn: 1 })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1))
    assert.equal(scope.llmCalls(), 1)

    // 重复 idle（无新 turn）⇒ 武装已消费，不再调 LLM
    scope.emit('agent/status', { agent, status: 'idle' })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(scope.llmCalls(), 1, '重复 idle 不该再抽')

    // 新一轮（step 重置 1）同值事实 ⇒ 抽但 upsert 跳过，不重插
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '记住了。', turn: 2 })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => scope.llmCalls() === 2))
    assert.ok(await waitFor(() => events(logPath).some((e) => e.event === 'fact-extract-done' && e.skipped === 1)), '同值应走 upsert skip')
    assert.equal(store.count(), 1, '同值事实不重插')
    store.close()
  } finally { cleanup(dir) }
})

test('idle: 非真人触发（schedule/系统注入）不武装；子代理不抽', async () => {
  const { dir, store, scope } = setup(replyFor(FACT_TEXT))
  try {
    const agent = makeAgent()
    // schedule 注入不是真人 ⇒ 不武装
    await runTurn(scope, agent, { human: userMsg('自动任务指令', 'schedule'), reply: '好' })
    scope.emit('agent/status', { agent, status: 'idle' })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(scope.llmCalls(), 0, 'schedule 注入不该触发抽取')

    // 子代理（header.origin=subagent）⇒ 不抽
    const sub = makeAgent('sub1', { origin: 'subagent', delegationDepth: 1 })
    await runTurn(scope, sub, { human: userMsg(FACT_TEXT), reply: '好' })
    scope.emit('agent/status', { agent: sub, status: 'idle' })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(scope.llmCalls(), 0, '子代理不该触发抽取')
    assert.equal(store.count(), 0)
    store.close()
  } finally { cleanup(dir) }
})

test('idle: 系统注入的 user 消息（runtime-context）不进 transcript', async () => {
  const { dir, store, scope } = setup(replyFor(FACT_TEXT))
  try {
    const agent = makeAgent()
    // history 里混入环境注入（runtime-context）+ 真人 + 助手
    agent.history.push(userMsg('当前时间 2026-11-28，cwd=D:\\dsh', 'runtime-context'))
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '记住了。' })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1))
    assert.ok(!scope.prompts[0].includes('runtime-context'), '环境注入不该进 prompt')
    assert.ok(!scope.prompts[0].includes('cwd='), '环境注入文本不该进 prompt')
    store.close()
  } finally { cleanup(dir) }
})

test('idle: 读不到 session 历史 ⇒ 回退累积的真人消息（仍 best-effort）', async () => {
  const { dir, store, scope } = setup(replyFor(FACT_TEXT))
  try {
    const agent = makeAgent()
    agent.session.deriveMessages = () => { throw new Error('old host: no deriveMessages') }
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '记住了。' })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1), '历史缺席仍应靠累积真人消息抽取')
    assert.ok(scope.prompts[0].includes('[用户] ' + FACT_TEXT))
    assert.ok(!scope.prompts[0].includes('[助手]'), '回退路径无助手回复')
    store.close()
  } finally { cleanup(dir) }
})

test('idle: extractOnIdle=false ⇒ 完全不抽（现读开关）', async () => {
  let enabled = false
  const { dir, store, scope } = setup(replyFor(FACT_TEXT), { isEnabled: () => enabled })
  try {
    const agent = makeAgent()
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '好' })
    scope.emit('agent/status', { agent, status: 'idle' })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(scope.llmCalls(), 0)
    assert.equal(store.count(), 0)

    // 运行时打开（volatile 语义）⇒ 下一轮生效
    enabled = true
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '好', turn: 2 })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1), '开关打开后应生效')
    store.close()
  } finally { cleanup(dir) }
})

test('idle: LLM 失败只记日志不崩，下一轮照常', async () => {
  const { dir, store, logPath, scope } = setup((n) => (n === 1 ? { error: '429 quota' } : replyFor(FACT_TEXT)))
  try {
    const agent = makeAgent()
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '好', turn: 1 })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => events(logPath).some((e) => e.event === 'error' && e.where === 'fact-extract')))
    assert.equal(store.count(), 0)

    // 下一轮（新消息）恢复正常
    await runTurn(scope, agent, { human: userMsg('再说一遍：' + FACT_TEXT), reply: '好', turn: 2 })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => store.count() === 1), '失败后下一轮应恢复')
    store.close()
  } finally { cleanup(dir) }
})

test('idle: 主 store 缺席 ⇒ 跳过不崩（日志可查）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-extract-'))
  try {
    const logPath = join(dir, 'extract.log')
    const scope = makeScope(replyFor(FACT_TEXT))
    mountFactExtract(scope, { getStore: () => null, logPath })
    const agent = makeAgent()
    await runTurn(scope, agent, { human: userMsg(FACT_TEXT), reply: '好' })
    scope.emit('agent/status', { agent, status: 'idle' })
    assert.ok(await waitFor(() => events(logPath).some((e) => e.event === 'fact-extract-skip' && e.reason === 'no-store')))
    assert.equal(scope.llmCalls(), 0, '无 store 不该浪费 LLM 调用')
  } finally { cleanup(dir) }
})

// 尽力清理：Windows 下 SQLite WAL/SHM 关闭后可能短暂持锁，清理失败不应判测试失败
function cleanup(d) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }