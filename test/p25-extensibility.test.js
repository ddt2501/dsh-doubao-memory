/**
 * P2.5 扩展性接线回归（2026-11-28，docs/PLAN-full-review-isolation.md §3.6 + 审计 item9）。
 *
 * 覆盖：
 *  1. config schema 对齐：proactive.idleGraceMs/energyRange/quietHours 补声明后**用户配置真生效**
 *     （不再被设置页保存丢弃）；默认值与 proactive DEFAULTS 逐字一致 ⇒ 行为零变化。
 *  2. 死配置清理：memory.reload 已从 schema 删除；proactive.reload/snapshot.reload 作为未知字段被容忍。
 *  3. snapshot.timeoutMs：Config 默认与 snapshot/index.js DEFAULTS 统一（90000），消除死值 30000。
 *  4. phases.list 允许 promptFile（task 改可选）⇒ 加 phase 只改配置/REGISTRY + prompt，不动代码。
 *  5. config.schemaVersion 默认 1（升级迁移锚点）；未知字段容忍（不因多一个字段崩）。
 *  6. factMemory.retriever 可配：编排器只依赖 Retriever 接口；semantic 未实装 ⇒ 优雅降级 lexical
 *     + 记日志，不抛；选择器现读 volatile、按名缓存（降级日志只记一次）。
 *
 * 隔离：写路径一律 mkdtemp（tmpdir），只读引用 lib 源码；不碰用户数据/活目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Config } from '../lib/config.js'
import {
  LexicalRetriever, SemanticRetriever, defaultRetriever,
  resolveRetriever, createRetrieverSelector,
} from '../lib/memory/retrieval.js'
import { recallMemories } from '../lib/memory/recall.js'
import { openMemoryStore } from '../lib/memory/store.js'
import { mountFactMemoryTools } from '../lib/memory/tools.js'
import { taskOf } from '../lib/phases/service.js'
import { inQuietHours } from '../lib/proactive/decide.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const T0 = Date.parse('2026-11-22T00:00:00Z')
function cleanup(d) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }
function tmpDb() { const dir = mkdtempSync(join(tmpdir(), 'p25-')); return { dir, dbPath: join(dir, 'memory.db') } }
const mem = (over = {}) => ({
  subject: '用户', predicate: 'open_id', object: 'ou_test_0001',
  type: 'fact', source_ref: 'RAW/conversations/2026-11-21', quote: 'open_id 是 ou_test_0001',
  confidence: 0.9, ...over,
})

// ── 1. proactive 三字段补声明：默认 == DEFAULTS（行为零变化）──────────────
test('P2.5 schema: proactive.idleGraceMs/energyRange/quietHours 默认与 DEFAULTS 逐字一致', () => {
  const p = Config({}).proactive
  assert.deepEqual(p.idleGraceMs, { min: 30000, max: 90000 })
  assert.deepEqual(p.energyRange, { min: 0.15, max: 0.85 })
  assert.deepEqual(p.quietHours, { start: '23:00', end: '08:00' })
})

test('P2.5 schema: 用户改 idleGraceMs/energyRange/quietHours 真生效（不再被丢）', () => {
  const cfg = Config({
    proactive: {
      idleGraceMs: { min: 5000, max: 9000 },
      energyRange: { min: 0.3, max: 0.7 },
      quietHours: { start: '22:00', end: '07:00' },
    },
  })
  assert.deepEqual(cfg.proactive.idleGraceMs, { min: 5000, max: 9000 })
  assert.deepEqual(cfg.proactive.energyRange, { min: 0.3, max: 0.7 })
  assert.deepEqual(cfg.proactive.quietHours, { start: '22:00', end: '07:00' })
  // 设置页保存路径（simplify）也不再丢这些已声明字段
  const simplified = Config.simplify(cfg)
  assert.deepEqual(simplified.proactive.idleGraceMs, { min: 5000, max: 9000 })
  assert.deepEqual(simplified.proactive.quietHours, { start: '22:00', end: '07:00' })
})

test('P2.5 schema: 部分对象与默认合并（只给 min ⇒ max 取默认）', () => {
  const cfg = Config({ proactive: { idleGraceMs: { min: 5000 } } })
  assert.deepEqual(cfg.proactive.idleGraceMs, { min: 5000, max: 90000 })
})

test('P2.5 行为零变化: 默认 quietHours 仍拦深夜、放白天（判定逻辑未动）', () => {
  const quiet = Config({}).proactive.quietHours
  assert.equal(inQuietHours(new Date('2026-11-22T23:30:00'), quiet), true)
  assert.equal(inQuietHours(new Date('2026-11-22T03:00:00'), quiet), true)
  assert.equal(inQuietHours(new Date('2026-11-22T12:00:00'), quiet), false)
})

// ── 2. 死配置清理 + 未知字段容忍 ──────────────────────────────────────
test('P2.5 schema: memory.reload 已删（死配置）；老 profile 的 reload 作为未知字段被容忍', () => {
  const d = Config({})
  assert.ok(!('reload' in d.memory), 'memory.reload 不应再被声明')
  // 老 profile 三处 reload 都不消费 ⇒ 未知字段透传，不崩
  const legacy = Config({
    memory: { reload: 2 },
    proactive: { reload: 2 },
    snapshot: { reload: 2 },
  })
  assert.equal(legacy.memory.reload, 2)
  assert.equal(legacy.proactive.reload, 2)
  assert.equal(legacy.snapshot.reload, 2)
})

test('P2.5 schema: 未知字段容忍（顶层 + 嵌套），不因多一个字段崩', () => {
  let cfg
  assert.doesNotThrow(() => {
    cfg = Config({ brandNewField: 123, proactive: { bogusNested: 'x' }, factMemory: { futureOption: true } })
  })
  assert.equal(cfg.brandNewField, 123)
  assert.equal(cfg.proactive.bogusNested, 'x')
  assert.equal(cfg.factMemory.futureOption, true)
  // 已声明字段不受未知字段影响
  assert.equal(cfg.schemaVersion, 1)
})

// ── 3. snapshot.timeoutMs 对齐 ───────────────────────────────────────
test('P2.5 schema: snapshot.timeoutMs 默认 90000，且 snapshot DEFAULTS 同值（死值 30000 已消除）', () => {
  assert.equal(Config({}).snapshot.timeoutMs, 90000)
  const src = readFileSync(join(PKG_ROOT, 'lib', 'snapshot', 'index.js'), 'utf8')
  assert.match(src, /timeoutMs:\s*90000/, 'snapshot DEFAULTS.timeoutMs 应为 90000')
  assert.doesNotMatch(src, /timeoutMs:\s*30000/, '不应再有死值 30000')
})

// ── 4. phases.list 允许 promptFile ───────────────────────────────────
test('P2.5 schema: phases.list 允许 promptFile-only 条目（task 可选，默认空）', () => {
  const cfg = Config({
    phases: { list: [{ phase: 'custom', title: '自定义', cron: '0 4 * * *', promptFile: 'RUNTIME/prompts/wiki.md' }] },
  })
  const item = cfg.phases.list[0]
  assert.equal(item.promptFile, 'RUNTIME/prompts/wiki.md')
  assert.equal(item.task, '', 'task 缺省应为空串（回落 promptFile）')
  assert.equal(item.enabled, true)
})

test('P2.5 扩展点: taskOf 走 promptFile 哨兵取正文（加 phase 不改代码）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p25-phase-'))
  try {
    const body = '自定义 phase 协议正文：只做这件事。'
    const prompt = `# 标题\n噪声前言\n<!--TASK:BEGIN-->\n${body}\n<!--TASK:END-->\n噪声后记\n`
    writeFileSync(join(dir, 'custom.md'), prompt, 'utf8')
    // 只给 promptFile（无 task）⇒ taskOf 回落读文件、按哨兵取正文
    const text = taskOf({ phase: 'custom', promptFile: 'custom.md' }, { root: dir }, {})
    assert.equal(text.trim(), body)
    // 显式 task 优先于 promptFile（优先级不变）
    assert.equal(taskOf({ phase: 'custom', task: '内联任务', promptFile: 'custom.md' }, { root: dir }, {}), '内联任务')
  } finally { cleanup(dir) }
})

// ── 5. schemaVersion ─────────────────────────────────────────────────
test('P2.5 schema: schemaVersion 默认 1，可显式设置（升级迁移锚点）', () => {
  assert.equal(Config({}).schemaVersion, 1)
  assert.equal(Config({ schemaVersion: 2 }).schemaVersion, 2)
})

// ── 6. factMemory.retriever 可配 + semantic 降级 ─────────────────────
test('P2.5 retriever: 配置默认 lexical（volatile），可切 semantic', () => {
  assert.equal(Config({}).factMemory.retriever.get(), 'lexical')
  assert.equal(Config({ factMemory: { retriever: 'semantic' } }).factMemory.retriever.get(), 'semantic')
})

test('P2.5 retriever: semantic 未实装 ⇒ 降级 lexical + 记日志，不抛', () => {
  // SemanticRetriever 构造即抛（既定扩展点桩，保留）
  assert.throws(() => new SemanticRetriever(), /尚未实装/)
  const events = []
  let r
  assert.doesNotThrow(() => { r = resolveRetriever('semantic', { log: (e, d) => events.push({ e, d }) }) })
  assert.ok(r instanceof LexicalRetriever, '应降级为 LexicalRetriever')
  assert.equal(typeof r.retrieve, 'function')
  assert.ok(events.some((x) => x.e === 'retriever-degraded' && x.d.requested === 'semantic' && x.d.using === 'lexical'))
})

test('P2.5 retriever: lexical/未知值都回落 lexical（不抛）', () => {
  assert.ok(resolveRetriever('lexical') instanceof LexicalRetriever)
  assert.ok(resolveRetriever('LEXICAL ') instanceof LexicalRetriever)
  const events = []
  assert.ok(resolveRetriever('bogus', { log: (e, d) => events.push({ e, d }) }) instanceof LexicalRetriever)
  assert.ok(events.some((x) => x.e === 'retriever-unknown'))
  assert.ok(defaultRetriever instanceof LexicalRetriever)
})

test('P2.5 retriever: 选择器现读配置名、按名缓存（降级日志只记一次），名字变化才重解析', () => {
  const events = []
  let name = 'semantic'
  const sel = createRetrieverSelector(() => name, (e, d) => events.push({ e, d }))
  const a = sel()
  const b = sel()
  assert.equal(a, b, '同名应复用同一实例')
  assert.ok(a instanceof LexicalRetriever)
  assert.equal(events.filter((x) => x.e === 'retriever-degraded').length, 1, '两次调用只记一次降级')
  // 现读：切到 lexical ⇒ 新实例（无降级日志）
  name = 'lexical'
  const c = sel()
  assert.notEqual(c, a)
  assert.ok(c instanceof LexicalRetriever)
  assert.equal(events.filter((x) => x.e === 'retriever-degraded').length, 1)
})

test('P2.5 编排器: 按配置选 retriever——semantic 降级后召回与 lexical 一致，不抛', () => {
  const { dir, dbPath } = tmpDb()
  try {
    const s = openMemoryStore(dbPath)
    s.insert(mem({ type: 'preference', predicate: '偏好', object: '冷硬叙事', quote: '喜欢冷硬' }), T0)
    const degraded = resolveRetriever('semantic')   // 未实装 ⇒ lexical
    const viaConfig = recallMemories(s, '冷硬叙事', { now: T0, retriever: degraded, reinforceHits: false })
    const viaLexical = recallMemories(s, '冷硬叙事', { now: T0, retriever: new LexicalRetriever(), reinforceHits: false })
    assert.ok(viaConfig.text.includes('冷硬叙事'))
    assert.deepEqual(viaConfig.hits.map((h) => h.id), viaLexical.hits.map((h) => h.id))
    s.close()
  } finally { cleanup(dir) }
})

test('P2.5 编排器只依赖接口: 自定义 retriever 经 getRetriever 注入工具可改变排序', async () => {
  const { dir, dbPath } = tmpDb()
  try {
    const s = openMemoryStore(dbPath)
    s.insert(mem({ predicate: 'a', object: 'zzz', importance: 0.5 }), T0)
    s.insert(mem({ predicate: 'b', object: 'yyy', importance: 0.5 }), T0)
    const registered = []
    const mockScope = { tools: { register: (d) => registered.push(d) }, systemPrompt: { section: () => {} } }
    // 配置驱动：getRetriever 返回一个只认 yyy 的自定义实现（接口冗余，编排器不关心相关性怎么算）
    const custom = { retrieve: (q, gists) => gists.map((g) => ({ ...g, sim: g.object === 'yyy' ? 1 : 0 })) }
    mountFactMemoryTools(mockScope, () => s, dbPath, null, { getRetriever: () => custom })
    const recall = registered.find((d) => d.name === 'recall_memory')
    const r = await recall.execute({ query: '任意' })
    assert.ok(r.text.includes('yyy'), '自定义 retriever 应让 yyy 排前')
    s.close()
  } finally { cleanup(dir) }
})

test('P2.5 工具接线: getRetriever=semantic 选择器 ⇒ 召回降级 lexical 正常返回，不抛', async () => {
  const { dir, dbPath } = tmpDb()
  try {
    const s = openMemoryStore(dbPath)
    s.insert(mem({ predicate: 'Gitee账号', object: 'test_account', quote: '账号 test_account' }), T0)
    const registered = []
    const events = []
    const mockScope = { tools: { register: (d) => registered.push(d) }, systemPrompt: { section: () => {} } }
    mountFactMemoryTools(mockScope, () => s, dbPath, null, {
      getRetriever: createRetrieverSelector(() => 'semantic', (e, d) => events.push({ e, d })),
    })
    const recall = registered.find((d) => d.name === 'recall_memory')
    const r = await recall.execute({ query: 'gitee 账号' })
    assert.ok(r.text.includes('test_account'))
    assert.equal(r.count, 1)
    assert.ok(events.some((x) => x.e === 'retriever-degraded'), '降级应留痕')
    s.close()
  } finally { cleanup(dir) }
})

test('P2.5 向后兼容: 不传 getRetriever ⇒ 工具仍用默认 lexical（旧调用形状不变）', async () => {
  const { dir, dbPath } = tmpDb()
  try {
    const s = openMemoryStore(dbPath)
    s.insert(mem({ predicate: 'Gitee账号', object: 'test_account', quote: '账号 test_account' }), T0)
    const registered = []
    const mockScope = { tools: { register: (d) => registered.push(d) }, systemPrompt: { section: () => {} } }
    mountFactMemoryTools(mockScope, () => s, dbPath)   // 旧 4 参形状
    const recall = registered.find((d) => d.name === 'recall_memory')
    const r = await recall.execute({ query: 'gitee 账号' })
    assert.ok(r.text.includes('test_account'))
    s.close()
  } finally { cleanup(dir) }
})
