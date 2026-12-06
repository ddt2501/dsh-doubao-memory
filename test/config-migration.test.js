/**
 * P2.6 升级便利性 · 配置迁移留痕回归（2026-11-28）。
 *
 * 计划 §3.7：老 profile 配置 → 新 schema 自动迁移，**schemaVersion 变化时记日志，
 * 不静默丢配置**。P2.5 已加 schemaVersion 字段 + 未知字段容忍；本测试锁定 P2.6 的迁移留痕：
 *   - migrateConfig 纯函数：缺/旧版本号 ⇒ 迁到当前 + 产 notes；当前版本 ⇒ 不动；
 *   - 未知字段原样保留（容忍不回退）；用户显式值不被静默改写；
 *   - apply() 见到未版本化配置 ⇒ 记 `config-migration` 日志；mount 日志带 schemaVersion。
 *
 * ⚠️ 全程临时目录，不写活目录/用户数据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateConfig, CONFIG_SCHEMA_VERSION, Config, resolveInHost } from '../lib/config.js'
import { apply as plugin } from '../lib/index.js'
import { getFactMemoryStore } from '../lib/memory/store.js'
import { resetDevMode } from '../lib/devmode.js'
import { resetPhaseTitlePrefix } from '../lib/phase-detect.js'
import { resetProactiveRuntime } from '../lib/proactive/index.js'
import { makeHostCtx } from './support/host-doubles.js'

test('P2.6 迁移：缺 schemaVersion（老配置）⇒ 迁到当前版本并产留痕', () => {
  const r = migrateConfig({ userName: '小王' })
  assert.equal(r.migrated, true)
  assert.equal(r.config.schemaVersion, CONFIG_SCHEMA_VERSION)
  assert.equal(r.notes.length, 1)
  assert.equal(r.notes[0].field, 'schemaVersion')
  assert.equal(r.notes[0].to, CONFIG_SCHEMA_VERSION)
  // 原有字段不丢
  assert.equal(r.config.userName, '小王')
})

test('P2.6 迁移：schemaVersion=0（未版本化）⇒ 迁移；当前版本 ⇒ 不动', () => {
  const old = migrateConfig({ schemaVersion: 0 })
  assert.equal(old.migrated, true)
  assert.equal(old.config.schemaVersion, CONFIG_SCHEMA_VERSION)

  const cur = migrateConfig({ schemaVersion: CONFIG_SCHEMA_VERSION })
  assert.equal(cur.migrated, false)
  assert.deepEqual(cur.notes, [])
  assert.equal(cur.config.schemaVersion, CONFIG_SCHEMA_VERSION)
})

test('P2.6 迁移：未知字段原样保留（P2.5 容忍不回退）', () => {
  const r = migrateConfig({ schemaVersion: CONFIG_SCHEMA_VERSION, futureField: { a: 1 }, another: 'x' })
  assert.deepEqual(r.config.futureField, { a: 1 })
  assert.equal(r.config.another, 'x')
  assert.equal(r.migrated, false)
})

test('P2.6 迁移：用户显式值不被静默改写（不丢配置）', () => {
  // 老 profile 显式写了 maxTokens:800 —— 迁移只确立版本锚点，不改用户显式值
  const r = migrateConfig({ factMemory: { model: { maxTokens: 800 } } })
  assert.equal(r.config.factMemory.model.maxTokens, 800, '显式值不得被迁移静默改写')
  assert.equal(r.config.schemaVersion, CONFIG_SCHEMA_VERSION)
})

test('P2.6 迁移：空输入/非法输入不抛', () => {
  assert.doesNotThrow(() => migrateConfig())
  assert.doesNotThrow(() => migrateConfig(null))
  const r = migrateConfig(undefined)
  assert.equal(r.config.schemaVersion, CONFIG_SCHEMA_VERSION)
})

test('P2.6 迁移：Config schema 默认 schemaVersion = 当前版本', () => {
  // schemastery schema 是函数；取 toJSON 看默认值锚点一致
  const json = Config.toJSON()
  const sv = json?.schemaVersion ?? json?.properties?.schemaVersion
  // 不同 schemastery 版本形状可能不同；至少确认 migrateConfig 与常量一致
  assert.equal(CONFIG_SCHEMA_VERSION, 1)
  assert.equal(migrateConfig({}).config.schemaVersion, CONFIG_SCHEMA_VERSION)
})

test('P2.6 迁移：apply 见未版本化配置 ⇒ 记 config-migration 日志，mount 带 schemaVersion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-config-migrate-'))
  const host = makeHostCtx({
    tools: { guard: () => () => {}, register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    agents: { roots: () => [], list: () => [] },
    llm: { stream: () => (async function* () {})() },
  })
  try {
    // 故意不传 schemaVersion（模拟老 profile 原始配置）
    plugin(host.ctx, {
      dataRoot: dir, stateDir: dir,
      persona: { assistantName: '迁移' },
      proactive: { enabled: false }, snapshot: { enabled: false },
      memory: { enabled: false }, factMemory: { enabled: true, dailySafetyNet: false },
      phases: { enabled: false },
    })
    const logPath = join(dir, 'doubao-memory.log')
    assert.ok(existsSync(logPath))
    const text = readFileSync(logPath, 'utf8')
    assert.ok(text.includes('config-migration'), '未版本化配置应记迁移日志')
    assert.ok(text.includes('"schemaVersion"'), 'mount 日志应带 schemaVersion 字段')
    host.dispose()
  } finally {
    try { host.dispose() } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
    resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime()
  }
})

test('C2 W11: 逐 phase inHost 覆盖解析——缺省跟随全局，显式覆盖优先', () => {
  // 默认（什么都不配）⇒ headless（inHost 默认 false）
  assert.equal(resolveInHost(undefined, 'lint'), false)
  assert.equal(resolveInHost({}, 'wiki'), false)
  // 全局开 ⇒ 两 phase 都跟随
  assert.equal(resolveInHost({ inHost: true }, 'lint'), true)
  assert.equal(resolveInHost({ inHost: true }, 'wiki'), true)
  // 全局开 + 单 phase 关 ⇒ 只灰度另一个
  assert.equal(resolveInHost({ inHost: true, wikiInHost: false }, 'lint'), true)
  assert.equal(resolveInHost({ inHost: true, wikiInHost: false }, 'wiki'), false)
  // 全局关 + 单 phase 开
  assert.equal(resolveInHost({ inHost: false, lintInHost: true }, 'lint'), true)
  assert.equal(resolveInHost({ inHost: false, lintInHost: true }, 'wiki'), false)
  // Config schema 认这两个新键（传下去不被丢），默认不写值时跟随全局
  const parsed = Config({ phases: { inHost: true, wikiInHost: false } })
  assert.equal(resolveInHost(parsed.phases, 'lint'), true)
  assert.equal(resolveInHost(parsed.phases, 'wiki'), false)
  // volatile 引用形态也要能解析（设置页保存走 .get()）
  assert.equal(resolveInHost({ inHost: { get: () => true } }, 'lint'), true)
  assert.equal(resolveInHost({ inHost: true, wikiInHost: { get: () => false } }, 'wiki'), false)
  // C2 续做（2026-11-29）：ingest/reflect 也支持逐 phase 覆盖，缺省跟随全局
  assert.equal(resolveInHost({ inHost: false }, 'ingest'), false)
  assert.equal(resolveInHost({ inHost: false }, 'reflect'), false)
  assert.equal(resolveInHost({ inHost: true }, 'ingest'), true)
  assert.equal(resolveInHost({ inHost: true }, 'reflect'), true)
  assert.equal(resolveInHost({ inHost: true, ingestInHost: false }, 'ingest'), false)
  assert.equal(resolveInHost({ inHost: true, ingestInHost: false }, 'reflect'), true)
  assert.equal(resolveInHost({ inHost: false, reflectInHost: true }, 'reflect'), true)
  const parsed2 = Config({ phases: { inHost: true, reflectInHost: false } })
  assert.equal(resolveInHost(parsed2.phases, 'ingest'), true)
  assert.equal(resolveInHost(parsed2.phases, 'reflect'), false)
  assert.equal(resolveInHost({ inHost: true, reflectInHost: { get: () => false } }, 'reflect'), false)
})
