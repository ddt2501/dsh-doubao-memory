/**
 * P1-3 回归测试：`openMemoryStore` 打开后的初始化失败必须**关闭句柄**。
 *
 * 旧实现：`new DatabaseSync()` 成功之后，`PRAGMA` / `migrate()` / 首批 `prepare()`
 * 任何一步抛错都直接抛出，把 SQLite 句柄留给 GC。Windows 上句柄占着文件
 * ⇒ `rmSync` 报 EPERM、重试打开会撞锁；GC 时机不确定 = 泄漏连接
 * （2026-11-28 全量 review P1-3）。
 *
 * 修法：open 之后所有初始化包在 try 里，失败先 `close()` 再抛原错误。
 *
 * 验证方式（Windows）：SQLite 连接打开期间文件**删不掉**（EPERM，已实测），
 * 关闭后能删。⇒ 失败路径跑完后直接 `rmSync(dbPath)`：
 *   - 修好了 ⇒ 删得掉（句柄已关）；
 *   - 又漏了 ⇒ 这里 EPERM，测试红。
 *
 * 覆盖两条失败路径：
 *   1. `migrate()` 抛（未知 schema 版本）
 *   2. `migrate()` 成功之后的**首批 prepare 抛**（表缺列）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openMemoryStore } from '../lib/memory/store.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'memory-store-fail-'))
}

test('open 后 migrate 失败 ⇒ 句柄已关闭（文件可删）', () => {
  const dir = tempDir()
  const dbPath = join(dir, 'bad-migrate.db')
  const raw = new DatabaseSync(dbPath)
  // 占住 `memory` 这个名字（v0 迁移要 `CREATE VIEW memory`）⇒ migrate 必抛
  raw.exec('CREATE TABLE memory (id INTEGER PRIMARY KEY)')
  raw.close()

  try {
    let err = null
    try {
      openMemoryStore(dbPath)
    } catch (e) {
      err = e
    }
    assert.ok(err, '迁移冲突（memory 名字被占）应抛错')
    // 关键断言：句柄若没关，Windows 上这里 EPERM
    rmSync(dbPath)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('open 后首批 prepare 失败 ⇒ 句柄已关闭（文件可删）', () => {
  const dir = tempDir()
  const dbPath = join(dir, 'bad-table-shape.db')
  const raw = new DatabaseSync(dbPath)
  // user_version >= SCHEMA_VERSION ⇒ migrate() 直接返回；但表缺列 ⇒ prepare 必抛
  raw.exec('PRAGMA user_version = 2')
  raw.exec('CREATE TABLE memory_gist (id INTEGER PRIMARY KEY)')
  raw.close()

  try {
    let err = null
    try {
      openMemoryStore(dbPath)
    } catch (e) {
      err = e
    }
    assert.ok(err, '表缺列时 prepare 应抛错')
    // 关键断言：句柄若没关，Windows 上这里 EPERM
    rmSync(dbPath)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('正常打开仍可用（修复不削弱成功路径）', () => {
  const dir = tempDir()
  const dbPath = join(dir, 'ok.db')
  try {
    const store = openMemoryStore(dbPath)
    assert.equal(typeof store.insert, 'function')
    assert.equal(store.count(), 0)
    store.close()
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
