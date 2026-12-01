#!/usr/bin/env node
/**
 * memory-export.mjs —— 记忆导出 CLI（v1.1.0 · P3）
 *
 * wiki phase 调它拿「固化记忆」候选，抽象成人格材料（断言/洞察/基因）。
 * 导出带 id：wiki 断言的 `来源` 写 `"memory#<id> · <source_ref>"` 形成出处链。
 *
 * 用法：
 *   node memory-export.mjs --data-root <DATA> [--out candidates.json]
 *   node memory-export.mjs --data-root <DATA> --mode all
 *   node memory-export.mjs --data-root <DATA> --min-recall 0 --min-age-days 0   # 手工早期抽象
 *
 * 固化闸门（2026-11-28 · P2-F3 起可配）：
 *   优先级 CLI 旗标 > state/fact-memory.config.json（宿主写，Config factMemory.solidify，
 *   默认 0.6 / 0 次 / 3 天）> 库级严格默认（0.6 / 2 次 / 7 天，无配置文件时保持旧行为）。
 *   mode=solidified 且固化候选 0 条 ⇒ **降级**按重要度取 top-N（≤20），
 *   输出 degraded:true、每条 solidified:false（只进 02-USER/04-INSIGHTS，不进 01-IDENTITY）。
 * 输出：{ ok, mode, count, solidify, degraded, memories: [ {id,subject,predicate,object,type,source_ref,quote,...} ] }
 * 开关闸门同 upsert/decay：无 state/fact-memory.enabled 标志 ⇒ gated。
 */

import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths } from '../../lib/paths.js'
import { openMemoryStore } from '../../lib/memory/store.js'
import { selectSolidified, selectDegraded, exportRow, resolveSolidify, DEGRADED_LIMIT } from '../../lib/memory/export.js'

/** 读宿主写的闸门配置（缺失/坏 JSON ⇒ {}，回落库级默认；绝不抛）。 */
function readConfigSolidify(stateDir) {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, 'fact-memory.config.json'), 'utf8'))
    return (raw && typeof raw.solidify === 'object' && raw.solidify) || {}
  } catch {
    return {}
  }
}

function parseArgs(argv) {
  const out = {
    db: '', dataRoot: '', out: '', mode: 'solidified', limit: 50,
    minImportance: undefined, minRecall: undefined, minAgeDays: undefined,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--db') out.db = argv[++i] ?? ''
    else if (a === '--data-root') out.dataRoot = argv[++i] ?? ''
    else if (a === '--out') out.out = argv[++i] ?? ''
    else if (a === '--mode') out.mode = argv[++i] ?? 'solidified'
    else if (a === '--limit') out.limit = Number(argv[++i]) || 50
    else if (a === '--min-importance') out.minImportance = Number(argv[++i])
    else if (a === '--min-recall') out.minRecall = Number(argv[++i])
    else if (a === '--min-age-days') out.minAgeDays = Number(argv[++i])
  }
  return out
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const paths = resolvePaths({ dataRoot: args.dataRoot || undefined })
  const dbPath = args.db || paths.memoryDb
  const emit = (obj) => {
    const line = JSON.stringify(obj, null, 2)
    console.log(line)
    if (args.out) { try { writeFileSync(args.out, line, 'utf8') } catch { /* ignore */ } }
  }

  if (!args.db && !existsSync(join(paths.state, 'fact-memory.enabled'))) {
    emit({ ok: true, gated: true, reason: '事实记忆未启用', db: dbPath, memories: [] })
    return
  }

  let store
  try {
    store = openMemoryStore(dbPath, { readonly: true })
  } catch (err) {
    emit({ ok: false, db: dbPath, error: `库打开失败：${err?.message ?? err}`, memories: [] })
    process.exit(1)
  }
  try {
    const active = store.list({ status: 'active' })
    let picked
    let degraded = false
    let gate = null
    if (args.mode === 'all') {
      picked = active
    } else {
      // 闸门：配置文件（宿主写）← CLI 旗标覆盖（最高优先）；都没有 ⇒ 库级严格默认
      const cli = {}
      if (Number.isFinite(args.minImportance)) cli.minImportance = args.minImportance
      if (Number.isFinite(args.minRecall)) cli.minRecall = args.minRecall
      if (Number.isFinite(args.minAgeDays)) cli.minAgeDays = args.minAgeDays
      gate = resolveSolidify(readConfigSolidify(paths.state), cli)
      picked = selectSolidified(active, gate)
      if (!picked.length) {
        // 降级出口（P2-F3）：严格闸门 0 候选 ≠ 没材料——按重要度给 top-N（≤20），
        // 标 degraded:true / solidified:false，wiki 只许拿去进 02-USER/04-INSIGHTS。
        degraded = true
        picked = selectDegraded(active, { limit: Math.min(DEGRADED_LIMIT, args.limit) })
      }
    }
    picked = picked.slice(0, args.limit)
    const memories = picked.map((m) => {
      const row = exportRow(m)
      if (args.mode !== 'all') row.solidified = !degraded
      return row
    })
    emit({
      ok: true, mode: args.mode, db: dbPath, count: picked.length,
      ...(gate ? { solidify: gate, degraded } : {}),
      memories,
    })
  } finally {
    try { store.close() } catch { /* ignore */ }
  }
}

main()