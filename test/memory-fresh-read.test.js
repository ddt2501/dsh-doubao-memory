/**
 * S1 读新鲜回归测试（2026-11-28，修 Bug2：运行中 recall_memory/memory_get 读 stale）。
 *
 * 覆盖：
 *   1. 跨连接可见性：写连接常驻不关，**现开只读连接**立即 get/listGists 读到已提交写
 *      （模拟跨进程/长连接 stale 场景——新连接对缓存语句与模块单例两种成因都免疫）。
 *   2. recall_memory / memory_get 走 fresh 路径：即使 getStore() 给的是"stale 主 store"
 *      （listGists 空 / get null），工具仍经 dbPath 现开只读连接读到数据。
 *   3. 强化仍走主 store（best-effort）；dbPath 缺失/打不开时回退主 store。
 *
 * 跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openMemoryStore } from '../lib/memory/store.js'
import { mountFactMemoryTools } from '../lib/memory/tools.js'

const mem = (over = {}) => ({
  subject: '用户', predicate: 'open_id', object: 'ou_fresh_0001',
  type: 'fact', source_ref: 'session/test-fresh', quote: '我的 open_id 是 ou_fresh_0001',
  confidence: 0.9, ...over,
})

function tmpDb() {
  const dir = mkdtempSync(join(tmpdir(), 'freshread-'))
  return { dir, dbPath: join(dir, 'memory.db') }
}

/** 最小 scope 双打：tools.register 收定义，systemPrompt.section 空操作。 */
function makeScope() {
  const tools = new Map()
  return {
    tools: { register: (def) => { tools.set(def.name, def) } },
    systemPrompt: { section: () => {} },
    _tools: tools,
  }
}

/** "stale 主 store"双打：读全空（模拟运行进程里的 stale 句柄），强化可记账。 */
function makeStaleMain() {
  const calls = { reinforce: [], listGists: 0, get: 0 }
  return {
    calls,
    store: {
      listGists: () => { calls.listGists++; return [] },
      get: () => { calls.get++; return null },
      reinforceById: (id) => { calls.reinforce.push(id); return null },
    },
  }
}

test('fresh: 写连接常驻，现开只读连接立即读到已提交写（get + listGists）', () => {
  const { dir, dbPath } = tmpDb()
  try {
    const writer = openMemoryStore(dbPath)          // 长寿命写连接，不关
    const id = writer.insert(mem())

    // 写之前开的旧只读连接（缓存语句已预热）——对应 bug 场景里的长寿命句柄
    const old = openMemoryStore(dbPath, { readonly: true })
    old.get(id)                                     // 预热缓存 getStmt
    old.listGists()

    // 写之后**现开**的只读连接：必须立即看到（WAL 读者见已提交写）
    const fresh = openMemoryStore(dbPath, { readonly: true })
    const row = fresh.get(id)
    assert.ok(row, 'fresh 连接 get 应命中')
    assert.equal(row.object, 'ou_fresh_0001')
    assert.equal(row.quote, '我的 open_id 是 ou_fresh_0001')
    const gists = fresh.listGists()
    assert.equal(gists.length, 1)
    assert.equal(gists[0].id, id)
    fresh.close()

    // 再写一条，再开一个 fresh：同样立即可见（写连接仍常驻）
    const id2 = writer.insert(mem({ predicate: 'gitee', object: 'test_account', quote: 'gitee 账号是 test_account' }))
    const fresh2 = openMemoryStore(dbPath, { readonly: true })
    assert.ok(fresh2.get(id2), '第二次写后 fresh 连接也应命中')
    assert.equal(fresh2.listGists().length, 2)
    fresh2.close()
    old.close()
    writer.close()
  } finally { cleanup(dir) }
})

