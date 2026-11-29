/**
 * 记忆导出单测（v1.1.0 · P3）：固化判据 / 导出行 / 浏览视图 / export CLI。
 * 2026-11-28 · P2-F3：可配闸门（Config 默认 / 配置文件传递 / CLI 优先）+ 降级出口。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { openMemoryStore } from '../lib/memory/store.js'
import {
  selectSolidified, selectDegraded, exportRow, buildFactView, resolveSolidify,
  SOLIDIFIED_DEFAULTS, SOLIDIFY_CONFIG_DEFAULTS, DEGRADED_LIMIT,
} from '../lib/memory/export.js'
import { Config } from '../lib/config.js'
import { PACKAGE_ROOT } from '../lib/paths.js'

const T0 = Date.parse('2026-11-22T00:00:00Z')
const DAY = 86_400_000
const SCRIPT = join(PACKAGE_ROOT, 'RUNTIME', 'scripts', 'memory-export.mjs')

const mem = (over = {}) => ({
  subject: '用户', predicate: 'open_id', object: 'ou_aaa',
  type: 'fact', source_ref: 'RAW/conversations/2026-11-21', quote: 'open_id 是 ou_aaa',
  confidence: 0.9, ...over,
})

function tmpDb() {
  const dir = mkdtempSync(join(tmpdir(), 'memexport-'))
  return { dir, dbPath: join(dir, 'memory.db') }
}

test('export: 固化判据——重要度/命中次数/年龄三者都要过', () => {
  const base = { status: 'active', valid_to: null, importance: 0.7, recall_count: 3, created_at: new Date(T0 - 10 * DAY).toISOString() }
  const now = T0
  assert.equal(selectSolidified([base], {}, now).length, 1)
  assert.equal(selectSolidified([{ ...base, importance: 0.5 }], {}, now).length, 0)
  assert.equal(selectSolidified([{ ...base, recall_count: 1 }], {}, now).length, 0)
  assert.equal(selectSolidified([{ ...base, created_at: new Date(T0 - 3 * DAY).toISOString() }], {}, now).length, 0)
  assert.equal(selectSolidified([{ ...base, status: 'dormant' }], {}, now).length, 0)
  assert.equal(selectSolidified([{ ...base, valid_to: new Date(T0).toISOString() }], {}, now).length, 0)
  // 显式放宽（手工早期抽象）
  assert.equal(selectSolidified([{ ...base, recall_count: 0, created_at: new Date(T0).toISOString() }], { minRecall: 0, minAgeDays: 0 }, now).length, 1)
  assert.deepEqual(SOLIDIFIED_DEFAULTS, { minImportance: 0.6, minRecall: 2, minAgeDays: 7 })
})

test('export: exportRow 带 id 与出处，不带内部衰减字段', () => {
  const row = exportRow({ id: 7, subject: 's', predicate: 'p', object: 'o', type: 'fact', source_ref: 'r', quote: 'q', importance: 0.7, recall_count: 2, created_at: 'c', stability: 365, forget_stage: 0 })
  assert.equal(row.id, 7)
  assert.equal(row.source_ref, 'r')
  assert.equal(row.quote, 'q')
  assert.equal(row.stability, undefined)
  assert.equal(row.forget_stage, undefined)
})

test('export: buildFactView 计数 + 按重要度排序 + 只列当前有效', () => {
  const { dir, dbPath } = tmpDb()
  try {
    const s = openMemoryStore(dbPath)
    const a = s.insert(mem({ importance: 0.5 }), T0)
    const b = s.insert(mem({ predicate: '偏好', object: '冷硬', type: 'preference', importance: 0.9, quote: '喜欢冷硬' }), T0)
    const c = s.supersede(a, mem({ object: 'ou_bbb', quote: '更正 ou_bbb' }), T0)   // a 作废，c 新增
    const view = buildFactView(s, { now: T0 })
    s.close()   // 先关库再断言，避免断言失败时句柄未释放
    assert.equal(view.total, 3)          // 历史保留：a(作废) + b + c
    assert.equal(view.count, 2)          // 只列当前有效：b + c
    assert.equal(view.facts[0].id, b)    // 重要度高的在前（0.9 > 0.74）
    assert.ok(!view.facts.some((f) => f.id === a))
    assert.equal(view.facts[0].recallCount, 0)
    // P2-F3：闸门状态可见——不传 solidify ⇒ 库级严格默认，新库 rc=0 ⇒ 固化候选 0
    assert.deepEqual(view.solidify, SOLIDIFIED_DEFAULTS)
    assert.equal(view.solidifiedCount, 0)
  } finally { cleanup(dir) }
})

test('export: buildFactView 传 solidify ⇒ 固化候选数按配置闸门算（P2-F3）', () => {
  const { dir, dbPath } = tmpDb()
  try {
    const s = openMemoryStore(dbPath)
    s.insert(mem({ importance: 0.7 }), T0 - 10 * DAY)
    s.insert(mem({ predicate: '偏好', object: '冷硬', type: 'preference', importance: 0.9, quote: '喜欢冷硬' }), T0 - 10 * DAY)
    const relaxed = buildFactView(s, { now: T0, solidify: { minRecall: 0, minAgeDays: 3 } })
    s.close()
    assert.equal(relaxed.solidifiedCount, 2)
    assert.equal(relaxed.solidify.minRecall, 0)
    assert.equal(relaxed.solidify.minAgeDays, 3)
    assert.equal(relaxed.solidify.minImportance, 0.6)   // 未覆盖项回落库级默认
  } finally { cleanup(dir) }
})

function runCli({ flag = true, seed, extraArgs = [], config = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'export-cli-'))
  const stateDir = join(dir, 'RUNTIME', 'state')
  mkdirSync(stateDir, { recursive: true })
  if (flag) writeFileSync(join(stateDir, 'fact-memory.enabled'), 'on', 'utf8')
  // 宿主写的闸门配置文件（P2-F3）：null = 不写（回落库级严格默认）
  if (config) writeFileSync(join(stateDir, 'fact-memory.config.json'), JSON.stringify(config), 'utf8')
  const dbPath = join(dir, 'RUNTIME', 'memory', 'memory.db')
  if (seed) {
    const s = openMemoryStore(dbPath)
    seed(s)
    s.close()
  }
  const outFile = join(dir, 'out.json')
  const r = spawnSync(process.execPath, [SCRIPT, '--data-root', dir, '--out', outFile, ...extraArgs], { stdio: 'ignore' })
  let out = null
  try { out = JSON.parse(readFileSync(outFile, 'utf8')) } catch { /* ignore */ }
  return { dir, out, status: r.status }
}

