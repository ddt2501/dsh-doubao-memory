/**
 * P2.6 升级便利性 · 能力探测注入回归（2026-11-28）。
 *
 * 计划 §3.7：组件按"能力探测"注入可选服务，**缺服务 ⇒ 记日志 + 优雅降级，不抛**
 * （configForms 教训：宿主没有客户端服务 ⇒ inject 回调永不执行 ⇒ 功能静默消失）。
 *
 * 本测试用真实 apply() + host doubles 验证：
 *   1. 极简宿主（几乎没有任何服务）⇒ apply 不抛，factMemory 存储仍开（它在 inject 外）；
 *   2. 缺 commands/settings ⇒ /dev /chat 不注册，但 devMode 运行时态仍生效，不抛；
 *   3. 缺 storageDomain ⇒ 搭讪走文件兜底仍挂载（domain-unavailable），不抛；
 *   4. 缺 agents/llm ⇒ 搭讪/住相/抽取不挂载，但存储仍开，不抛；
 *   5. 缺服务时记 `capability-degraded` 审计日志（静默不挂载变得可追溯）；
 *   6. 服务齐全 ⇒ 不记降级日志，命令/监听正常注册。
 *
 * ⚠️ 全程临时目录，不写活目录/用户数据；不碰 guard/住相/搭讪判定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { getFactMemoryStore } from '../lib/memory/store.js'
import { isDevMode, resetDevMode } from '../lib/devmode.js'
import { resetPhaseTitlePrefix } from '../lib/phase-detect.js'
import { resetProactiveRuntime } from '../lib/proactive/index.js'
import { makeHostCtx, makeCommandRegistry, makeSettings } from './support/host-doubles.js'

function tempDir(prefix) { return mkdtempSync(join(tmpdir(), prefix)) }
function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }
function readLog(dir) {
  const p = join(dir, 'doubao-memory.log')
  return existsSync(p) ? readFileSync(p, 'utf8') : ''
}
function baseCfg(dir) {
  return {
    dataRoot: dir, stateDir: dir,
    persona: { assistantName: '探测' },
    devMode: { enabled: true },
    proactive: { enabled: true, pollIntervalMs: 600_000, feishu: { enabled: false } },
    snapshot: { enabled: true },
    memory: { enabled: false },
    factMemory: { enabled: true, dailySafetyNet: false, extractOnIdle: true },
    phases: { enabled: false },
  }
}
function fullServices() {
  const commands = makeCommandRegistry()
  return {
    commands,
    services: {
      tools: { guard: () => () => {}, register: () => () => {} },
      systemPrompt: { section: () => () => {} },
      agents: { roots: () => [], list: () => [] },
      llm: { stream: () => (async function* () {})() },
      schedule: { list: async () => ({ items: [] }), create: async () => ({ id: 's' }), edit: async () => true },
      commands: commands.registry,
      settings: makeSettings(),
    },
  }
}

test('P2.6 能力探测：极简宿主（无服务）apply 不抛，存储仍开，降级留痕', () => {
  const dir = tempDir('dsh-cap-minimal-')
  const host = makeHostCtx({})           // 没有任何业务服务
  try {
    assert.doesNotThrow(() => plugin(host.ctx, baseCfg(dir)), '缺服务不得让 apply 抛错')
    // factMemory 的 openMemoryStore 在 inject 之外 ⇒ 仍应建库可用
    assert.ok(getFactMemoryStore(), '存储不依赖 inject 服务，缺服务仍应可用')
    const logText = readLog(dir)
    assert.ok(logText.includes('capability-degraded'), '缺服务应记降级审计日志')
    assert.ok(logText.includes('proactive'), '搭讪缺 agents/llm 应被标注')
    // inject 回调因缺服务永不执行（cordis required 语义）⇒ 没有 pre-step 监听
    assert.equal(host.listenerCount('agent/pre-step'), 0, '缺 agents/llm ⇒ 搭讪/抽取不挂载')
    host.dispose()
    assert.equal(getFactMemoryStore(), null)
  } finally {
    try { host.dispose() } catch { /* ignore */ }
    cleanup(dir)
    resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime()
  }
})