test('fresh: recall_memory 经 dbPath 现开只读连接——stale 主 store 读空也不影响', async () => {
  const { dir, dbPath } = tmpDb()
  try {
    const writer = openMemoryStore(dbPath)
    const id = writer.insert(mem())

    const scope = makeScope()
    const main = makeStaleMain()
    mountFactMemoryTools(scope, () => main.store, dbPath)
    const recall = scope._tools.get('recall_memory')
    assert.ok(recall, 'recall_memory 已注册')

    const r = await recall.execute({ query: '用户的 open_id' })
    assert.ok(r.count >= 1, `fresh 路径应召回（stale 主 store 读空）: ${JSON.stringify(r)}`)
    assert.ok(r.text.includes('ou_fresh_0001'))
    // 强化走主 store（best-effort），不是只读连接
    assert.deepEqual(main.calls.reinforce, [id])
    writer.close()
  } finally { cleanup(dir) }
})

test('fresh: memory_get 经 dbPath 现开只读连接——stale 主 store get null 也不影响', async () => {
  const { dir, dbPath } = tmpDb()
  try {
    const writer = openMemoryStore(dbPath)
    const id = writer.insert(mem())

    const scope = makeScope()
    const main = makeStaleMain()
    mountFactMemoryTools(scope, () => main.store, dbPath)
    const getTool = scope._tools.get('memory_get')

    const r = await getTool.execute({ id })
    assert.equal(r.found, true)
    assert.ok(r.text.includes('ou_fresh_0001'))
    assert.ok(r.text.includes('session/test-fresh'), '全量应含出处')
    assert.ok(r.text.includes('我的 open_id 是 ou_fresh_0001'), '全量应含原话')

    const miss = await getTool.execute({ id: 99999 })
    assert.equal(miss.found, false)
    writer.close()
  } finally { cleanup(dir) }
})

test('fresh: dbPath 缺失 ⇒ 回退主 store（旧行为兼容）', async () => {
  const { dir, dbPath } = tmpDb()
  try {
    const writer = openMemoryStore(dbPath)
    const id = writer.insert(mem())

    const scope = makeScope()
    mountFactMemoryTools(scope, () => writer)   // 无第三参
    const r = await scope._tools.get('recall_memory').execute({ query: 'open_id' })
    assert.ok(r.count >= 1)
    const g = await scope._tools.get('memory_get').execute({ id })
    assert.equal(g.found, true)
    writer.close()
  } finally { cleanup(dir) }
})

test('fresh: dbPath 打不开（库不存在）⇒ 回退主 store，不抛', async () => {
  const { dir, dbPath } = tmpDb()
  try {
    const writer = openMemoryStore(dbPath)
    const id = writer.insert(mem())

    const scope = makeScope()
    const badPath = join(dir, 'no-such-dir', 'missing.db')
    mountFactMemoryTools(scope, () => writer, badPath)
    const r = await scope._tools.get('recall_memory').execute({ query: 'open_id' })
    assert.ok(r.count >= 1, '回退主 store 仍应召回')
    const g = await scope._tools.get('memory_get').execute({ id })
    assert.equal(g.found, true)
    writer.close()
  } finally { cleanup(dir) }
})

test('fresh: 主 store 缺席且 dbPath 可读 ⇒ 工具仍可用（只读路径不依赖主 store）', async () => {
  const { dir, dbPath } = tmpDb()
  try {
    const writer = openMemoryStore(dbPath)
    const id = writer.insert(mem())
    writer.close()   // 主 store 已关 ⇒ getStore() 返回 null

    const scope = makeScope()
    mountFactMemoryTools(scope, () => null, dbPath)
    const r = await scope._tools.get('recall_memory').execute({ query: 'open_id' })
    assert.ok(r.count >= 1)
    const g = await scope._tools.get('memory_get').execute({ id })
    assert.equal(g.found, true)
  } finally { cleanup(dir) }
})

// 尽力清理：Windows 下 SQLite WAL/SHM 关闭后可能短暂持锁，清理失败不应判测试失败
function cleanup(d) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }