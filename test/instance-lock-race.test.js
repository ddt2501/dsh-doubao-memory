/**
 * P2-2 回归：**实例锁紧同步竞态** + onLost 停写 gate（2026-11-28）。
 *
 * 背景：P2-1 的"写后回读 + unlink/wx 接管"在**紧同步**下仍双 acquired——
 * `openSync('wx')` 建出空文件到 `writeSync` 之间，对手读到 null 判僵尸 ⇒ unlink+wx 接管
 * （Windows 共享删除能删掉创建者已打开的文件）；创建者回读若早于对手 unlink+写回 ⇒ 双方 acquired。
 * 独立测试用两个真实子进程 + 发令屏障、拉开空文件窗口后实测 16/16 轮双 acquired。
 *
 * 本文件的硬指标（松散时序不算数）：
 *   1. **两个真实子进程 + 发令屏障**（共享绝对时刻 T，双方 tight-spin 到同一时钟刻度一起抢）
 *      跑 ≥20 轮，断言**每轮恰好一个 acquired**（0 双 acquired、0 零 acquired）。
 *      - 接缝应力版：createWindowMs=60 + takeoverDelayMs=100 把空文件窗口与"回读早于 unlink"
 *        时序**确定性拉开**（旧代码在此 harness 下 16/16 双 acquired；新代码必须 0）。
 *      - 自然版：不加接缝，纯紧同步。
 *   2. **空/坏 owner 退避重试**：创建者还没写完时，对手退避等它写完读到完整记录，**不接管**。
 *   3. **完整 stale 才接管** + **接管 CAS**：两个真实进程同抢一条 stale 记录，恰好一个接管。
 *   4. **onLost gate**：canWrite=false（锁 lost/非持有）⇒ phase tick 不起新 phase。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireInstanceLock, readOwner, OWNER_FILE } from '../lib/instance-lock.js'
import { mountPhaseService } from '../lib/phases/service.js'

const LOCK_URL = new URL('../lib/instance-lock.js', import.meta.url).href
const ROUNDS = 24   // ≥20（硬指标）

function tempState(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true })
  return { root, state }
}

/** 写一份"另一个进程"的 owner 记录 */
function writeOwner(state, { pid, heartbeat, nonce = 'foreign-nonce' }) {
  writeFileSync(join(state, OWNER_FILE), JSON.stringify({
    pid, nonce,
    startedAt: new Date(heartbeat).toISOString(),
    heartbeat: new Date(heartbeat).toISOString(),
    host: process.platform,
  }), 'utf8')
}

/**
 * 一个抢锁子进程：先写 ready，等父进程发布共享释放时刻 T，tight-spin 到 T 一起抢。
 * @param {string} stateDir
 * @param {object} opts - acquireInstanceLock 的 opts（含测试接缝）
 */
function childScript(stateDir, readyFile, timeFile, opts) {
  return `
    import { acquireInstanceLock } from ${JSON.stringify(LOCK_URL)}
    import { existsSync, writeFileSync, readFileSync } from 'node:fs'
    const stateDir = ${JSON.stringify(stateDir)}
    const readyFile = ${JSON.stringify(readyFile)}
    const timeFile = ${JSON.stringify(timeFile)}
    const opts = ${JSON.stringify(opts)}
    writeFileSync(readyFile, String(process.pid))
    let T = 0
    const deadline = Date.now() + 8000
    while (!T) {
      if (existsSync(timeFile)) T = Number(readFileSync(timeFile, 'utf8')) || 0
      if (Date.now() > deadline) break
    }
    if (T) { while (Date.now() < T) { /* tight-spin to the shared instant */ } }
    const r = acquireInstanceLock({ state: stateDir }, opts)
    process.stdout.write(JSON.stringify({ acquired: r.acquired, reason: r.reason, pid: process.pid }))
    setTimeout(() => { try { r.release() } catch {} }, 60)
  `
}

function runChild(stateDir, readyFile, timeFile, opts) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript(stateDir, readyFile, timeFile, opts)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('exit', () => { try { resolve(JSON.parse(out)) } catch { resolve({ acquired: false, reason: 'parse-fail', raw: out }) } })
    child.on('error', () => resolve({ acquired: false, reason: 'spawn-error' }))
  })
}

async function waitFor(files, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (files.every((f) => existsSync(f))) return true
    await new Promise((r) => setTimeout(r, 1))
  }
  return false
}

/**
 * 一轮紧同步竞态：两个真实子进程在同一绝对时刻一起抢锁。
 * @returns {Promise<{a:object, b:object}>}
 */