test('P2.6 能力探测：缺 commands/settings ⇒ /dev /chat 不注册，devMode 运行时仍生效，不抛', () => {
  const dir = tempDir('dsh-cap-nocmd-')
  const { services } = fullServices()
  delete services.commands
  delete services.settings
  const host = makeHostCtx(services)
  try {
    assert.doesNotThrow(() => plugin(host.ctx, baseCfg(dir)))
    assert.equal(isDevMode(), true, 'devMode 运行时态不依赖 commands 服务')
    const logText = readLog(dir)
    assert.ok(logText.includes('devmode-commands'), '缺 commands/settings 应标注 devmode-commands 降级')
    host.dispose()
  } finally {
    try { host.dispose() } catch { /* ignore */ }
    cleanup(dir)
    resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime()
  }
})

test('P2.6 能力探测：缺 storageDomain ⇒ 搭讪走文件兜底仍挂载，不抛', () => {
  const dir = tempDir('dsh-cap-nodomain-')
  const { services } = fullServices()    // 故意不提供 storageDomain
  const host = makeHostCtx(services)
  try {
    assert.doesNotThrow(() => plugin(host.ctx, baseCfg(dir)))
    // 搭讪仍挂载（agents/llm 在）⇒ 有 pre-step 监听；domain 缺席走文件兜底
    assert.ok(host.listenerCount('agent/pre-step') >= 1, '缺 storageDomain 搭讪仍应挂载（文件兜底）')
    const proactiveLog = join(dir, 'proactive.log')
    const plog = existsSync(proactiveLog) ? readFileSync(proactiveLog, 'utf8') : ''
    assert.ok(plog.includes('domain-unavailable') || plog.includes('"mount"'), '搭讪应挂载并记 domain 兜底/挂载日志')
    host.dispose()
  } finally {
    try { host.dispose() } catch { /* ignore */ }
    cleanup(dir)
    resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime()
  }
})

test('P2.6 能力探测：缺 agents/llm ⇒ 搭讪/住相/抽取不挂载，存储仍开，不抛', () => {
  const dir = tempDir('dsh-cap-nollm-')
  const { services } = fullServices()
  delete services.agents
  delete services.llm
  const host = makeHostCtx(services)
  try {
    assert.doesNotThrow(() => plugin(host.ctx, baseCfg(dir)))
    assert.ok(getFactMemoryStore(), '存储仍开（不依赖 agents/llm）')
    assert.equal(host.listenerCount('agent/pre-step'), 0, '缺 agents/llm ⇒ 事件驱动子系统不挂载')
    const logText = readLog(dir)
    assert.ok(logText.includes('capability-degraded'), '应记降级日志')
    host.dispose()
  } finally {
    try { host.dispose() } catch { /* ignore */ }
    cleanup(dir)
    resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime()
  }
})

test('P2.6 能力探测：服务齐全 ⇒ 不记降级日志，命令/监听正常注册', () => {
  const dir = tempDir('dsh-cap-full-')
  const { services, commands } = fullServices()
  const host = makeHostCtx(services)
  try {
    plugin(host.ctx, baseCfg(dir))
    assert.ok(commands.registered().includes('dev'), '服务齐全 ⇒ dev 命令注册')
    assert.ok(commands.registered().includes('chat'), 'chat 命令注册')
    assert.ok(host.listenerCount('agent/pre-step') >= 1, '搭讪/抽取监听注册')
    const logText = readLog(dir)
    assert.ok(!logText.includes('capability-degraded'), '服务齐全不应记降级日志')
    host.dispose()
  } finally {
    try { host.dispose() } catch { /* ignore */ }
    cleanup(dir)
    resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime()
  }
})