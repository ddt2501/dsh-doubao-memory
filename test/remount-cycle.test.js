/**
 * P2.6 升级便利性 · 热重载无泄漏回归（2026-11-28）。
 *
 * 计划 docs/PLAN-full-review-isolation.md §3.7 的硬指标：
 *   **连续 mount→dispose 3 次，无泄漏、状态正确。**
 *
 * 用 host doubles（test/support/host-doubles.js，真实 cordis effect/inject 语义）
 * 跑**真实 apply()**，每次挂载用**新的 ctx**（模拟 HMR 新 fiber），而 ESM 模块级单例
 * 跨 ctx 存活 —— 这正是热重载泄漏的载体。每次 dispose 后断言：
 *   - 定时器清 / 连接关 / 监听摘 / 模块单例复位；
 *   - 第 3 次 mount 状态正确（不残留旧实例）。
 *
 * 覆盖的跨挂载单例（任务点名）：
 *   - memory/store.js currentStore（身份守卫复位）
 *   - proactive/index.js inFlight / seenHumanMessageIds / deliveryChain
 *   - proactive/feishu.js tokenCache
 *   - proactive/material.js + themes.js + snapshot/inputs.js mtime 缓存
 *   - devmode.js enabled / lastToggleRecord、phase-detect.js phaseTitlePrefix
 *   - memory-system.js pendingCleanup（remount disarm，不跨挂载累积）
 *   - phases/service.js 一次性定时器（dispose 清，卸载后不再起 phase）
 *
 * ⚠️ 不碰 guard/住相/搭讪判定逻辑：本测试只验证生命周期与单例复位。
 * ⚠️ 全程写临时目录（mkdtemp + 临时 DSH_HOME），不写活目录/用户数据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { getFactMemoryStore } from '../lib/memory/store.js'
import { isDevMode, resetDevMode } from '../lib/devmode.js'
import { getPhaseTitlePrefix, resetPhaseTitlePrefix } from '../lib/phase-detect.js'
import { proactiveRuntimeStats, resetProactiveRuntime } from '../lib/proactive/index.js'
import { tokenCacheSize, invalidateToken } from '../lib/proactive/feishu.js'
import { materialCacheSize, clearMaterialCache } from '../lib/proactive/material.js'
import { themesCacheSize, clearThemesCache } from '../lib/proactive/themes.js'
import { inputsCacheSize, clearInputsCache } from '../lib/snapshot/inputs.js'
import { disarmPhaseCleanup } from '../lib/memory-system.js'
import { makeHostCtx, makeCommandRegistry, makeSettings } from './support/host-doubles.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 临时 DSH_HOME（隔离；不指真实 home）。每个测试自带临时目录。 */
function withTempHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-remount-home-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try { return fn(home) } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
}

/**
 * 造一套宿主服务双打 + 观测点。所有写操作只落临时目录。
 * llm.stream 计数用于"卸载后定时器不再烧 LLM"断言。
 */
function makeServices() {
  const commands = makeCommandRegistry()
  const settings = makeSettings()
  const sections = []
  const guards = []
  const scheduleCalls = []
  let llmCalls = 0
  const services = {
    tools: { guard: (fn) => { guards.push(fn); return () => {} }, register: () => () => {} },
    systemPrompt: { section: (def) => { sections.push(def); return () => {} } },
    agents: { roots: () => [], list: () => [] },
    llm: { stream: () => { llmCalls += 1; return (async function* () {})() } },
    schedule: {
      list: async () => ({ items: [] }),
      create: async (spec) => { scheduleCalls.push({ op: 'create', spec }); return { id: `sched-${scheduleCalls.length}` } },
      edit: async (arg) => { scheduleCalls.push({ op: 'edit', arg }); return true },
    },
    commands: commands.registry,
    settings,
  }
  return { services, commands, settings, sections, guards, scheduleCalls, llmCalls: () => llmCalls }
}

/** 广覆盖配置：factMemory/proactive/snapshot/devMode 开；memory/phases 关（避免异步调度/真子进程）。 */
function cfg(dir, assistant = '豆包') {
  return {
    dataRoot: dir,
    stateDir: dir,
    persona: { assistantName: assistant },
    devMode: { enabled: true },
    proactive: { enabled: true, pollIntervalMs: 600_000, feishu: { enabled: false } },
    snapshot: { enabled: true },
    memory: { enabled: false },
    factMemory: { enabled: true, dailySafetyNet: false, extractOnIdle: true },
    phases: { enabled: false },
  }
}