async function raceOnce(state, opts) {
  const root = mkdtempSync(join(tmpdir(), 'lock-barrier-'))
  const readyA = join(root, 'readyA'), readyB = join(root, 'readyB'), timeFile = join(root, 'T')
  try {
    const pa = runChild(state, readyA, timeFile, opts)
    const pb = runChild(state, readyB, timeFile, opts)
    assert.ok(await waitFor([readyA, readyB]), '两个子进程都应就绪')
    writeFileSync(timeFile, String(Date.now() + 120))   // 发令：同一绝对时刻
    const [a, b] = await Promise.all([pa, pb])
    return { a, b }
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
}

/** 跑 ROUNDS 轮，断言每轮恰好一个 acquired（0 双 / 0 零）。 */
async function assertExactlyOnePerRound(opts, prefix) {
  let double = 0, zero = 0
  const bad = []
  for (let i = 0; i < ROUNDS; i++) {
    const { root, state } = tempState(prefix)
    try {
      const { a, b } = await raceOnce(state, opts)
      const n = (a.acquired ? 1 : 0) + (b.acquired ? 1 : 0)
      if (n === 2) { double++; bad.push({ round: i, kind: 'double', a, b }) }
      else if (n === 0) { zero++; bad.push({ round: i, kind: 'zero', a, b }) }
    } finally {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
    }
  }
  assert.equal(double, 0, `不得双 acquired（${ROUNDS} 轮紧同步）：${JSON.stringify(bad.filter(x => x.kind === 'double').slice(0, 3))}`)
  assert.equal(zero, 0, `不得零 acquired（${ROUNDS} 轮紧同步）：${JSON.stringify(bad.filter(x => x.kind === 'zero').slice(0, 3))}`)
}

test('P2-2 硬指标：紧同步 + 拉开空文件窗口（接缝应力），24 轮每轮恰好一个 acquired', async () => {
  // 旧代码在此 harness 下 16/16 双 acquired（一个 created、一个 took-over-stale）。
  // 新代码：空/坏 owner 退避重试 ⇒ 对手等创建者写完读到完整活记录 ⇒ 只读，绝不接管空壳。
  await assertExactlyOnePerRound({ createWindowMs: 60, takeoverDelayMs: 100 }, 'lock-stress-')
})

test('P2-2 硬指标：自然紧同步（无接缝），24 轮每轮恰好一个 acquired', async () => {
  await assertExactlyOnePerRound({}, 'lock-natural-')
})

test('P2-2：空 owner 退避重试——创建者没写完时对手不接管，等它写完判只读', async () => {
  const { root, state } = tempState('lock-backoff-empty-')
  try {
    // 建出**空文件**（模拟创建者 openSync 之后、writeSync 之前）
    writeFileSync(join(state, OWNER_FILE), '', 'utf8')
    // 另一个真实进程 60ms 后写完一份**完整且活着**的 owner（它自己的 pid 活着）
    const creator = spawn(process.execPath, ['--input-type=module', '-e', `
      import { writeFileSync } from 'node:fs'
      const end = Date.now() + 60; while (Date.now() < end) {}
      writeFileSync(${JSON.stringify(join(state, OWNER_FILE))}, JSON.stringify({
        pid: process.pid, nonce: 'creator-nonce',
        startedAt: new Date().toISOString(), heartbeat: new Date().toISOString(), host: process.platform,
      }), 'utf8')
      setTimeout(() => {}, 300)
    `], { stdio: ['ignore', 'pipe', 'pipe'] })
    // 本进程立刻抢锁：读到空 ⇒ 退避（Atomics.wait 阻塞本线程，但创建者是独立进程仍在跑）
    // ⇒ 创建者写完后读到完整活记录 ⇒ 只读，**不接管空壳**。
    const lock = acquireInstanceLock({ state })
    assert.equal(lock.acquired, false, '空文件窗口不得触发接管（应退避等创建者写完）')
    assert.equal(lock.reason, 'another-live-instance')
    assert.equal(readOwner(state).nonce, 'creator-nonce', '不得覆盖创建者的记录')
    lock.release()
    await new Promise((r) => creator.on('exit', r))
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

test('P2-2：坏 owner（非 JSON）退避重试——不立即判僵尸接管', async () => {
  const { root, state } = tempState('lock-backoff-corrupt-')
  try {
    writeFileSync(join(state, OWNER_FILE), '{半截坏文件', 'utf8')
    const creator = spawn(process.execPath, ['--input-type=module', '-e', `
      import { writeFileSync } from 'node:fs'
      const end = Date.now() + 60; while (Date.now() < end) {}
      writeFileSync(${JSON.stringify(join(state, OWNER_FILE))}, JSON.stringify({
        pid: process.pid, nonce: 'creator-nonce',
        startedAt: new Date().toISOString(), heartbeat: new Date().toISOString(), host: process.platform,
      }), 'utf8')
      setTimeout(() => {}, 300)
    `], { stdio: ['ignore', 'pipe', 'pipe'] })
    const lock = acquireInstanceLock({ state })
    assert.equal(lock.acquired, false, '坏文件不得立即判僵尸接管')
    assert.equal(lock.reason, 'another-live-instance')
    assert.equal(readOwner(state).nonce, 'creator-nonce')
    lock.release()
    await new Promise((r) => creator.on('exit', r))
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

test('P2-2：完整 stale（pid 死）才接管；接管 CAS——两个真实进程同抢一条 stale，恰好一个', async () => {
  // 单进程：完整 + pid 死 ⇒ 接管（对照"空/坏不接管"）
  const single = tempState('lock-stale-single-')
  try {
    writeOwner(single.state, { pid: 999999999, heartbeat: Date.now() })
    const lock = acquireInstanceLock({ state: single.state })
    assert.equal(lock.acquired, true)
    assert.equal(lock.reason, 'took-over-stale')
    lock.release()
  } finally {
    try { rmSync(single.root, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  // 两个真实进程 + 发令屏障同抢一条 stale ⇒ 恰好一个接管（rename-aside CAS）
  let double = 0, zero = 0
  const bad = []
  for (let i = 0; i < ROUNDS; i++) {
    const { root, state } = tempState('lock-stale-cas-')
    try {
      writeOwner(state, { pid: 999999999, heartbeat: Date.now() })   // 完整但 pid 死
      const { a, b } = await raceOnce(state, { takeoverDelayMs: 30 })
      const n = (a.acquired ? 1 : 0) + (b.acquired ? 1 : 0)
      if (n === 2) { double++; bad.push({ round: i, kind: 'double', a, b }) }
      else if (n === 0) { zero++; bad.push({ round: i, kind: 'zero', a, b }) }
    } finally {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
    }
  }
  assert.equal(double, 0, `两个接管者不得双 acquired：${JSON.stringify(bad.filter(x => x.kind === 'double').slice(0, 3))}`)
  assert.equal(zero, 0, `stale 接管不得零 acquired：${JSON.stringify(bad.filter(x => x.kind === 'zero').slice(0, 3))}`)
})

// ── onLost 停写 gate：phase tick ──────────────────────────────────────

/** 读日志文本（不存在返回空串） */
function readLog(logPath) {
  try { return readFileSync(logPath, 'utf8') } catch { return '' }
}

test('P2-2 gate：canWrite=false（锁 lost/非持有）⇒ phase tick 不起新 phase', async () => {
  const { root, state } = tempState('lock-gate-phase-')
  const logPath = join(state, 'doubao-memory.log')
  try {
    const cfg = {
      statePath: state,
      initialTickMs: 10,                 // 缩短首拍延迟（测试用）
      list: [{ phase: 'gatetest', cron: '* * * * *', task: '测试任务' }],
      // dshBin 故意不配：若 gate 失效真的起了 phase，runHeadless 会抛"找不到 dsh 入口"留痕
    }
    const dispose = mountPhaseService({}, cfg, { registry: join(root, 'no-registry.json') }, logPath, {
      canWrite: () => false,             // 模拟实例锁 lost/非持有
    })
    await new Promise((r) => setTimeout(r, 80))
    const text = readLog(logPath)
    assert.ok(text.includes('phase-tick-skipped'), `tick 应被所有权 gate 拦下：${text.slice(0, 400)}`)
    assert.ok(!text.includes('phase-spawn'), '不得 spawn 任何 phase')
    assert.ok(!text.includes('phase-start'), '不得进入 startPhase')
    assert.ok(!existsSync(join(state, 'phase-current.json')), '不得写在途记录')
    dispose()
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

test('P2-2 gate 对照：canWrite=true ⇒ tick 会进入 startPhase（证明拦下它的是 gate 而非别的原因）', async () => {
  const { root, state } = tempState('lock-gate-phase-ctl-')
  const logPath = join(state, 'doubao-memory.log')
  try {
    const cfg = {
      statePath: state,
      initialTickMs: 10,
      list: [{ phase: 'gatetest', cron: '* * * * *', task: '测试任务' }],
      // dshBin 不配 ⇒ startPhase 里 runHeadless 抛错 ⇒ 留 'phase-start' 错误日志（证明到达了 startPhase）
    }
    const dispose = mountPhaseService({}, cfg, { registry: join(root, 'no-registry.json') }, logPath, {
      canWrite: () => true,
    })
    await new Promise((r) => setTimeout(r, 80))
    const text = readLog(logPath)
    assert.ok(!text.includes('phase-tick-skipped'), 'canWrite=true 不应被 gate 拦下')
    assert.ok(text.includes('phase-start'), `应进入 startPhase（即便随后因缺 dshBin 失败）：${text.slice(0, 400)}`)
    dispose()
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
})