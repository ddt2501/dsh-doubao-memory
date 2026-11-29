/**
 * P1-3 回归：**实例锁** —— 同一 stateDir 第二实例只读（2026-11-28）。
 *
 * 双开 DSH（Desktop + Web / 两份 Desktop）时，两个进程共用 stateDir ⇒
 * phase 重复调度、搭讪重复发、状态文件互写。
 * 现在 `<stateDir>/plugin.owner.json` 记录 pid+心跳：
 *   - 另一个活着的进程持有 ⇒ 本实例 `acquired:false`（只读）；
 *   - 死进程/心跳过期 ⇒ 接管；
 *   - 同进程（HMR 重载）⇒ 续用，不自锁；
 *   - dispose 时按 nonce 释放，不误删新实例的记录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireInstanceLock, readOwner, OWNER_FILE } from '../lib/instance-lock.js'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'

/** @returns {{root:string, state:string, paths:object}} */
function tempState(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true })
  return { root, state, paths: { dataRoot: join(root, 'persona'), state } }
}

/** 写一份"另一个进程"的 owner 记录 */
function writeForeignOwner(state, { pid, heartbeat }) {
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, OWNER_FILE), JSON.stringify({
    pid,
    nonce: 'foreign-nonce',
    startedAt: new Date(heartbeat).toISOString(),
    heartbeat: new Date(heartbeat).toISOString(),
    host: process.platform,
  }), 'utf8')
}

