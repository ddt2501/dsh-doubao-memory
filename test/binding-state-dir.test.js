/**
 * P1-3 回归：phase 绑定记录（drives schedule 删除）移入 **stateDir**（2026-11-28）。
 *
 * 旧位置 `dirname(dataRoot)`（人格库根）：在 stateDir 之外、跨人格共享，
 * 双开/换人格时两个实例抢同一份绑定 ⇒ 互相删对方的 schedule 任务。
 *
 * 本测试断言：
 *   1. `bindingPath()` 落在 `<stateDir>` 内；
 *   2. 旧路径（dirname(dataRoot)）的记录会被**一次性迁移**到新位置后仍然生效；
 *   3. 新位置的绑定能被 cleanupPhaseTasks 正确读取并只删自己的 title。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { bindingPath, cleanupPhaseTasks, BINDING_FILE } from '../lib/memory-system.js'

/** 一次性的 schedule 双打：list 返回 tasks；edit(delete) 记录 id */
function makeSchedule(tasks) {
  const removed = []
  return {
    removed,
    async list() { return { items: tasks } },
    async edit({ id, action }) { if (action === 'delete') removed.push(id) },
  }
}

test('P1-3：bindingPath 在 <stateDir> 内，不再在 dirname(dataRoot)', () => {
  const root = mkdtempSync(join(tmpdir(), 'binding-path-'))
  const dataRoot = join(root, 'persona', '豆包')
  const state = join(dataRoot, 'RUNTIME', 'state')
  try {
    const p = bindingPath({ dataRoot, state })
    assert.equal(p, join(state, BINDING_FILE))
    assert.notEqual(p, join(dirname(dataRoot), BINDING_FILE), '不得留在人格库根')
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P1-3：旧位置绑定一次性迁移到 stateDir 后 cleanup 仍然生效', async () => {
  const root = mkdtempSync(join(tmpdir(), 'binding-migrate-'))
  const dataRoot = join(root, 'persona', '豆包')
  const state = join(dataRoot, 'RUNTIME', 'state')
  const logPath = join(root, 'log.jsonl')
  const titles = ['豆包·Daily Ingest', '豆包·Weekly Wiki']
  try {
    mkdirSync(join(root, 'persona'), { recursive: true })
    const legacy = join(dirname(dataRoot), BINDING_FILE)
    writeFileSync(legacy, JSON.stringify({ dataRoot, titles, mode: 'new' }), 'utf8')

    const tasks = [
      { id: 't1', title: titles[0] },
      { id: 't2', title: titles[1] },
      { id: 'u1', title: '用户自己建的任务' },
    ]
    const sched = makeSchedule(tasks)
    const res = await cleanupPhaseTasks(sched, { dataRoot, state }, logPath)

    assert.equal(res.deleted, 2, '迁移后的 binding 仍要能删掉两个 phase')
    assert.deepEqual(sched.removed.sort(), ['t1', 't2'])
    assert.ok(!sched.removed.includes('u1'), '绝不碰用户自己建的任务')

    // 迁移：新位置出现绑定文件（内容含 dataRoot + titles）
    const migrated = bindingPath({ dataRoot, state })
    assert.ok(existsSync(migrated), '旧绑定应迁移到 <stateDir>')
    const parsed = JSON.parse(readFileSync(migrated, 'utf8'))
    assert.equal(parsed.dataRoot, dataRoot)
    assert.deepEqual(parsed.titles, titles)
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P1-3：新位置绑定独立生效（不需要旧文件）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'binding-new-'))
  const dataRoot = join(root, 'persona', '豆包')
  const state = join(root, 'state')
  const logPath = join(root, 'log.jsonl')
  try {
    mkdirSync(state, { recursive: true })
    writeFileSync(bindingPath({ dataRoot, state }), JSON.stringify({ dataRoot, titles: ['豆包·Daily Ingest'] }), 'utf8')
    const sched = makeSchedule([{ id: 'x1', title: '豆包·Daily Ingest' }, { id: 'u1', title: '别的任务' }])
    const res = await cleanupPhaseTasks(sched, { dataRoot, state }, logPath)
    assert.equal(res.deleted, 1)
    assert.deepEqual(sched.removed, ['x1'])
    assert.ok(!existsSync(join(dirname(dataRoot), BINDING_FILE)), '新实现不得再往人格库根写绑定')
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
