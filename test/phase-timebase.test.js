/**
 * item7 · 统一时间基（结构审计 §6）—— phase 侧行为回归。
 *
 * 覆盖：
 *   1. phase-logs 文件名用**宿主本地日**（writeTaskSnapshot + NDJSON 集成），不再用 UTC 日（差一天事故）。
 *   2. NDJSON 内 at 保持 UTC 瞬时，另加 localDate 字段（人类日历口径）。
 *   3. taskOf：{TODAY}=宿主本地日、{ISO}=UTC 瞬时（临时 prompt + 真实 reflect 协议）。
 *   4. reflect 宿主侧节流：不到 5 天**不 spawn**，记 {skipped:true, reason:'throttle-5d'}，
 *      **不刷 lastRunAt**，同一 dueAt 只记一次；≥5 天/首次正常 spawn。.bak/.tmp 不算 cycle。
 *
 * 集成测试用假 dshBin（临时目录里的 node 脚本）走真实 spawn/节流 → 审计全链路；
 * 写操作只落 mkdtemp 临时目录，REGISTRY/prompt 只读（隔离护栏）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mountPhaseService, taskOf, writeTaskSnapshot } from '../lib/phases/service.js'
import { duePhases, markRan, readPhaseState } from '../lib/phases/schedule.js'
import { readRuns } from '../lib/phases/audit.js'
import { readPhases, TASK_BEGIN, TASK_END } from '../lib/memory-system.js'
import { PACKAGE_ROOT } from '../lib/paths.js'
import { localDate } from '../lib/core/time.js'

// ── 工具 ─────────────────────────────────────────────────────────────

function tempState(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true })
  return { root, state }
}

function cleanup(root) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
}

/** 构造"宿主本地日 ≠ UTC 日"的瞬时（偏东取 00:30，偏西取 23:30；UTC 宿主返回 null）。 */
function skewInstant() {
  const offsetMin = new Date().getTimezoneOffset()
  if (offsetMin === 0) return null
  const now = new Date()
  const hour = offsetMin < 0 ? 0 : 23
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 30, 0, 0)
}

/** 挂一个假 dshBin 的 phase 服务（真实调度链路）。脚本用 .mjs 强制 ESM（临时目录默认 CJS）。 */
function mountFake({ root, state, script, listEntry, manasData = null }) {
  const dshBin = join(root, 'fake-dsh.mjs')
  writeFileSync(dshBin, script, 'utf8')
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  const cfg = { statePath: state, initialTickMs: 10, nodeExe: process.execPath, dshBin, list: [listEntry] }
  const paths = { registry: join(root, 'no-registry.json') }
  if (manasData) paths.manasData = manasData
  const dispose = mountPhaseService({}, cfg, paths, logPath, { canWrite: () => gate })
  return { dispose, logPath, gateOff: () => { gate = false } }
}

async function waitFor(pred, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

// ── 1. writeTaskSnapshot 文件名 = 宿主本地日 ─────────────────────────

test('★ writeTaskSnapshot 文件名用宿主本地日（凌晨差一天事故修复）', () => {
  const d = skewInstant()
  if (!d) return // UTC 宿主无差一天可演示
  const { root, state } = tempState('tb-snap-skew-')
  try {
    const snap = writeTaskSnapshot({ statePath: state }, { phase: 'ingest' }, 'task', d)
    assert.equal(snap.error, undefined)
    const localDay = localDate(d)
    const utcDay = d.toISOString().slice(0, 10)
    assert.notEqual(localDay, utcDay, '构造的瞬时本地日与 UTC 日应差一天')
    assert.equal(snap.file, join(state, 'phase-logs', `ingest-${localDay}.task.txt`))
    assert.ok(!snap.file.includes(`ingest-${utcDay}.task.txt`), '不得再用 UTC 日名')
    assert.ok(existsSync(snap.file))
  } finally { cleanup(root) }
})

test('writeTaskSnapshot 文件名 = localDate(at)（一般瞬时，与 NDJSON 同口径）', () => {
  const { root, state } = tempState('tb-snap-')
  try {
    const at = new Date('2026-11-29T13:05:00Z')
    const snap = writeTaskSnapshot({ statePath: state }, { phase: 'wiki' }, 'task', at)
    assert.equal(snap.file, join(state, 'phase-logs', `wiki-${localDate(at)}.task.txt`))
  } finally { cleanup(root) }
})

// ── 2. taskOf：{TODAY}=本地日 / {ISO}=UTC ────────────────────────────

test('{TODAY}=宿主本地日、{ISO}=UTC 瞬时（taskOf 替换语义）', () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-today-'))
  try {
    writeFileSync(join(root, 'p.md'), `${TASK_BEGIN}\n\`\`\`\nTODAY={TODAY}|ISO={ISO}\n\`\`\`\n${TASK_END}\n`, 'utf8')
    const phase = { phase: 'x', promptFile: 'p.md' }
    const before = new Date()
    const task = taskOf(phase, { root, dataRoot: root }, {})
    const after = new Date()
    const m = /^TODAY=(\d{4}-\d{2}-\d{2})\|ISO=(\S+)$/.exec(task)
    assert.ok(m, `任务形状应为 TODAY=<本地日>|ISO=<UTC>：${task}`)
    assert.ok([localDate(before), localDate(after)].includes(m[1]), '{TODAY} 应是宿主本地日')
    assert.ok(m[2].endsWith('Z'), '{ISO} 应是 UTC 瞬时（带 Z）')
    const t = Date.parse(m[2])
    assert.ok(t >= before.getTime() - 1000 && t <= after.getTime() + 1000, '{ISO} 应是当前瞬时')
    assert.ok(!task.includes('{TODAY}') && !task.includes('{ISO}'), '占位符应被替换')
  } finally { cleanup(root) }
})

test('真实 reflect 协议：{TODAY} 展开成宿主本地日（cycle 名不再差一天）', () => {
  const phases = readPhases(join(PACKAGE_ROOT, 'RUNTIME', 'manas-system', 'REGISTRY.json'))
  const reflect = phases.find((p) => p.phase === 'reflect')
  assert.ok(reflect, 'REGISTRY 有 reflect')
  assert.equal(reflect.minIntervalDays, 5, 'reflect 应带 minIntervalDays:5（宿主侧节流）')
  const before = new Date()
  const task = taskOf(reflect, { root: PACKAGE_ROOT, dataRoot: join(tmpdir(), 'tb-data') }, { userName: '用户', assistantName: '助手' })
  const after = new Date()
  const m = /今天（宿主本地日）：(\d{4}-\d{2}-\d{2})/.exec(task)
  assert.ok(m, 'reflect 任务应含本地日锚点')
  assert.ok([localDate(before), localDate(after)].includes(m[1]), '锚点=宿主本地日')
  assert.ok(!task.includes('{TODAY}'), '{TODAY} 已替换')
  const h = /Reflect 触发 · (\S+)/.exec(task)
  assert.ok(h && h[1].endsWith('Z'), '触发头 ISO 仍是 UTC 瞬时')
})

// ── 3. reflect 宿主侧节流（duePhases 单元）──────────────────────────

const REFLECT = [{ phase: 'reflect', cron: '0 0 * * *', minIntervalDays: 5, enabled: true }]

/** 建一个带 cycle 文件的临时 manas 目录；daysAgo=null 表示空目录。 */
function cycleRoot(prefix, daysAgo, now) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const cycleDir = join(root, 'manas')
  mkdirSync(cycleDir, { recursive: true })
  if (daysAgo != null) {
    const d = new Date(now); d.setDate(d.getDate() - daysAgo)
    writeFileSync(join(cycleDir, `${localDate(d)}.json`), '{}', 'utf8')
  }
  return { root, cycleDir }
}

test('★ 节流: cycle 2 天前 ⇒ 不 spawn，记 skipped:true/throttle-5d，不刷 lastRunAt', () => {
  const now = new Date()
  const { root, cycleDir } = cycleRoot('tb-thr2-', 2, now)
  const state = join(root, 'state'); mkdirSync(state, { recursive: true })
  try {
    const due = duePhases(REFLECT, { statePath: state, now, cycleDir })
    assert.deepEqual(due, [], '节流日不得进 due 列表（不 spawn）')
    const runs = readRuns(state, 5)
    assert.equal(runs.length, 1)
    assert.equal(runs[0].skipped, true)
    assert.equal(runs[0].reason, 'throttle-5d')
    assert.equal(runs[0].phase, 'reflect')
    assert.equal(runs[0].ok, true)
    assert.equal(runs[0].exitCode, 0)
    assert.equal(runs[0].localDate, localDate(now))
    const st = readPhaseState(state).phases.reflect ?? {}
    assert.equal(st.lastRunAt, undefined, '★ 节流跳过绝不刷 lastRunAt')
    assert.ok(st.lastThrottledDueAt, '记去重标记 lastThrottledDueAt')
  } finally { cleanup(root) }
})

test('★ 节流去重: 同一 dueAt 再查 ⇒ 不重复记审计（防每分钟刷屏）', () => {
  const now = new Date()
  const { root, cycleDir } = cycleRoot('tb-thr-dedup-', 2, now)
  const state = join(root, 'state'); mkdirSync(state, { recursive: true })
  try {
    duePhases(REFLECT, { statePath: state, now, cycleDir })
    duePhases(REFLECT, { statePath: state, now, cycleDir })
    const due3 = duePhases(REFLECT, { statePath: state, now, cycleDir })
    assert.deepEqual(due3, [])
    assert.equal(readRuns(state, 10).length, 1, '同一 dueAt 只记一条跳过')
  } finally { cleanup(root) }
})

test('节流边界: cycle 4 天前⇒节流；5 天前⇒放行；6 天前⇒放行', () => {
  const now = new Date()
  for (const [daysAgo, throttled] of [[4, true], [5, false], [6, false]]) {
    const { root, cycleDir } = cycleRoot(`tb-thr-b${daysAgo}-`, daysAgo, now)
    const state = join(root, 'state'); mkdirSync(state, { recursive: true })
    try {
      const due = duePhases(REFLECT, { statePath: state, now, cycleDir })
      if (throttled) {
        assert.deepEqual(due, [], `${daysAgo} 天前应节流`)
        assert.equal(readRuns(state, 5)[0]?.reason, 'throttle-5d')
      } else {
        assert.equal(due.length, 1, `${daysAgo} 天前应放行 spawn`)
        assert.equal(due[0].phase, 'reflect')
        assert.ok(due[0].dueAt)
        assert.equal(readRuns(state, 5).length, 0, '放行日记不记跳过审计')
      }
    } finally { cleanup(root) }
  }
})

test('节流: 首次（无 cycle、无 lastRunAt）⇒ 放行 spawn', () => {
  const now = new Date()
  const { root, cycleDir } = cycleRoot('tb-thr-first-', null, now)
  const state = join(root, 'state'); mkdirSync(state, { recursive: true })
  try {
    const due = duePhases(REFLECT, { statePath: state, now, cycleDir })
    assert.equal(due.length, 1, '首次应放行')
    assert.equal(readRuns(state, 5).length, 0)
  } finally { cleanup(root) }
})

test('节流: .bak / .tmp 不算 cycle（只有近期 .bak ⇒ 仍放行）', () => {
  const now = new Date()
  const { root, cycleDir } = cycleRoot('tb-thr-bak-', null, now)
  const state = join(root, 'state'); mkdirSync(state, { recursive: true })
  try {
    const d = new Date(now); d.setDate(d.getDate() - 1)
    writeFileSync(join(cycleDir, `${localDate(d)}.json.bak`), '{}', 'utf8')
    writeFileSync(join(cycleDir, 'scratch.tmp'), '{}', 'utf8')
    const due = duePhases(REFLECT, { statePath: state, now, cycleDir })
    assert.equal(due.length, 1, '.bak/.tmp 不算 cycle ⇒ 首次放行')
  } finally { cleanup(root) }
})

test('节流回退: 无 cycle 文件但 lastRunAt 2 天前 ⇒ 按 lastRunAt 本地日节流', () => {
  const now = new Date()
  const { root, cycleDir } = cycleRoot('tb-thr-fallback-', null, now)
  const state = join(root, 'state'); mkdirSync(state, { recursive: true })
  try {
    const d2 = new Date(now); d2.setDate(d2.getDate() - 2)
    markRan(state, 'reflect', d2)   // lastRunAt = 2 天前
    const due = duePhases(REFLECT, { statePath: state, now, cycleDir })
    assert.deepEqual(due, [], '回退 lastRunAt 本地日判节流')
    assert.equal(readRuns(state, 5)[0]?.reason, 'throttle-5d')
  } finally { cleanup(root) }
})

test('节流: 无 minIntervalDays 的 phase 不受影响（ingest 正常 due）', () => {
  const now = new Date()
  const { root, cycleDir } = cycleRoot('tb-thr-none-', 0, now)   // 即便有今天的 cycle
  const state = join(root, 'state'); mkdirSync(state, { recursive: true })
  try {
    const phases = [{ phase: 'ingest', cron: '0 4 * * *', enabled: true }]
    const due = duePhases(phases, { statePath: state, now, cycleDir })
    assert.equal(due.length, 1, '无 minIntervalDays ⇒ 不节流')
    assert.equal(due[0].phase, 'ingest')
  } finally { cleanup(root) }
})

// ── 4. 集成：NDJSON 本地日名 + localDate 字段 ────────────────────────

test('集成: phase-logs NDJSON 文件名=宿主本地日，at=UTC、含 localDate 字段', async () => {
  const { root, state } = tempState('tb-ndjson-')
  try {
    const { dispose, gateOff } = mountFake({
      root, state,
      script: "console.log('TIMEBASE-MARKER'); process.exit(0)",
      listEntry: { phase: 'ingest', cron: '0 4 * * *', task: '时间基测试任务' },
    })
    try {
      assert.ok(await waitFor(() => readRuns(state, 1).length > 0), '应出现审计记录')
      const run = readRuns(state, 1)[0]
      assert.equal(run.exitCode, 0)
      const localDay = localDate(new Date(run.at))
      const ndjson = join(state, 'phase-logs', `ingest-${localDay}.ndjson`)
      assert.ok(existsSync(ndjson), `NDJSON 应按本地日命名：${ndjson}`)
      const lines = readFileSync(ndjson, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.ok(lines.length > 0)
      for (const ln of lines) {
        assert.ok(ln.at.endsWith('Z'), 'at 是 UTC 瞬时')
        assert.equal(ln.localDate, localDate(new Date(ln.at)), 'localDate 字段=宿主本地日')
        assert.ok('chunk' in ln)
      }
      assert.ok(lines.some((ln) => String(ln.chunk).includes('TIMEBASE-MARKER')), '输出落进 NDJSON')
      assert.ok(existsSync(join(state, 'phase-logs', `ingest-${localDay}.task.txt`)), 'task.txt 同口径本地日名')
    } finally { gateOff(); dispose() }
  } finally { cleanup(root) }
})

// ── 5. 集成：节流日不 spawn headless ─────────────────────────────────

test('集成: reflect 节流日不 spawn（skipped:true、无输出文件、不刷 lastRunAt）', async () => {
  const { root, state } = tempState('tb-thr-int-')
  const manasData = join(root, 'RUNTIME', 'manas-system', 'data')
  const cycleDir = join(manasData, 'manas')
  mkdirSync(cycleDir, { recursive: true })
  const now = new Date()
  const d2 = new Date(now); d2.setDate(d2.getDate() - 2)
  writeFileSync(join(cycleDir, `${localDate(d2)}.json`), '{}', 'utf8')
  try {
    const { dispose, gateOff } = mountFake({
      root, state, manasData,
      // 若被 spawn 会在脚本旁（临时目录）写 SPAWNED 标记
      script: "import{writeFileSync}from'node:fs';import{fileURLToPath}from'node:url';writeFileSync(fileURLToPath(new URL('SPAWNED',import.meta.url)),'x');process.exit(0)",
      listEntry: { phase: 'reflect', cron: '0 0 * * *', task: 'reflect 测试', minIntervalDays: 5 },
    })
    try {
      assert.ok(await waitFor(() => readRuns(state, 1).some((r) => r.skipped)), '应记一条节流跳过')
      const run = readRuns(state, 1)[0]
      assert.equal(run.skipped, true)
      assert.equal(run.reason, 'throttle-5d')
      assert.equal(run.phase, 'reflect')
      assert.ok(!existsSync(join(root, 'SPAWNED')), '★ 节流日绝不 spawn headless')
      const logsDir = join(state, 'phase-logs')
      assert.ok(!existsSync(logsDir) || readdirSync(logsDir).length === 0, '无 spawn ⇒ 无输出/任务文件')
      const st = readPhaseState(state).phases.reflect ?? {}
      assert.equal(st.lastRunAt, undefined, '★ 不刷 lastRunAt')
      assert.ok(st.lastThrottledDueAt)
    } finally { gateOff(); dispose() }
  } finally { cleanup(root) }
})

test('集成: reflect 满 5 天 ⇒ 正常 spawn（节流不拦真跑）', async () => {
  const { root, state } = tempState('tb-run-int-')
  const manasData = join(root, 'RUNTIME', 'manas-system', 'data')
  const cycleDir = join(manasData, 'manas')
  mkdirSync(cycleDir, { recursive: true })
  const now = new Date()
  const d6 = new Date(now); d6.setDate(d6.getDate() - 6)
  writeFileSync(join(cycleDir, `${localDate(d6)}.json`), '{}', 'utf8')
  try {
    const { dispose, gateOff } = mountFake({
      root, state, manasData,
      script: "import{writeFileSync}from'node:fs';import{fileURLToPath}from'node:url';writeFileSync(fileURLToPath(new URL('SPAWNED',import.meta.url)),'x');console.log('Reflect done');process.exit(0)",
      listEntry: { phase: 'reflect', cron: '0 0 * * *', task: 'reflect 测试', minIntervalDays: 5 },
    })
    try {
      assert.ok(await waitFor(() => existsSync(join(root, 'SPAWNED'))), '满 5 天应真 spawn')
      assert.ok(await waitFor(() => readRuns(state, 1).length > 0), '应出现审计记录')
      const run = readRuns(state, 1)[0]
      assert.equal(run.exitCode, 0)
      assert.ok(!run.skipped, '真跑不标 skipped')
      const st = readPhaseState(state).phases.reflect ?? {}
      assert.ok(st.lastRunAt, '真跑刷 lastRunAt')
    } finally { gateOff(); dispose() }
  } finally { cleanup(root) }
})
