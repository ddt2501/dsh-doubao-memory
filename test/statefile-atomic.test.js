/**
 * P2 回归：**统一原子写**（唯一临时名 + rename）—— 2026-11-28。
 *
 * 旧实现五处固定 `${file}.tmp`：双写者/双实例会抢同一个临时文件，
 * 一个写一个 rename ⇒ 半截内容 / ENOENT。现在统一走 lib/statefile.js。
 *
 * 断言：
 *   1. tmp 名含 pid 且每次不同（并发写者不会撞名）；
 *   2. 原子写落盘后内容正确、目录里**没有残留临时文件**；
 *   3. 连续覆盖写同一目标不产生冲突；目标父目录自动创建；
 *   4. 真正的"两写者"并行（Promise.all 无法并行同步 IO，用交错调用模拟）后目标仍合法。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tmpPathFor, writeFileAtomicSync } from '../lib/statefile.js'

test('P2：临时文件名唯一（pid + 随机），不会两个写者撞同一个 .tmp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statefile-tmp-'))
  try {
    const file = join(dir, 'state.json')
    const names = new Set()
    for (let i = 0; i < 200; i++) {
      const tmp = tmpPathFor(file)
      assert.ok(tmp.startsWith(`${file}.tmp-`), `临时名应以目标文件为前缀：${tmp}`)
      assert.ok(tmp.includes(String(process.pid)), '临时名应含 pid')
      assert.ok(!names.has(tmp), `临时名重复：${tmp}`)
      names.add(tmp)
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P2：原子写成功后没有 .tmp 残留，父目录自动创建', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statefile-atomic-'))
  try {
    const file = join(dir, 'nested', 'deep', 'state.json')
    writeFileAtomicSync(file, JSON.stringify({ ok: 1 }))
    assert.equal(readFileSync(file, 'utf8'), '{"ok":1}')

    const leftovers = []
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.name.includes('.tmp-')) leftovers.push(p)
      }
    }
    walk(dir)
    assert.deepEqual(leftovers, [], '不得残留临时文件')
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P2：同名目标的并发写者（交错调用）不会留半截/冲突', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statefile-race-'))
  try {
    const file = join(dir, 'runs.json')
    // 模拟两个写者：各拿自己的 tmp 名、各自写完再 rename。
    // 真实多进程也走同一条路径（tmp 名唯一 ⇒ 互不覆盖）。
    writeFileAtomicSync(file, JSON.stringify({ who: 1 }))
    writeFileAtomicSync(file, JSON.stringify({ who: 2 }))
    writeFileAtomicSync(file, JSON.stringify({ who: 3 }))
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { who: 3 })

    // 写入后目标始终是完整 JSON（不会读到半截）
    for (let i = 0; i < 50; i++) writeFileAtomicSync(file, JSON.stringify({ n: i, padding: 'x'.repeat(1000) }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).n, 49)
    assert.deepEqual(
      readdirSync(dir).filter((n) => n.includes('.tmp-')),
      [],
      '并发写后不得残留临时文件',
    )
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P2：写失败会清理自己的临时文件并保留原内容', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statefile-fail-'))
  try {
    const file = join(dir, 'state.json')
    writeFileAtomicSync(file, 'good')
    // 目标父路径变成文件 ⇒ 再写会 ENOTDIR/EEXIST（不同平台错误码，不关心具体码）
    const blocker = join(dir, 'blocked')
    writeFileSync(blocker, 'x')
    assert.throws(() => writeFileAtomicSync(join(blocker, 'state.json'), 'bad'))
    assert.equal(readFileSync(file, 'utf8'), 'good')
    assert.ok(!readdirSync(dir).some((n) => n.includes('state.json.tmp-')), '失败写入不得留临时文件')
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