/** 一个顶层真人 agent（header.delegationDepth=0 ⇒ isRootAgent true）。 */
function humanAgent(id = 'session-remount') {
  return { id, status: 'idle', session: { header: { delegationDepth: 0 }, deriveMessages: () => [] } }
}
const humanMsg = (id) => ({ id, role: 'user', content: [{ type: 'text', text: '记一下我的偏好' }], source: { kind: 'user' } })

test('P2.6 核心：连续 mount→dispose 3 次，单例复位/监听摘/store 关/状态正确', () => withTempHome(() => {
  // 复位起点，避免别的测试残留影响首轮断言
  resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime(); clearInputsCache()

  const dirs = []
  const hosts = []
  try {
    for (let cycle = 1; cycle <= 3; cycle++) {
      const dir = mkdtempSync(join(tmpdir(), `dsh-remount-${cycle}-`))
      dirs.push(dir)
      const { services, commands } = makeServices()
      const host = makeHostCtx(services)
      hosts.push(host)

      // ── mount ──
      plugin(host.ctx, cfg(dir, `豆包${cycle}`))

      // 挂载态正确：store 可用、devMode 开、标题前缀跟随当前人格
      const store = getFactMemoryStore()
      assert.ok(store, `第 ${cycle} 次 mount 后主 store 必须可用`)
      assert.equal(store.count(), 0)
      assert.equal(isDevMode(), true, `第 ${cycle} 次 mount devMode 应为开`)
      assert.equal(getPhaseTitlePrefix(), `豆包${cycle}·`, `第 ${cycle} 次 mount 标题前缀应跟随人格`)
      // dev/chat 命令已注册（commands 服务在）
      assert.ok(commands.registered().includes('dev'), 'dev 命令应注册')
      assert.ok(commands.registered().includes('chat'), 'chat 命令应注册')
      // 监听器已挂（pre-step/status/created 等）
      assert.ok(host.listenerCount('agent/pre-step') >= 1, 'mount 后应有 pre-step 监听')

      // 制造跨挂载单例状态：发一条真人消息 ⇒ seenHumanMessageIds 累积
      const agent = humanAgent(`session-cycle-${cycle}`)
      host.emit('agent/pre-step', { agent, messages: [humanMsg(`m-${cycle}`)], step: 1 }, () => Promise.resolve('next'))
      assert.ok(proactiveRuntimeStats().seenHumanMessages >= 1, 'pre-step 后应记下真人消息 id')

      // ── dispose（模拟 cordis fiber dispose：LIFO effect + 摘监听）──
      host.dispose()

      // 1) 连接关：holder 置 null，本挂载的 store 句柄不可再用
      assert.equal(getFactMemoryStore(), null, `第 ${cycle} 次 dispose 后 holder 应置 null`)
      assert.throws(() => store.count(), `第 ${cycle} 次 dispose 后 store 应已关闭`)

      // 2) 模块单例复位
      assert.equal(isDevMode(), false, `第 ${cycle} 次 dispose 后 devMode 应复位`)
      assert.equal(getPhaseTitlePrefix(), '助手·', `第 ${cycle} 次 dispose 后标题前缀应复位`)
      const stats = proactiveRuntimeStats()
      assert.equal(stats.inFlight, 0, `第 ${cycle} 次 dispose 后 inFlight 应清空`)
      assert.equal(stats.seenHumanMessages, 0, `第 ${cycle} 次 dispose 后 seenHumanMessageIds 应清空`)
      assert.equal(stats.tokenCache, 0, `第 ${cycle} 次 dispose 后 tokenCache 应清空`)
      assert.equal(inputsCacheSize(), 0, `第 ${cycle} 次 dispose 后住相输入缓存应清空`)
      assert.equal(materialCacheSize(), 0, '素材缓存应清空')
      assert.equal(themesCacheSize(), 0, '主题缓存应清空')

      // 3) 监听摘干净 / effect 表消费完
      assert.equal(host.listenerCount('agent/pre-step'), 0, `第 ${cycle} 次 dispose 后 pre-step 监听应摘除`)
      assert.equal(host.listenerCount('agent/status'), 0, 'status 监听应摘除')
      assert.equal(host.listenerCount('agent/created'), 0, 'created 监听应摘除')
      assert.equal(host.listeners.size, 0, `第 ${cycle} 次 dispose 后不应残留任何监听`)
      assert.equal(host.effects.length, 0, 'effect disposer 应全部执行完')
    }

    // ── 第 3 次之后重新 mount：状态正确，不残留旧实例 ──
    const dir = mkdtempSync(join(tmpdir(), 'dsh-remount-final-'))
    dirs.push(dir)
    const { services, commands } = makeServices()
    const host = makeHostCtx(services)
    hosts.push(host)
    plugin(host.ctx, cfg(dir, '全新人格'))
    assert.equal(getPhaseTitlePrefix(), '全新人格·', '重新 mount 前缀应是新人格，不残留旧的')
    assert.equal(isDevMode(), true)
    assert.ok(getFactMemoryStore(), '重新 mount store 可用')
    assert.equal(proactiveRuntimeStats().seenHumanMessages, 0, '重新 mount 不残留旧实例的已见消息')
    assert.ok(commands.registered().includes('dev'))
    host.dispose()
    assert.equal(getFactMemoryStore(), null)
  } finally {
    for (const h of hosts) { try { h.dispose() } catch { /* ignore */ } }
    // 清掉可能 armed 的卸载清理定时器（memory 关分支会在 mount 时 arm）
    for (const d of dirs) { try { disarmPhaseCleanup(join(d, 'doubao-memory.log')) } catch { /* ignore */ } }
    for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }
    resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime(); clearInputsCache()
  }
}))

test('P2.6 定时器无泄漏：dispose 清掉安全网 catch-up，卸载后不再烧 LLM（含活体对照）', async () => {
  // 负例：mount→立即 dispose→等过 catch-up 延迟（2s）⇒ llm 一次都不调（定时器被清）。
  await withTempHome(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-remount-timer-off-'))
    try {
      // 放一份 RAW 日报：若 catch-up 真跑，会调 llm.stream（可观测）。
      const rawDir = join(dir, 'RAW', 'conversations')
      mkdirSync(rawDir, { recursive: true })
      const today = new Date().toISOString().slice(0, 10)
      writeFileSync(join(rawDir, `${today}.md`), '## 用户提到的新偏好/习惯/梗\n- 他喜欢猫\n', 'utf8')

      const { services, llmCalls } = makeServices()
      const host = makeHostCtx(services)
      plugin(host.ctx, { ...cfg(dir), factMemory: { enabled: true, dailySafetyNet: true, extractOnIdle: false } })
      host.dispose()                       // 立即卸载 ⇒ catch-up 定时器应被清
      await sleep(2300)                    // 等过 2s catch-up 窗口
      assert.equal(llmCalls(), 0, 'dispose 后 catch-up 定时器不应再触发 LLM（旧实现会泄漏）')
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
    }
  })

  // 活体对照：同样配置但**不 dispose** ⇒ catch-up 真的跑 ⇒ llm 被调。
  // 证明上面的 0 不是"本来就不会调"，而是定时器确实被 dispose 清掉了。
  await withTempHome(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-remount-timer-on-'))
    try {
      const rawDir = join(dir, 'RAW', 'conversations')
      mkdirSync(rawDir, { recursive: true })
      const today = new Date().toISOString().slice(0, 10)
      writeFileSync(join(rawDir, `${today}.md`), '## 用户提到的新偏好/习惯/梗\n- 他喜欢猫\n', 'utf8')

      const { services, llmCalls } = makeServices()
      const host = makeHostCtx(services)
      plugin(host.ctx, { ...cfg(dir), factMemory: { enabled: true, dailySafetyNet: true, extractOnIdle: false } })
      await sleep(2300)
      assert.ok(llmCalls() > 0, '活体对照：不 dispose 时 catch-up 应触发 LLM（否则负例断言无意义）')
      host.dispose()
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
    }
  })
})

test('P2.6 热重载乱序：新 apply 先于旧 dispose，旧 cleanup 不清新 store/单例', () => withTempHome(() => {
  const dirOld = mkdtempSync(join(tmpdir(), 'dsh-remount-old-'))
  const dirNew = mkdtempSync(join(tmpdir(), 'dsh-remount-new-'))
  const oldHost = makeHostCtx(makeServices().services)
  const newHost = makeHostCtx(makeServices().services)
  try {
    plugin(oldHost.ctx, cfg(dirOld, '旧人格'))
    const oldStore = getFactMemoryStore()
    assert.ok(oldStore)

    // cordis 可能先 apply 新 fiber：新实例设好 holder/单例
    plugin(newHost.ctx, cfg(dirNew, '新人格'))
    const newStore = getFactMemoryStore()
    assert.ok(newStore)
    assert.notEqual(newStore, oldStore, '新实例应是另一个 store')
    assert.equal(getPhaseTitlePrefix(), '新人格·')
    assert.equal(isDevMode(), true)

    // 旧 fiber 的 disposer 这才执行：不得把新 holder 置 null、不得复位新单例
    oldHost.dispose()
    assert.equal(getFactMemoryStore(), newStore, '旧 dispose 不得清掉新实例的 store holder（身份守卫）')
    assert.equal(newStore.count(), 0, '新 store 仍可用（未被旧 cleanup 关闭）')
    assert.throws(() => oldStore.count(), '旧 store 自己的连接应被关')
    assert.equal(getPhaseTitlePrefix(), '新人格·', '旧 dispose 不得改掉新实例标题前缀')
    assert.equal(isDevMode(), true, '旧 dispose 不得关掉新实例 devMode')

    // 新 fiber dispose：这才复位
    newHost.dispose()
    assert.equal(getFactMemoryStore(), null)
    assert.equal(getPhaseTitlePrefix(), '助手·')
    assert.equal(isDevMode(), false)
  } finally {
    try { oldHost.dispose() } catch { /* ignore */ }
    try { newHost.dispose() } catch { /* ignore */ }
    for (const d of [dirOld, dirNew]) {
      try { disarmPhaseCleanup(join(d, 'doubao-memory.log')) } catch { /* ignore */ }
      try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
    }
    resetDevMode(); resetPhaseTitlePrefix(); resetProactiveRuntime()
  }
}))

test('P2.6 pendingCleanup：dispose 装一个、remount 自动 disarm、不跨挂载累积', () => withTempHome(() => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-remount-cleanup-'))
  const logPath = join(dir, 'doubao-memory.log')
  const h1 = makeHostCtx(makeServices().services)
  const h2 = makeHostCtx(makeServices().services)
  try {
    // memory 关分支：mount 时 arm 卸载清理（清旧 phase）；dispose 后仍 armed
    plugin(h1.ctx, cfg(dir))
    h1.dispose()
    assert.ok(existsSync(logPath))
    assert.ok(readFileSync(logPath, 'utf8').includes('cleanup-armed'), 'dispose 路径应 arm 卸载清理')

    // remount：apply 起始 disarmPhaseCleanup 取消上一个 ⇒ 日志留痕
    plugin(h2.ctx, cfg(dir))
    assert.ok(readFileSync(logPath, 'utf8').includes('cleanup-cancelled'), 'remount 应 disarm 上一个卸载清理')
    h2.dispose()

    // 只累积一个：disarm 一次返回 true，再 disarm 返回 false
    assert.equal(disarmPhaseCleanup(logPath), true, '应恰好有一个待执行清理')
    assert.equal(disarmPhaseCleanup(logPath), false, '不应跨挂载累积多个清理定时器')
  } finally {
    try { h1.dispose() } catch { /* ignore */ }
    try { h2.dispose() } catch { /* ignore */ }
    try { disarmPhaseCleanup(logPath) } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
}))

test('P2.6 缓存/单例复位函数本身有效（直接单元断言）', () => {
  // tokenCache：invalidateToken 清空
  invalidateToken()
  assert.equal(tokenCacheSize(), 0)
  // 素材/主题/住相输入缓存：clear 后为 0（幂等）
  clearMaterialCache(); clearThemesCache(); clearInputsCache()
  assert.equal(materialCacheSize(), 0)
  assert.equal(themesCacheSize(), 0)
  assert.equal(inputsCacheSize(), 0)
  // proactive runtime：reset 后计数归零（幂等）
  resetProactiveRuntime()
  const s = proactiveRuntimeStats()
  assert.equal(s.inFlight, 0)
  assert.equal(s.seenHumanMessages, 0)
  assert.equal(s.tokenCache, 0)
})