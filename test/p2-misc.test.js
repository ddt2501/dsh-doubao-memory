/**
 * 便宜 P2 项回归（2026-11-28）：
 *   - Windows-only 路径拼接 → node:path（placeholders / snapshot inputs）；
 *   - 模块级单例复位（devMode / phase 标题前缀）在 dispose 时执行，热重载不残留。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expandMdRefs } from '../lib/placeholders.js'
import { dailyDir } from '../lib/snapshot/inputs.js'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'
import { isDevMode, setDevMode, resetDevMode, lastToggle } from '../lib/devmode.js'
import { getPhaseTitlePrefix, setPhaseTitlePrefix, resetPhaseTitlePrefix } from '../lib/phase-detect.js'

test('P2：expandMdRefs 用 node:path 拼接（不再写死反斜杠）', () => {
  const dataRoot = join(tmpdir(), 'doubao-data')
  const out = expandMdRefs('读 `IDENTITY\\SOUL.md` 与 `A/B.md`。', dataRoot)
  assert.ok(out.includes(`\`${join(dataRoot, 'IDENTITY', 'SOUL.md')}\``), `实际：${out}`)
  assert.ok(out.includes(`\`${join(dataRoot, 'A', 'B.md')}\``), `实际：${out}`)
  // 已是绝对路径的引用原样保留
  const abs = 'D:\\x\\y.md'
  assert.ok(expandMdRefs(`见 \`${abs}\``, dataRoot).includes(`\`${abs}\``))
})

test('P2：snapshot dailyDir 用 node:path 拼接', () => {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-inputs-'))
  try {
    const raw = join(root, 'RAW')
    mkdirSync(join(raw, 'conversations'), { recursive: true })
    assert.equal(dailyDir(raw), join(raw, 'conversations'))
    assert.equal(dailyDir(join(root, 'missing')), join(root, 'missing'))
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P2：devMode / phase 标题前缀的模块级单例可复位', () => {
  setDevMode(false, 'test-init')
  resetDevMode()
  assert.equal(isDevMode(), false)
  setDevMode(true, 'test')
  assert.equal(isDevMode(), true)
  assert.ok(lastToggle())
  resetDevMode()
  assert.equal(isDevMode(), false)
  assert.equal(lastToggle(), null, '复位后不残留 lastToggle')

  setPhaseTitlePrefix('豆包·')
  assert.equal(getPhaseTitlePrefix(), '豆包·')
  resetPhaseTitlePrefix()
  assert.equal(getPhaseTitlePrefix(), '助手·')
})

test('P2：插件 dispose 时复位单例（热重载不残留上一个人格/模式）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'singleton-reset-'))
  try {
    const host = makeHostCtx({
      tools: { guard: () => () => {}, register: () => () => {} },
      systemPrompt: { section: (def) => def },
      agents: { roots: () => [] },
      llm: { stream: () => (async function* () {})() },
    })
    plugin(host.ctx, {
      dataRoot: dir,
      stateDir: dir,
      persona: { assistantName: '豆包' },
      devMode: { enabled: true },
      proactive: { enabled: false },
      snapshot: { enabled: false },
      memory: { enabled: false },
      factMemory: { enabled: false },
      phases: { enabled: false },
    })
    assert.equal(isDevMode(), true)
    assert.equal(getPhaseTitlePrefix(), '豆包·')

    // cordis dispose 是 LIFO：倒序执行登记的 disposer
    for (const d of host.effects.splice(0).reverse()) {
      try { d() } catch { /* ignore */ }
    }
    assert.equal(isDevMode(), false, 'dispose 后 devMode 单例应复位')
    assert.equal(getPhaseTitlePrefix(), '助手·', 'dispose 后标题前缀应复位')
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

test('P2：旧实例晚于新实例 dispose 时，不得复位新实例的单例状态（热重载顺序）', () => {
  const dirA = mkdtempSync(join(tmpdir(), 'singleton-old-'))
  const dirB = mkdtempSync(join(tmpdir(), 'singleton-new-'))
  const makeHost = () => makeHostCtx({
    tools: { guard: () => () => {}, register: () => () => {} },
    systemPrompt: { section: (def) => def },
    agents: { roots: () => [] },
    llm: { stream: () => (async function* () {})() },
  })
  const mount = (host, dir, enabled, assistantName) => plugin(host.ctx, {
    dataRoot: dir,
    stateDir: dir,
    persona: { assistantName },
    devMode: { enabled },
    proactive: { enabled: false },
    snapshot: { enabled: false },
    memory: { enabled: false },
    factMemory: { enabled: false },
    phases: { enabled: false },
  })
  try {
    const hostA = makeHost()
    mount(hostA, dirA, false, '旧人格')
    const hostB = makeHost()
    mount(hostB, dirB, true, '新人格')
    assert.equal(isDevMode(), true)
    assert.equal(getPhaseTitlePrefix(), '新人格·')

    // 模拟 cordis 乱序：新实例已 apply，旧实例的 disposer 才执行
    for (const d of hostA.effects.splice(0).reverse()) {
      try { d() } catch { /* ignore */ }
    }
    assert.equal(isDevMode(), true, '旧 dispose 不得关掉新实例的 devMode')
    assert.equal(getPhaseTitlePrefix(), '新人格·', '旧 dispose 不得改掉新实例的标题前缀')

    for (const d of hostB.effects.splice(0).reverse()) {
      try { d() } catch { /* ignore */ }
    }
    assert.equal(isDevMode(), false, '最后一个实例 dispose 后应复位')
    assert.equal(getPhaseTitlePrefix(), '助手·')
  } finally {
    try { rmSync(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
    try { rmSync(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})