test('export cli: 无 flag → gated', () => {
  const { dir, out, status } = runCli({ flag: false })
  try {
    assert.equal(status, 0)
    assert.equal(out.gated, true)
    assert.deepEqual(out.memories, [])
  } finally { cleanup(dir) }
})

test('export cli: 默认固化判据保守（0 固化 ⇒ 降级出口），放宽后出固化候选', () => {
  const seed = (s) => { s.insert(mem({ importance: 0.7 }), T0 - 10 * DAY) }
  // 新库 recall_count=0 ⇒ 默认判据下无固化候选 ⇒ P2-F3 降级出口（不再空手）
  const strict = runCli({ seed })
  try {
    assert.equal(strict.out.degraded, true)
    assert.equal(strict.out.count, 1)
    assert.equal(strict.out.memories[0].solidified, false)
  } finally { cleanup(strict.dir) }
  // 显式放宽 ⇒ 出固化候选，且带 id 供引用
  const relaxed = runCli({ seed, extraArgs: ['--min-recall', '0', '--min-age-days', '0'] })
  try {
    assert.equal(relaxed.out.count, 1)
    assert.equal(relaxed.out.degraded, false)
    assert.equal(relaxed.out.memories[0].solidified, true)
    assert.equal(relaxed.out.memories[0].id, 1)
    assert.ok(relaxed.out.memories[0].source_ref)
  } finally { cleanup(relaxed.dir) }
})

