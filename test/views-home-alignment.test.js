/**
 * P1-1 **真实集成测试**：指针索引 home 对齐（2026-11-28 真回归修复）。
 *
 * 旧 bug：Host 把索引写到 `profileContext.home`（= $DSH_HOME = C:\Users\ddt\.dsh），
 * 而客户端读 `ctx.remote.$host.home`（= Host 进程 os.homedir() = C:\Users\ddt，
 * 见 dsh-api-remotes `registerRemoteEvents(...,{home:homedir()})`）⇒ 差一层 ⇒ ENOENT
 * ⇒ 设置页人格下拉/事实浏览静默失效。旧测试只断言"Host 写到 profileContext.home"，
 * 完全测不到这个错配。
 *
 * 本测试**模拟真实契约**：
 *   - 用 USERPROFILE（Windows）/ HOME（POSIX）把 os.homedir() 指到临时目录 osHome；
 *   - profileContext.home（$DSH_HOME）指到**另一个**临时目录 dshHome；
 *   - 真实 apply() 挂载 Host；
 *   - 断言 **Host 写的位置 == 客户端算出的位置**（joinHostPath($host.home, DISCOVERY_REL)），
 *     且视图可达；索引**不在** dshHome。
 *
 * 并且**驱动真实 client.js**（fake window/React/ctx，workspaceFiles.read 读真实临时文件），
 * 证明实际客户端代码能读到 Host 写的索引、并在多实例 map 里按本宿主配置选对 entry。
 *
 * ⚠️ 全程只写 mkdtemp 临时目录；os.homedir() 被指到临时目录，绝不碰真实用户 home。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'
import { DISCOVERY_REL } from '../lib/views.js'

/** 把 os.homedir() 指到临时目录，返回还原函数 */
function overrideOsHome(dir) {
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const old = process.env[key]
  process.env[key] = dir
  return () => { if (old === undefined) delete process.env[key]; else process.env[key] = old }
}

/** 与 client.js 的 joinHostPath 逐字一致（浏览器里没有 node:path） */
function joinHostPath(base, rel) {
  const b = String(base ?? '')
  const sep = b.includes('\\') ? '\\' : '/'
  const parts = String(rel ?? '').split(/[\\/]+/).filter(Boolean)
  return [b.replace(/[\\/]+$/, ''), ...parts].filter(Boolean).join(sep)
}

/** 挂一个真实 Host 实例（只开 factMemory），返回路径/dispose/restoreHome */
function mountHost({ osHome, dshHome, dataRoot, stateDir, workspace, assistantName }) {
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const host = makeHostCtx({
    profileContext: { home: dshHome, dir: join(dshHome, 'profiles', 'test'), patchPath: join(dshHome, 'patch.yml'), name: 'test' },
    tools: { guard: () => () => {}, register: () => () => {} },
    systemPrompt: { section: (def) => def },
    agents: { roots: () => [] },
    llm: { stream: () => (async function* () {})() },
  })
  const config = {
    dataRoot,
    stateDir,
    persona: { assistantName },
    proactive: { enabled: false },
    snapshot: { enabled: false },
    memory: { enabled: false, targetCwd: workspace },
    factMemory: { enabled: true, dailySafetyNet: false },
    phases: { enabled: false },
  }
  plugin(host.ctx, config)
  const dispose = () => {
    for (const d of host.effects.splice(0).reverse()) { try { d() } catch { /* ignore */ } }
  }
  return { host, config, dispose }
}

// ── 真实 client.js 驱动基础设施 ──────────────────────────────────
let clientFactory = null
async function ensureClientFactory() {
  if (clientFactory) return clientFactory
  globalThis.window = { __ModuleLoader__: { load: (def) => { clientFactory = def.factory } } }
  await import('../lib/client.js')
  return clientFactory
}

/** 最小 React 双打：createElement 只造对象；useEffect 立即跑；useState 记录状态 */
function makeFakeReact() {
  const states = []
  let idx = 0
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(init) {
      const i = idx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v }
      return [states[i], set]
    },
    useRef: (v) => ({ current: v }),
    useEffect: (fn) => { fn() },
  }
  return { React, states }
}

