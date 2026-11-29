/**
 * P1-1 回归：**视图只写实例 stateDir，不写工作区**（2026-11-28）。
 *
 * 背景：
 *   - 旧实现把 `.doubao-personas.json` / `.doubao-facts.json` 写到
 *     `memory.targetCwd`（= 活的工作区根 `D:\dsh`），被 git 跟踪、测试污染进 HEAD、
 *     双开时互相覆盖；
 *   - 现在：视图写 `<stateDir>/views/*.json`；指针索引写
 *     `os.homedir()/.doubao-memory/views.json`（与客户端 `$host.home` 同源）。
 *
 * ⚠️ 索引落点是 `os.homedir()`（**不是** profileContext.home = $DSH_HOME）。
 *    本测试用 `USERPROFILE` 把 os.homedir() 指到临时目录（Windows；POSIX 用 HOME），
 *    绝不写真实用户 home。真实对齐另见 views-home-alignment.test.js。
 *
 * 本测试用真实 `apply()` 挂载（host 双打 + 临时目录），断言：
 *   1. stateDir/views 下有两个视图；
 *   2. **工作区（memory.targetCwd）一个文件都没多**；
 *   3. os.homedir() 的指针索引存在且指向 stateDir 下的视图（v2 map）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'
import { DISCOVERY_REL } from '../lib/views.js'

/** 把 os.homedir() 指到临时目录（Windows=USERPROFILE / POSIX=HOME），返回还原函数 */
function overrideOsHome(dir) {
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const old = process.env[key]
  process.env[key] = dir
  return () => { if (old === undefined) delete process.env[key]; else process.env[key] = old }
}

/**
 * 挂载插件（只开 factMemory，其余子系统关闭），返回路径与 dispose。
 * @returns {{tmp:string, workspace:string, stateDir:string, dshHome:string, osHome:string, dataRoot:string, host:object, dispose:()=>void, restoreHome:()=>void}}
 */
function mountIsolated() {
  const tmp = mkdtempSync(join(tmpdir(), 'views-isolation-'))
  const workspace = join(tmp, 'workspace')   // = memory.targetCwd（活工作区替身）
  const stateDir = join(tmp, 'state')
  const dshHome = join(tmp, 'dsh-home')       // = profileContext.home = $DSH_HOME（与 osHome 不同！）
  const osHome = join(tmp, 'os-home')         // = os.homedir() = 客户端 $host.home
  const dataRoot = join(tmp, 'persona', '豆包')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(osHome, { recursive: true })
  const restoreHome = overrideOsHome(osHome)

  const host = makeHostCtx({
    profileContext: { home: dshHome, dir: join(dshHome, 'profiles', 'test'), patchPath: join(dshHome, 'patch.yml'), name: 'test' },
    tools: { guard: () => () => {}, register: () => () => {} },
    systemPrompt: { section: (def) => def },
    agents: { roots: () => [] },
    llm: { stream: () => (async function* () {})() },
  })
  plugin(host.ctx, {
    dataRoot,
    stateDir,
    proactive: { enabled: false },
    snapshot: { enabled: false },
    memory: { enabled: false, targetCwd: workspace },
    factMemory: { enabled: true, dailySafetyNet: false },
    phases: { enabled: false },
  })
  // cordis dispose 是 LIFO：倒序执行登记的 disposer。
  const dispose = () => {
    for (const d of host.effects.splice(0).reverse()) {
      try { d() } catch { /* 清理失败不影响断言 */ }
    }
  }
  return { tmp, workspace, stateDir, dshHome, osHome, dataRoot, host, dispose, restoreHome }
}

test('P1-1：人格/事实视图写入 <stateDir>/views，工作区零新增文件', () => {
  const { tmp, workspace, stateDir, dispose, restoreHome } = mountIsolated()
  try {
    const personasView = join(stateDir, 'views', 'personas.json')
    const factsView = join(stateDir, 'views', 'facts.json')
    assert.ok(existsSync(personasView), '应写 <stateDir>/views/personas.json')
    assert.ok(existsSync(factsView), '应写 <stateDir>/views/facts.json')

    const pv = JSON.parse(readFileSync(personasView, 'utf8'))
    assert.ok(Array.isArray(pv.personas), '人格视图要有 personas 数组')
    assert.ok(pv.personas.length >= 1, '当前实例本身应被列为可选项')

    const fv = JSON.parse(readFileSync(factsView, 'utf8'))
    assert.equal(fv.count, 0)
    assert.ok(Array.isArray(fv.facts))

    // ★ 核心断言：工作区**一个文件都不多**
    assert.deepEqual(readdirSync(workspace), [], '视图不得再写工作区根')
    assert.ok(!existsSync(join(workspace, '.doubao-personas.json')), '旧人格清单不得写工作区')
    assert.ok(!existsSync(join(workspace, '.doubao-facts.json')), '旧事实视图不得写工作区')
  } finally {
    dispose()
    restoreHome()
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

test('P1-1：指针索引写 os.homedir()（不是 $DSH_HOME），v2 map 指向 stateDir 视图', () => {
  const { tmp, stateDir, dshHome, osHome, dataRoot, dispose, restoreHome } = mountIsolated()
  try {
    // ★ 索引在 os.homedir()（= 客户端 $host.home），**不在** profileContext.home
    const indexFile = join(osHome, DISCOVERY_REL)
    assert.ok(existsSync(indexFile), '应写 os.homedir()/.doubao-memory/views.json 指针索引')
    assert.ok(!existsSync(join(dshHome, DISCOVERY_REL)), '不得再写 $DSH_HOME（客户端读不到的旧位置）')

    const idx = JSON.parse(readFileSync(indexFile, 'utf8'))
    assert.equal(idx.version, 2, '索引应为 v2 map')
    const entry = idx.entries[dataRoot]
    assert.ok(entry, 'map 应以 dataRoot 建键')
    assert.equal(entry.stateDir, stateDir, 'entry 要指向实际 stateDir')
    assert.equal(entry.views.personas, join(stateDir, 'views', 'personas.json'))
    assert.equal(entry.views.facts, join(stateDir, 'views', 'facts.json'))
    // 索引本身不含视图数据（只有路径），数据在 stateDir
    assert.ok(!('personas' in entry), 'entry 不得内嵌视图数据')
  } finally {
    dispose()
    restoreHome()
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})