test('export cli: --mode all 出全部当前有效', () => {
  const seed = (s) => {
    s.insert(mem(), T0)
    s.insert(mem({ predicate: '偏好', object: '冷硬', type: 'preference', quote: '喜欢冷硬' }), T0)
  }
  const { dir, out } = runCli({ seed, extraArgs: ['--mode', 'all'] })
  try {
    assert.equal(out.mode, 'all')
    assert.equal(out.count, 2)
  } finally { cleanup(dir) }
})
// ── P2-F3：可配闸门 + 降级出口 ─────────────────────────────────────

test('config: factMemory.solidify 默认 0.6/0/3，三参均 volatile（P2-F3）', () => {
  assert.deepEqual(SOLIDIFY_CONFIG_DEFAULTS, { minImportance: 0.6, minRecall: 0, minAgeDays: 3 })
  const cfg = Config({})
  const s = cfg.factMemory.solidify
  // volatile 字段在 schema 里是引用（.get() 现读）；非 volatile 是普通值
  assert.equal(typeof s.minImportance.get, 'function', 'minImportance 应 volatile')
  assert.equal(typeof s.minRecall.get, 'function', 'minRecall 应 volatile')
  assert.equal(typeof s.minAgeDays.get, 'function', 'minAgeDays 应 volatile')
  assert.equal(s.minImportance.get(), 0.6)
  assert.equal(s.minRecall.get(), 0, 'minRecall 起步必须 0（活库 rc 全 0，设 1 仍 0 产出）')
  assert.equal(s.minAgeDays.get(), 3)
})

test('export: resolveSolidify 优先级——后源覆盖前源，非法值忽略（P2-F3）', () => {
  assert.deepEqual(resolveSolidify(), SOLIDIFIED_DEFAULTS)
  assert.deepEqual(resolveSolidify(null, undefined), SOLIDIFIED_DEFAULTS)
  assert.deepEqual(
    resolveSolidify({ minImportance: 0.6, minRecall: 0, minAgeDays: 3 }),
    { minImportance: 0.6, minRecall: 0, minAgeDays: 3 },
  )
  // CLI（后源）覆盖配置文件（前源）
  assert.deepEqual(
    resolveSolidify({ minRecall: 0, minAgeDays: 3 }, { minRecall: 2 }),
    { minImportance: 0.6, minRecall: 2, minAgeDays: 3 },
  )
  // 负数 / NaN / 非数一律忽略；0 是合法值
  assert.deepEqual(resolveSolidify({ minRecall: -1, minAgeDays: NaN, minImportance: 'x' }), SOLIDIFIED_DEFAULTS)
  assert.equal(resolveSolidify({ minRecall: 0 }).minRecall, 0)
})

test('export: selectDegraded 按重要度 top-N、只列当前有效、上限 ≤20（P2-F3）', () => {
  const mk = (i, over = {}) => ({ id: i, status: 'active', valid_to: null, importance: i / 100, ...over })
  const facts = Array.from({ length: 25 }, (_, i) => mk(i + 1))
  const got = selectDegraded(facts)
  assert.equal(DEGRADED_LIMIT, 20)
  assert.equal(got.length, 20)
  assert.equal(got[0].id, 25, '重要度最高的在前')
  assert.equal(got[19].id, 6)
  // 沉底/作废的不进降级候选
  const mixed = [...facts, mk(99, { status: 'dormant' }), mk(100, { valid_to: '2026-01-01T00:00:00Z' })]
  assert.equal(selectDegraded(mixed).length, 20)
  assert.ok(!selectDegraded(mixed).some((m) => m.id === 99 || m.id === 100))
  assert.equal(selectDegraded(facts, { limit: 5 }).length, 5)
  assert.equal(selectDegraded(null).length, 0)
  assert.equal(facts[0].id, 1, '不修改输入')
})