/**
 * 驱动真实 client.js 的 PersonaPage，让它经 fake remote 读真实临时文件。
 * @returns {Promise<{reads:string[], states:any[]}>} reads = workspaceFiles.read 收到的绝对路径
 */
async function driveClient({ osHome, configValue }) {
  const factory = await ensureClientFactory()
  const { React, states } = makeFakeReact()
  const mod = factory((name) => {
    if (name === 'react') return React
    throw new Error(`client 双打未预期的 require: ${name}`)
  })
  const reads = []
  const fakeForm = {
    getSnapshot: () => ({ status: 'ready', value: configValue, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const captured = {}
  const ctx = {
    remote: {
      $host: { home: osHome, isLoopback: true },
      session: {
        list: async () => ({ value: [{ id: 'sid-1' }] }),
        modelCatalog: async () => ({ value: { groups: [] } }),
      },
      workspaceFiles: {
        read: async (sid, absPath) => {
          reads.push(absPath)
          return { value: { text: readFileSync(absPath, 'utf8') } }
        },
      },
    },
    configForms: { get: () => fakeForm },
    slots: {
      inject: (_name, cb) => cb(),
      register: (opts, Component) => { captured[opts.name] = Component; return () => {} },
    },
  }
  mod.apply(ctx)
  const Entry = captured['plugins.bundle.config']
  assert.ok(Entry, 'client 应注册 plugins.bundle.config 槽')
  const el = Entry({ view: 'page', form: fakeForm, ctx })
  el.type(el.props)   // 真正调用 PersonaPage（跑 hooks + effects）
  await new Promise((r) => setTimeout(r, 20))   // 等异步 loadPersonaOptions/loadFactView 落定
  return { reads, states }
}

test('P1 集成：$host.home=os.homedir()、DSH_HOME 别处 ⇒ Host 写位置 == Client 读位置，视图可达', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'views-align-'))
  const osHome = join(tmp, 'os-home')      // = os.homedir() = 客户端 $host.home
  const dshHome = join(tmp, 'dsh-home')    // = profileContext.home = $DSH_HOME（别处！）
  const dataRoot = join(tmp, 'persona', '豆包')
  const stateDir = join(tmp, 'state')
  const workspace = join(tmp, 'workspace')
  mkdirSync(osHome, { recursive: true })
  const restoreHome = overrideOsHome(osHome)
  const { dispose } = mountHost({ osHome, dshHome, dataRoot, stateDir, workspace, assistantName: '豆包' })
  try {
    // 契约前提：os.homedir() 确实被指到 osHome，且与 dshHome 不同
    assert.equal(homedir(), osHome, '测试前提：os.homedir()=osHome')
    assert.notEqual(osHome, dshHome, 'osHome 与 DSH_HOME 必须不同（否则测不到错配）')

    // ★ 客户端算出的索引位置（$host.home + DISCOVERY_REL）
    const clientIndexPath = joinHostPath(homedir(), DISCOVERY_REL)
    // ★ Host 实际写的位置
    const hostIndexPath = join(homedir(), DISCOVERY_REL)
    assert.equal(hostIndexPath, clientIndexPath, 'Host 写位置必须 == Client 读位置')
    assert.ok(existsSync(clientIndexPath), '客户端路径上必须有索引（旧 bug 这里 ENOENT）')
    assert.ok(!existsSync(join(dshHome, DISCOVERY_REL)), '索引不得落在 $DSH_HOME（客户端读不到）')

    // 模拟 workspaceFiles.read（绝对路径）读索引 → 选 entry → 读视图
    const idx = JSON.parse(readFileSync(clientIndexPath, 'utf8'))
    assert.equal(idx.version, 2)
    const entry = idx.entries[dataRoot]
    assert.ok(entry, 'map 应含本实例 dataRoot 键')
    const pv = JSON.parse(readFileSync(entry.views.personas, 'utf8'))
    assert.ok(Array.isArray(pv.personas) && pv.personas.length >= 1, '人格视图可达且有内容')
    assert.equal(pv.active, dataRoot)
    const fv = JSON.parse(readFileSync(entry.views.facts, 'utf8'))
    assert.ok(Array.isArray(fv.facts), '事实视图可达')
  } finally {
    dispose()
    restoreHome()
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

test('P1 集成：真实 client.js 经 $host.home 读到 Host 写的索引与视图（单实例）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'views-client-'))
  const osHome = join(tmp, 'os-home')
  const dshHome = join(tmp, 'dsh-home')
  const dataRoot = join(tmp, 'persona', '豆包')
  const stateDir = join(tmp, 'state')
  const workspace = join(tmp, 'workspace')
  mkdirSync(osHome, { recursive: true })
  const restoreHome = overrideOsHome(osHome)
  const { config, dispose } = mountHost({ osHome, dshHome, dataRoot, stateDir, workspace, assistantName: '豆包' })
  try {
    const { reads, states } = await driveClient({ osHome, configValue: config })
    // 客户端确实读了 osHome 下的索引（不是 dshHome）
    assert.ok(reads.includes(joinHostPath(osHome, DISCOVERY_REL)), `应读 osHome 索引；实际 reads=${reads.join(' | ')}`)
    assert.ok(!reads.some((p) => p.startsWith(dshHome)), '不得读 $DSH_HOME 下的索引')
    // 读到了 stateDir 下的两个视图
    assert.ok(reads.includes(join(stateDir, 'views', 'personas.json')), '应读人格视图')
    assert.ok(reads.includes(join(stateDir, 'views', 'facts.json')), '应读事实视图')
    // PersonaPage 的 personas 状态（第 6 个 useState，index 5）非空、无错误（index 6）
    assert.ok(Array.isArray(states[5]) && states[5].length >= 1, `人格下拉应有选项；states[5]=${JSON.stringify(states[5])}`)
    assert.equal(states[6], '', `人格视图读取不应报错；states[6]=${states[6]}`)
    assert.ok(states[9] && Array.isArray(states[9].facts), '事实浏览视图应读到')
  } finally {
    dispose()
    restoreHome()
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

test('P1 集成：多实例共用 os.homedir() ⇒ 索引 map 不互相覆盖，客户端按本宿主配置选对 entry', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'views-multi-'))
  const osHome = join(tmp, 'os-home')
  const dshHome = join(tmp, 'dsh-home')
  const workspace = join(tmp, 'workspace')
  mkdirSync(osHome, { recursive: true })
  const restoreHome = overrideOsHome(osHome)
  const dataRootA = join(tmp, 'personaA', '甲')
  const stateA = join(tmp, 'stateA')
  const dataRootB = join(tmp, 'personaB', '乙')
  const stateB = join(tmp, 'stateB')
  const a = mountHost({ osHome, dshHome, dataRoot: dataRootA, stateDir: stateA, workspace, assistantName: '甲' })
  const b = mountHost({ osHome, dshHome, dataRoot: dataRootB, stateDir: stateB, workspace, assistantName: '乙' })
  try {
    const idx = JSON.parse(readFileSync(join(osHome, DISCOVERY_REL), 'utf8'))
    assert.ok(idx.entries[dataRootA], '实例 A 的 entry 应在 map 里')
    assert.ok(idx.entries[dataRootB], '实例 B 的 entry 应在 map 里（不被 A 覆盖）')
    assert.equal(idx.entries[dataRootA].views.personas, join(stateA, 'views', 'personas.json'))
    assert.equal(idx.entries[dataRootB].views.personas, join(stateB, 'views', 'personas.json'))

    // 真实客户端：本宿主配置 = B ⇒ 必须选 B 的 entry、读 B 的视图
    const { reads } = await driveClient({ osHome, configValue: b.config })
    assert.ok(reads.includes(join(stateB, 'views', 'personas.json')), `应读 B 的人格视图；reads=${reads.join(' | ')}`)
    assert.ok(reads.includes(join(stateB, 'views', 'facts.json')), '应读 B 的事实视图')
    assert.ok(!reads.includes(join(stateA, 'views', 'personas.json')), '不得误读 A 的视图')
    assert.ok(!reads.includes(join(stateA, 'views', 'facts.json')), '不得误读 A 的事实视图')
  } finally {
    b.dispose()
    a.dispose()
    restoreHome()
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})