test('P1-3：空 stateDir ⇒ 拿到锁并写 owner（pid=本进程）', () => {
  const { root, state, paths } = tempState('lock-fresh-')
  try {
    const lock = acquireInstanceLock(paths)
    assert.equal(lock.acquired, true)
    assert.equal(lock.reason, 'created')
    const owner = readOwner(state)
    assert.equal(owner.pid, process.pid)
    assert.ok(owner.heartbeat, '应有心跳时间')
    lock.release()
    assert.ok(!existsSync(join(state, OWNER_FILE)), 'release 后应删除 owner 文件')
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P1-3：另一个活着的进程持有 ⇒ 第二实例只读（acquired:false）', () => {
  const { root, state, paths } = tempState('lock-live-')
  try {
    // 用父进程 pid 冒充"另一个活着的 DSH 进程"（测试进程的父进程一定活着）
    const otherPid = process.ppid
    writeForeignOwner(state, { pid: otherPid, heartbeat: Date.now() })
    const lock = acquireInstanceLock(paths)
    assert.equal(lock.acquired, false, '活着的持有者存在时第二实例不得写')
    assert.equal(lock.reason, 'another-live-instance')
    assert.equal(lock.owner.pid, otherPid)
    // 不得覆盖持有者的记录
    assert.equal(readOwner(state).nonce, 'foreign-nonce')
    lock.release()   // 只读实例的 release 是 no-op
    assert.equal(readOwner(state).nonce, 'foreign-nonce')
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P1-3：死进程/心跳过期 ⇒ 接管', () => {
  const { root, state, paths } = tempState('lock-stale-')
  try {
    // pid 不可能存在（超出 Windows pid 范围）⇒ 判死
    writeForeignOwner(state, { pid: 999999999, heartbeat: Date.now() })
    const lock = acquireInstanceLock(paths)
    assert.equal(lock.acquired, true)
    assert.equal(lock.reason, 'took-over-stale')
    assert.equal(readOwner(state).pid, process.pid)
    lock.release()
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  const second = tempState('lock-stale2-')
  try {
    // pid 活着但心跳已过期 10 分钟 ⇒ 视为僵尸持有者
    writeForeignOwner(second.state, { pid: process.ppid, heartbeat: Date.now() - 10 * 60_000 })
    const lock = acquireInstanceLock(second.paths)
    assert.equal(lock.acquired, true)
    assert.equal(lock.reason, 'took-over-stale')
    lock.release()
  } finally {
    try { rmSync(second.root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P1-3：同进程（HMR 重载）⇒ 续用不自锁，旧 release 不误删新记录', () => {
  const { root, state, paths } = tempState('lock-renew-')
  try {
    const first = acquireInstanceLock(paths)
    assert.equal(first.acquired, true)
    const firstNonce = readOwner(state).nonce

    const second = acquireInstanceLock(paths)
    assert.equal(second.acquired, true, '同进程重挂载必须续用，不能变哑巴')
    assert.equal(second.reason, 'same-process-renewed')
    const secondNonce = readOwner(state).nonce
    assert.notEqual(secondNonce, firstNonce, '续用应换 nonce，旧 release 才能退让')

    first.release()   // 旧 fiber 的 release：nonce 不匹配 ⇒ 不删
    assert.ok(existsSync(join(state, OWNER_FILE)), '旧 release 不得删除新实例的 owner')
    assert.equal(readOwner(state).nonce, secondNonce)

    second.release()
    assert.ok(!existsSync(join(state, OWNER_FILE)))
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P1-3：apply() 在第二实例里只读（不建实例/不写视图/不写库），只记日志', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lock-apply-'))
  const state = join(root, 'state')
  const dataRoot = join(root, 'persona', '豆包')
  try {
    writeForeignOwner(state, { pid: process.ppid, heartbeat: Date.now() })
    const host = makeHostCtx({
      tools: { guard: () => () => {}, register: () => () => {} },
      systemPrompt: { section: (def) => def },
      agents: { roots: () => [] },
      llm: { stream: () => (async function* () {})() },
    })
    plugin(host.ctx, {
      dataRoot,
      stateDir: state,
      proactive: { enabled: false },
      snapshot: { enabled: false },
      memory: { enabled: false },
      factMemory: { enabled: true, dailySafetyNet: false },
      phases: { enabled: false },
    })
    // 只读实例：不种子实例、不写视图、不建库
    assert.ok(!existsSync(dataRoot), '第二实例不得创建/播种人格实例')
    assert.ok(!existsSync(join(state, 'views')), '第二实例不得写视图')
    assert.ok(!existsSync(join(dataRoot, 'RUNTIME', 'memory', 'memory.db')), '第二实例不得建事实库')
    // 但仍要留下"为什么只读"的日志
    const logFile = join(state, 'doubao-memory.log')
    assert.ok(existsSync(logFile), '第二实例要记日志')
    const text = readFileSync(logFile, 'utf8')
    assert.ok(text.includes('instance-locked-readonly'), `日志应说明只读原因：${text.slice(0, 400)}`)
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

// ── P2-1：原子性 / 降级 / 重试（2026-11-28）─────────────────────────

const LOCK_MODULE_URL = new URL('../lib/instance-lock.js', import.meta.url).href

/** 起一个子进程抢锁，报告结果，持有 300ms 后释放（模拟真实双启动） */
function raceChild(stateDir) {
  const script = `
    import { acquireInstanceLock } from ${JSON.stringify(LOCK_MODULE_URL)}
    const r = acquireInstanceLock({ state: ${JSON.stringify(stateDir)} })
    process.stdout.write(JSON.stringify({ acquired: r.acquired, reason: r.reason, pid: process.pid }))
    setTimeout(() => { try { r.release() } catch {} }, 300)
  `
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('exit', () => {
      try { resolve(JSON.parse(out)) } catch { resolve({ acquired: false, reason: 'parse-fail' }) }
    })
    child.on('error', () => resolve({ acquired: false, reason: 'spawn-error' }))
  })
}

test('P2-1：双启动竞态（两个真实进程同时抢锁）⇒ 恰好一个 acquired，绝不双 acquired', async () => {
  for (let i = 0; i < 8; i++) {
    const { root, state } = tempState('lock-race-')
    try {
      const [a, b] = await Promise.all([raceChild(state), raceChild(state)])
      assert.ok(!(a.acquired && b.acquired), `不得双 acquired：A=${JSON.stringify(a)} B=${JSON.stringify(b)}`)
      assert.ok(a.acquired || b.acquired, `应恰好一个拿到锁：A=${JSON.stringify(a)} B=${JSON.stringify(b)}`)
    } finally {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
    }
  }
})

test('P2-1：心跳发现 nonce 被换 ⇒ 降级自停（acquired=false / lost=true / onLost），不再覆盖别人', () => {
  const { root, state, paths } = tempState('lock-degrade-')
  try {
    let lostOwner = null
    const lock = acquireInstanceLock(paths, { heartbeatMs: 60_000, onLost: (o) => { lostOwner = o } })
    assert.equal(lock.acquired, true)
    // 模拟别的实例接管（换 nonce）
    writeForeignOwner(state, { pid: process.ppid, heartbeat: Date.now() })
    lock.heartbeat()   // 手动触发一次心跳
    assert.equal(lock.acquired, false, 'nonce 被换 ⇒ acquired 置 false')
    assert.equal(lock.lost, true, '应标记 lost')
    assert.equal(lock.reason, 'lost')
    assert.ok(lostOwner, '应触发 onLost')
    // 心跳已停：release 也不得误删别人的记录
    lock.release()
    assert.equal(readOwner(state).nonce, 'foreign-nonce', '降级后不得删除新持有者的记录')
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P2-1：只读实例 retry()：持有者活着仍只读，退出后接管', () => {
  const { root, state, paths } = tempState('lock-retry-')
  try {
    writeForeignOwner(state, { pid: process.ppid, heartbeat: Date.now() })   // 活着的持有者
    const lock = acquireInstanceLock(paths)
    assert.equal(lock.acquired, false)
    assert.equal(lock.reason, 'another-live-instance')
    // 持有者还在 ⇒ retry 仍只读
    assert.equal(lock.retry().acquired, false)
    assert.equal(lock.acquired, false)
    // 持有者退出（pid 判死）⇒ retry 接管
    writeForeignOwner(state, { pid: 999999999, heartbeat: Date.now() })
    const r = lock.retry()
    assert.equal(r.acquired, true)
    assert.equal(r.reason, 'took-over-stale')
    assert.equal(lock.acquired, true)
    assert.equal(readOwner(state).pid, process.pid)
    lock.release()
    assert.ok(!existsSync(join(state, OWNER_FILE)))
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P2-1：只读实例定时重试（retryMs）：持有者退出后自动接管 + onAcquire', async () => {
  const { root, state, paths } = tempState('lock-autoretry-')
  try {
    writeForeignOwner(state, { pid: process.ppid, heartbeat: Date.now() })
    let acquiredCb = false
    const lock = acquireInstanceLock(paths, { retryMs: 10, onAcquire: () => { acquiredCb = true } })
    assert.equal(lock.acquired, false)
    // 持有者退出 ⇒ 定时器应在几十毫秒内接管
    writeForeignOwner(state, { pid: 999999999, heartbeat: Date.now() })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(lock.acquired, true, '持有者退出后定时重试应接管')
    assert.ok(acquiredCb, '接管成功应触发 onAcquire')
    lock.release()
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