test('export cli: 读宿主配置文件——新默认(0.6/0/3)出候选，不再恒 0（P2-F3）', () => {
  const seed = (s) => { s.insert(mem({ importance: 0.7 }), T0 - 10 * DAY) }
  const config = { solidify: { minImportance: 0.6, minRecall: 0, minAgeDays: 3 } }
  const { dir, out } = runCli({ seed, config })
  try {
    assert.equal(out.count, 1)
    assert.equal(out.degraded, false)
    assert.equal(out.memories[0].solidified, true)
    assert.deepEqual(out.solidify, config.solidify)
    assert.equal(out.memories[0].id, 1)
  } finally { cleanup(dir) }
})

test('export cli: CLI 旗标最高优先，覆盖配置文件（P2-F3）', () => {
  const seed = (s) => { s.insert(mem({ importance: 0.7 }), T0 - 10 * DAY) }
  const config = { solidify: { minImportance: 0.6, minRecall: 0, minAgeDays: 3 } }
  const { dir, out } = runCli({ seed, config, extraArgs: ['--min-recall', '2'] })
  try {
    assert.equal(out.solidify.minRecall, 2, 'CLI 应覆盖配置文件的 0')
    assert.equal(out.solidify.minAgeDays, 3, '未覆盖项仍来自配置文件')
    // rc=0 过不了 CLI 的 2 ⇒ 固化 0 ⇒ 走降级出口
    assert.equal(out.degraded, true)
    assert.equal(out.memories[0].solidified, false)
  } finally { cleanup(dir) }
})

test('export cli: 严格闸门 0 候选 ⇒ 降级 top-N（degraded:true / solidified:false / ≤20）（P2-F3）', () => {
  const seed = (s) => {
    for (let i = 0; i < 25; i++) {
      s.insert(mem({ predicate: `p${i}`, object: `o${i}`, quote: `q${i}`, importance: 0.5 + i / 100 }), T0 - 10 * DAY)
    }
  }
  const { dir, out } = runCli({ seed })   // 无配置文件 ⇒ 库级严格默认（rc≥2）⇒ 固化 0
  try {
    assert.equal(out.degraded, true)
    assert.equal(out.count, 20, '降级上限 20')
    assert.ok(out.memories.every((m) => m.solidified === false))
    assert.equal(out.memories[0].importance, 0.74, '按重要度降序')
  } finally { cleanup(dir) }
  // --limit 更小则从之
  const small = runCli({ seed, extraArgs: ['--limit', '5'] })
  try {
    assert.equal(small.out.degraded, true)
    assert.equal(small.out.count, 5)
  } finally { cleanup(small.dir) }
})

test('export cli: 坏配置文件不抛——回落库级默认（P2-F3）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'export-cli-'))
  const stateDir = join(dir, 'RUNTIME', 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'fact-memory.enabled'), 'on', 'utf8')
  writeFileSync(join(stateDir, 'fact-memory.config.json'), '{bad json', 'utf8')
  const dbPath = join(dir, 'RUNTIME', 'memory', 'memory.db')
  const s = openMemoryStore(dbPath)
  s.insert(mem({ importance: 0.7 }), T0 - 10 * DAY)
  s.close()
  const outFile = join(dir, 'out.json')
  const r = spawnSync(process.execPath, [SCRIPT, '--data-root', dir, '--out', outFile], { stdio: 'ignore' })
  try {
    assert.equal(r.status, 0)
    const out = JSON.parse(readFileSync(outFile, 'utf8'))
    assert.deepEqual(out.solidify, SOLIDIFIED_DEFAULTS)
    assert.equal(out.degraded, true)   // 严格默认 rc≥2 ⇒ 0 固化 ⇒ 降级
  } finally { cleanup(dir) }
})

// 尽力清理：Windows 下 SQLite WAL/SHM 关闭后可能短暂持锁，清理失败不应判测试失败
function cleanup(d) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }
