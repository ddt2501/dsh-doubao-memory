/**
 * P2 批次 A · item 3（F6 审计字段小修）回归测试（2026-11-28）。
 *
 * ## 背景（为什么这些断言必须存在）
 *
 * - **失败恒 error=null**：旧 done() 只记 `error: error ?? null`，而 'exit' 事件
 *   不带 error ⇒ 非零退出的审计记录 error 恒 null（markFailed 里却有
 *   'exitCode N'）——两处口径不一致，复盘时看不到失败原因。
 *   现在：error = 显式错误 ?? stderr 尾部（~500 字符环缓冲）?? 'exitCode N'。
 * - **节流跳过伪装 ok 真跑**：reflect 节流跳过时回 "Reflect skipped: ..." 并
 *   退出 0 ⇒ 审计里与真跑无法区分。现在：输出含 "<Phase> skipped" 且干净退出
 *   ⇒ run.skipped = true。
 * - **时间戳无偏移**：08-LOGS 段标题 / last-*.json 的 lastRun 强制带 +08:00；
 *   normalize 的段标题正则必须认新格式（否则去重静默失效），也兼容旧格式。
 * - **REGISTRY 口径漂移**：id 恒 null（按 phase 名键控）、ingest 04:00（与 cron
 *   一致）、lint 对齐检查读 REGISTRY + phase-runs.json（不再 schedule_list）。
 *
 * 集成测试用**假 dshBin**（临时目录里的 node 脚本）走真实 spawn → done → recordRun
 * 全链路；写操作只落 mkdtemp 临时目录，REGISTRY/prompt 只读。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mountPhaseService, detectSkipped } from '../lib/phases/service.js'
import { readRuns } from '../lib/phases/audit.js'
import { dedupeLogs } from '../lib/phases/normalize.js'
import { readPhases } from '../lib/memory-system.js'
import { PACKAGE_ROOT } from '../lib/paths.js'

// ── 工具 ─────────────────────────────────────────────────────────────

function tempRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true })
  return { root, state }
}

function readLog(logPath) {
  try { return readFileSync(logPath, 'utf8') } catch { return '' }
}

/**
 * 用假 dshBin 跑一次真实 phase 调度（spawn → exit → done → recordRun）。
 * cron 用 '0 4 * * *'：无状态时必 due（最近一次 04:00 已过），跑过一次后
 * markRan/markFailed 保证同一分钟内不会再次 due。
 */
async function runFakePhase({ root, state, phase, script }) {
  const dshBin = join(root, 'fake-dsh.js')
  writeFileSync(dshBin, script, 'utf8')
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  const cfg = {
    statePath: state,
    initialTickMs: 10,
    nodeExe: process.execPath,   // 测试跑在真 node 里（不是 Electron）
    dshBin,
    list: [{ phase, cron: '0 4 * * *', task: '审计测试任务' }],
  }
  const dispose = mountPhaseService({}, cfg, { registry: join(root, 'no-registry.json') }, logPath, {
    // done() 里 3 秒后的补位 tick 会被这个 gate 拦下（避免清理后再 spawn）
    canWrite: () => gate,
  })
  try {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const runs = readRuns(state, 5)
      if (runs.length) return runs[0]
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error(`超时：没有审计记录。日志：${readLog(logPath).slice(0, 600)}`)
  } finally {
    gate = false
    dispose()
  }
}

// ── 1. detectSkipped 单元测试 ────────────────────────────────────────

test('F6: detectSkipped 认 reflect 节流标记（两种文案）', () => {
  assert.equal(detectSkipped('reflect', 'Reflect skipped: cycle already today'), true)
  assert.equal(detectSkipped('reflect', '前面有些输出\nReflect skipped: last cycle 2026-11-27\n'), true)
  assert.equal(detectSkipped('reflect', 'REFLECT SKIPPED: x'), true, '大小写不敏感')
})

test('F6: detectSkipped 不误报（真跑报告 / 空输出 / 别的 phase）', () => {
  assert.equal(detectSkipped('reflect', 'Reflect done · 2026-11-28 · cycle JSON 写入'), false)
  assert.equal(detectSkipped('reflect', ''), false)
  assert.equal(detectSkipped('reflect', null), false)
  assert.equal(detectSkipped('wiki', 'Reflect skipped: cycle already today'), false, '标记必须匹配自己的 phase')
  assert.equal(detectSkipped('', 'Reflect skipped: x'), false)
})

test('F6: detectSkipped 通用约定（<Phase> skipped）+ 自定义名正则安全', () => {
  assert.equal(detectSkipped('wiki', 'Wiki skipped: nothing new'), true)
  assert.equal(detectSkipped('my.phase', 'My.phase skipped: x'), true, '点号按字面匹配，不是正则通配')
  assert.equal(detectSkipped('my.phase', 'MyXphase skipped: x'), false)
})

// ── 2. 集成：非零退出 ⇒ error ≠ null ─────────────────────────────────

test('F6: 非零退出 + stderr ⇒ error 记 stderr 尾部（≤500 字符），ok=false', async () => {
  const { root, state } = tempRoot('f6-stderr-')
  try {
    const run = await runFakePhase({
      root, state, phase: 'lint',
      script: "process.stderr.write('E'.repeat(2000) + 'STDERR-TAIL-MARKER'); process.exit(3)",
    })
    assert.equal(run.exitCode, 3)
    assert.equal(run.ok, false)
    assert.ok(run.error, 'error 不得为 null')
    assert.ok(run.error.includes('STDERR-TAIL-MARKER'), `error 应含 stderr 尾部：${run.error}`)
    assert.ok(run.error.length <= 500, `stderr 尾部环缓冲 ≤500 字符：${run.error.length}`)
    assert.ok(!run.skipped, '失败不是跳过')
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

test('F6: 非零退出 + 无 stderr ⇒ error = "exitCode N"（与 markFailed 同口径）', async () => {
  const { root, state } = tempRoot('f6-silent-')
  try {
    const run = await runFakePhase({
      root, state, phase: 'wiki',
      script: 'process.exit(3)',
    })
    assert.equal(run.exitCode, 3)
    assert.equal(run.ok, false)
    assert.equal(run.error, 'exitCode 3')
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

// ── 3. 集成：节流跳过 ⇒ skipped:true ─────────────────────────────────

test('F6: 退出 0 + "Reflect skipped" ⇒ skipped:true（不再伪装 ok 真跑）', async () => {
  const { root, state } = tempRoot('f6-skip-')
  try {
    const run = await runFakePhase({
      root, state, phase: 'reflect',
      script: "console.log('Reflect skipped: last cycle 2026-11-27'); process.exit(0)",
    })
    assert.equal(run.exitCode, 0)
    assert.equal(run.ok, true, '跳过仍是干净退出')
    assert.equal(run.skipped, true, '节流跳过必须可区分')
    assert.equal(run.error, null)
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

test('F6: 退出 0 + 正常报告 ⇒ 无 skipped 标记（真跑不受影响）', async () => {
  const { root, state } = tempRoot('f6-run-')
  try {
    const run = await runFakePhase({
      root, state, phase: 'reflect',
      script: "console.log('Reflect done · 2026-11-28 · cycle JSON 写入 · SNAPSHOT 覆盖'); process.exit(0)",
    })
    assert.equal(run.exitCode, 0)
    assert.equal(run.ok, true)
    assert.ok(!run.skipped, '真跑不得标 skipped')
    assert.equal(run.error, null)
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

// ── 4. normalize：08-LOGS 新标题格式（带偏移）仍去重 ─────────────────

test('F6: dedupeLogs 认带 +08:00 偏移的新段标题（同时间戳去重、补跑保留）', () => {
  const { root } = tempRoot('f6-logs-')
  try {
    const vault = join(root, 'VAULT')
    mkdirSync(vault, { recursive: true })
    const logs = [
      '# 08-LOGS', '',
      '## [2026-11-29 04:00+08:00] lint', '- 第一次（该留）', '', '---', '',
      '## [2026-11-29 06:00+08:00] lint', '- 补跑（不同时间戳，该留）', '', '---', '',
      '## [2026-11-29 06:00+08:00] lint', '- 同一时间戳重复（该删）', '', '---',
    ].join('\n')
    writeFileSync(join(vault, '08-LOGS.md'), logs, 'utf8')
    const r = dedupeLogs({ vault }, null)
    const after = readFileSync(join(vault, '08-LOGS.md'), 'utf8')
    assert.equal(r.removed, 1, `只删同时间戳重复段：${r.removed}`)
    assert.ok(after.includes('第一次（该留）'))
    assert.ok(after.includes('补跑（不同时间戳，该留）'))
    assert.ok(!after.includes('同一时间戳重复'))
    // 幂等
    assert.equal(dedupeLogs({ vault }, null).removed, 0)
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('F6: dedupeLogs 兼容旧格式（无偏移 / 带秒 / Z）', () => {
  const { root } = tempRoot('f6-logs-old-')
  try {
    const vault = join(root, 'VAULT')
    mkdirSync(vault, { recursive: true })
    const logs = [
      '## [2026-11-18 04:00] ingest', '- 旧格式第一次', '', '---', '',
      '## [2026-11-18 04:00] ingest', '- 旧格式重复（该删）', '', '---', '',
      '## [2026-11-18 04:00:00Z] wiki', '- Z 格式第一次', '', '---', '',
      '## [2026-11-18 04:00:00Z] wiki', '- Z 格式重复（该删）', '', '---',
    ].join('\n')
    writeFileSync(join(vault, '08-LOGS.md'), logs, 'utf8')
    const r = dedupeLogs({ vault }, null)
    const after = readFileSync(join(vault, '08-LOGS.md'), 'utf8')
    assert.equal(r.removed, 2)
    assert.ok(after.includes('旧格式第一次') && after.includes('Z 格式第一次'))
    assert.ok(!after.includes('旧格式重复') && !after.includes('Z 格式重复'))
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

// ── 5. REGISTRY ↔ prompt 口径一致性（只读干跑，防漂移） ──────────────

const REGISTRY_PATH = join(PACKAGE_ROOT, 'RUNTIME', 'manas-system', 'REGISTRY.json')
const REGISTRY = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))
const PHASES = readPhases(REGISTRY_PATH)
const BY_NAME = Object.fromEntries(PHASES.map((p) => [p.phase, p]))

test('REGISTRY 纠偏: id 恒 null（按 phase 名键控，不再回填 schedule uuid）', () => {
  assert.equal(PHASES.length, 4)
  for (const p of PHASES) assert.equal(p.id, null, `${p.phase}.id 应为 null`)
  assert.ok(REGISTRY.notes.some((n) => n.includes('名键控')), 'notes 应注明按 phase 名键控')
})

test('REGISTRY 纠偏: ingest 时刻口径 04:00 与 cron 一致（prompt 标题同步）', () => {
  assert.equal(BY_NAME.ingest.cron, '0 4 * * *')
  assert.ok(BY_NAME.ingest.purpose.includes('04:00'), `purpose：${BY_NAME.ingest.purpose}`)
  assert.ok(!BY_NAME.ingest.purpose.includes('04:30'))
  const ingestMd = readFileSync(join(PACKAGE_ROOT, 'RUNTIME', 'prompts', 'ingest.md'), 'utf8')
  assert.ok(ingestMd.includes('每日 04:00 跑'), 'ingest.md 标题应为 04:00')
  assert.ok(!ingestMd.includes('04:30'))
})

test('REGISTRY 纠偏: lint 对齐检查读 REGISTRY + phase-runs.json（不再 schedule_list）', () => {
  const reads = BY_NAME.lint.readsFrom.join(' ')
  assert.ok(reads.includes('REGISTRY.json'), `readsFrom：${reads}`)
  assert.ok(reads.includes('phase-runs.json'))
  assert.ok(!reads.includes('schedule_list'))
  const lintMd = readFileSync(join(PACKAGE_ROOT, 'RUNTIME', 'prompts', 'lint.md'), 'utf8')
  assert.ok(lintMd.includes('phase-runs.json'), 'lint.md 第 7 项应改读 phase-runs.json')
  assert.ok(lintMd.includes('REGISTRY.json'))
})

test('REGISTRY 纠偏: designDoc 单一真源归包 docs/；notes 是 phase 服务口径', () => {
  assert.ok(REGISTRY.designDoc.startsWith('{PKG}'), `designDoc：${REGISTRY.designDoc}`)
  const abs = join(PACKAGE_ROOT, REGISTRY.designDoc.replace('{PKG}', '').replace(/^[\\/]+/, '').replace(/\\/g, '/'))
  assert.ok(existsSync(abs), `designDoc 展开后应存在：${abs}`)
  const notes = REGISTRY.notes.join(' ')
  assert.ok(notes.includes('phase 服务'), 'notes 应注明主路径是 phase 服务')
  assert.ok(notes.includes('回退'), 'notes 应注明 schedule 注册是回退保留')
  assert.ok(notes.includes('phaseModel.custom'), 'notes 应注明 phaseModel.custom 仅回退有效')
})

test('F6 时间基: 四份 prompt 的 LLM 写产物时间戳强制带 +08:00 偏移', () => {
  for (const name of ['ingest', 'wiki', 'lint', 'reflect']) {
    const md = readFileSync(join(PACKAGE_ROOT, 'RUNTIME', 'prompts', `${name}.md`), 'utf8')
    assert.ok(md.includes('+08:00'), `${name}.md 应含 +08:00 偏移要求`)
    assert.ok(md.includes(`last-${name}.json`), `${name}.md 应写明 last-${name}.json`)
    assert.ok(/lastRun/.test(md), `${name}.md 应写明 lastRun 字段`)
  }
  const lintMd = readFileSync(join(PACKAGE_ROOT, 'RUNTIME', 'prompts', 'lint.md'), 'utf8')
  assert.ok(lintMd.includes('## [YYYY-MM-DD HH:MM+08:00] lint'), 'lint 报告模板标题带偏移')
  assert.ok(lintMd.includes('时间戳偏移'), 'lint 检查项应含时间戳偏移')
  const wikiMd = readFileSync(join(PACKAGE_ROOT, 'RUNTIME', 'prompts', 'wiki.md'), 'utf8')
  assert.ok(wikiMd.includes('## [YYYY-MM-DD HH:MM+08:00] wiki'), 'wiki LOGS 段标题带偏移')
  assert.ok(!wikiMd.includes('../../../DESIGN/WikiMeta-Schema.md'), 'wiki 不应再有 DESIGN 相对链接')
  assert.ok(wikiMd.includes('{PKG}\\docs\\WikiMeta-Schema.md'), 'WikiMeta-Schema 指向包 docs/')
})