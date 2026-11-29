/**
 * P2-F3 固化闸门可配 + 降级（2026-11-28）—— 传递机制与计数可见性回归。
 *
 * 覆盖：
 *   1. Host 挂载写 `state/fact-memory.config.json`（solidify 三参，volatile 引用现读）；
 *   2. settings/document-updated ⇒ 重写标志文件（设置页改完下一次导出就生效）；
 *   3. factMemory 关 ⇒ 标志文件随 enabled 一起清；
 *   4. recall.js / tools.js 强化处记 `fact-reinforced {id, recall_count}`（失败也记）。
 *
 * 闸门默认值 / CLI 传递 / 降级出口的断言在 memory-export.test.js。
 * 跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply as plugin } from '../lib/index.js'
import { openMemoryStore } from '../lib/memory/store.js'
import { recallMemories, recallFacts } from '../lib/memory/recall.js'
import { mountFactMemoryTools } from '../lib/memory/tools.js'

const T0 = Date.parse('2026-11-22T00:00:00Z')
const mem = (over = {}) => ({
  subject: '用户', predicate: 'open_id', object: 'ou_gate_0001',
  type: 'fact', source_ref: 'session/test-gate', quote: 'open_id 是 ou_gate_0001',
  confidence: 0.9, ...over,
})

function cleanup(d) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }

/** 最小宿主双打（仿 devmode-mount.test.js）：effect 收集 disposer，on 收集事件钩子。 */
function mountWith(cfg) {
  const dir = mkdtempSync(join(tmpdir(), 'solidify-gate-'))
  return mountWithAt(dir, cfg)
}

const readGateFile = (dir) => JSON.parse(readFileSync(join(dir, 'fact-memory.config.json'), 'utf8'))

test('P2-F3 host: 挂载写 fact-memory.config.json（solidify 三参来自配置）', () => {
  const { dir, dispose } = mountWith({
    factMemory: { enabled: true, solidify: { minImportance: 0.7, minRecall: 1, minAgeDays: 5 } },
  })
  try {
    assert.ok(existsSync(join(dir, 'fact-memory.enabled')), 'enabled 标志应在')
    const gate = readGateFile(dir)
    assert.deepEqual(gate.solidify, { minImportance: 0.7, minRecall: 1, minAgeDays: 5 })
    assert.ok(gate.updatedAt, '应带更新时间')
  } finally { dispose(); cleanup(dir) }
})

test('P2-F3 host: 未配 solidify ⇒ 落配置层默认 0.6/0/3', () => {
  const { dir, dispose } = mountWith({ factMemory: { enabled: true } })
  try {
    assert.deepEqual(readGateFile(dir).solidify, { minImportance: 0.6, minRecall: 0, minAgeDays: 3 })
  } finally { dispose(); cleanup(dir) }
})

test('P2-F3 host: volatile 引用现读 + settings/document-updated 重写标志文件', () => {
  let minRecall = 0
  const { dir, handlers, dispose } = mountWith({
    factMemory: {
      enabled: true,
      // 模拟 schemastery volatile 引用（.get() 现读）
      solidify: { minImportance: 0.6, minRecall: { get: () => minRecall }, minAgeDays: 3 },
    },
  })
  try {
    assert.equal(readGateFile(dir).solidify.minRecall, 0)
    const hook = handlers['settings/document-updated']
    assert.equal(typeof hook, 'function', '应注册 settings 钩子')
    // 别的插件条目更新 ⇒ 不动本插件文件
    const before = readGateFile(dir).updatedAt
    hook('other-plugin')
    assert.equal(readGateFile(dir).solidify.minRecall, 0)
    // 设置页把 minRecall 改成 2 ⇒ 本条目更新 ⇒ 现读重写
    minRecall = 2
    hook('doubao-memory')
    assert.equal(readGateFile(dir).solidify.minRecall, 2)
    assert.notEqual(readGateFile(dir).updatedAt, before)
  } finally { dispose(); cleanup(dir) }
})

test('P2-F3 host: factMemory 关 ⇒ 闸门标志文件随 enabled 一起清', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solidify-gate-'))
  writeFileSync(join(dir, 'fact-memory.enabled'), 'on', 'utf8')
  writeFileSync(join(dir, 'fact-memory.config.json'), '{"solidify":{}}', 'utf8')
  const { dispose } = mountWithAt(dir, { factMemory: { enabled: false } })
  try {
    assert.ok(!existsSync(join(dir, 'fact-memory.enabled')), 'enabled 标志应被清')
    assert.ok(!existsSync(join(dir, 'fact-memory.config.json')), '闸门标志文件应被清')
  } finally { dispose(); cleanup(dir) }
})

/** 与 mountWith 相同的双打，但挂到指定目录（预置状态文件用）。 */
function mountWithAt(dir, cfg) {
  const disposers = []
  const handlers = {}
  const scope = {
    effect: (fn) => { try { const d = fn(); if (typeof d === 'function') disposers.push(d) } catch { /* ignore */ } },
    on: (ev, h) => { handlers[ev] = h },
    agents: { roots: () => [] },
    tools: { guard: () => () => {}, register: () => () => {} },
    systemPrompt: { section: (def) => def },
    llm: { stream: () => (async function* () {})() },
    commands: { register: () => () => {} },
    settings: { describe: () => [], mutate: async () => true },
    get: () => null,
  }
  const ctx = {
    inject: (deps, cb) => cb(scope),
    get: () => null,
    on: (ev, h) => { handlers[ev] = h },
    effect: (fn) => { try { const d = fn(); if (typeof d === 'function') disposers.push(d) } catch { /* ignore */ } },
  }
  plugin(ctx, {
    dataRoot: dir,
    stateDir: dir,
    proactive: { enabled: false },
    snapshot: { enabled: false },
    memory: { enabled: false },
    ...cfg,
  })
  return { dir, handlers, dispose: () => { for (const d of disposers.reverse()) { try { d() } catch { /* ignore */ } } } }
}

// ── 计数可见性：强化成功/失败都记 fact-reinforced ─────────────────────

test('P2-F3 recall: recallMemories 强化成功记 fact-reinforced {id, recall_count}', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solidify-recall-'))
  const dbPath = join(dir, 'memory.db')
  try {
    const s = openMemoryStore(dbPath)
    const id = s.insert(mem({ type: 'preference', predicate: '偏好', object: '冷硬叙事', quote: '喜欢冷硬', importance: 0.9 }), T0)
    const events = []
    const r = recallMemories(s, '冷硬叙事', { now: T0, log: (e, d) => events.push({ e, d }) })
    assert.ok(r.hits.length >= 1)
    const ev = events.find((x) => x.e === 'fact-reinforced')
    assert.ok(ev, '应记 fact-reinforced')
    assert.equal(ev.d.id, id)
    assert.equal(ev.d.recall_count, 1)
    assert.equal(ev.d.ok, true)
    s.close()
  } finally { cleanup(dir) }
})

test('P2-F3 recall: 强化失败也记 fact-reinforced（ok:false + error），不影响召回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solidify-recall-'))
  const dbPath = join(dir, 'memory.db')
  try {
    const s = openMemoryStore(dbPath)
    s.insert(mem({ type: 'preference', predicate: '偏好', object: '冷硬叙事', quote: '喜欢冷硬', importance: 0.9 }), T0)
    s.reinforceById = () => { throw new Error('reinforce-boom') }
    const events = []
    const r = recallMemories(s, '冷硬叙事', { now: T0, log: (e, d) => events.push({ e, d }) })
    assert.ok(r.hits.length >= 1, '强化失败不影响召回结果')
    const ev = events.find((x) => x.e === 'fact-reinforced')
    assert.ok(ev, '失败也要记')
    assert.equal(ev.d.ok, false)
    assert.equal(ev.d.recall_count, null)
    assert.match(ev.d.error, /reinforce-boom/)
    s.close()
  } finally { cleanup(dir) }
})

test('P2-F3 recall: recallFacts（兼容包装）同样记 fact-reinforced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solidify-recall-'))
  const dbPath = join(dir, 'memory.db')
  try {
    const s = openMemoryStore(dbPath)
    const id = s.insert(mem({ type: 'preference', predicate: '偏好', object: '冷硬叙事', quote: '喜欢冷硬', importance: 0.9 }), T0)
    const events = []
    const text = recallFacts(s, '冷硬叙事', { now: T0, log: (e, d) => events.push({ e, d }) })
    assert.ok(text)
    const ev = events.find((x) => x.e === 'fact-reinforced')
    assert.ok(ev)
    assert.equal(ev.d.id, id)
    assert.equal(ev.d.recall_count, 1)
    s.close()
  } finally { cleanup(dir) }
})

/** 最小 scope 双打（同 memory-fresh-read.test.js）。 */
function makeScope() {
  const tools = new Map()
  return {
    tools: { register: (def) => { tools.set(def.name, def) } },
    systemPrompt: { section: () => {} },
    _tools: tools,
  }
}

const readLogEvents = (file) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))

test('P2-F3 tools: recall_memory 强化走主 store，成功记 fact-reinforced 到 logPath', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'solidify-tools-'))
  const dbPath = join(dir, 'memory.db')
  const logFile = join(dir, 'probe.log')
  try {
    const s = openMemoryStore(dbPath)
    const id = s.insert(mem({ type: 'preference', predicate: '偏好', object: '冷硬叙事', quote: '喜欢冷硬', importance: 0.9 }), T0)
    const scope = makeScope()
    mountFactMemoryTools(scope, () => s, dbPath, logFile)
    const r = await scope._tools.get('recall_memory').execute({ query: '冷硬叙事' })
    assert.ok(r.count >= 1)
    const ev = readLogEvents(logFile).find((l) => l.event === 'fact-reinforced')
    assert.ok(ev, '日志应有 fact-reinforced')
    assert.equal(ev.id, id)
    assert.equal(ev.recall_count, 1)
    assert.equal(ev.ok, true)
    s.close()
  } finally { cleanup(dir) }
})

test('P2-F3 tools: 主 store 强化抛错 ⇒ 记 ok:false，召回仍成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'solidify-tools-'))
  const dbPath = join(dir, 'memory.db')
  const logFile = join(dir, 'probe.log')
  try {
    const writer = openMemoryStore(dbPath)
    writer.insert(mem({ type: 'preference', predicate: '偏好', object: '冷硬叙事', quote: '喜欢冷硬', importance: 0.9 }), T0)
    const badMain = {
      listGists: () => [],
      get: () => null,
      reinforceById: () => { throw new Error('main-boom') },
    }
    const scope = makeScope()
    mountFactMemoryTools(scope, () => badMain, dbPath, logFile)
    const r = await scope._tools.get('recall_memory').execute({ query: '冷硬叙事' })
    assert.ok(r.count >= 1, '读走 fresh 只读连接，强化失败不影响召回')
    const ev = readLogEvents(logFile).find((l) => l.event === 'fact-reinforced')
    assert.ok(ev)
    assert.equal(ev.ok, false)
    assert.match(ev.error, /main-boom/)
    writer.close()
  } finally { cleanup(dir) }
})
