/**
 * **搭讪素材库（囤料）** —— 三层机制的"哪来的话"（DESIGN-proactive-3layer.md §5）。
 *
 * ## 为什么要有它
 *
 * 低能量日**不硬说**（Utility 硬地板 <0.25），但也不能白过——
 * 设计本意是"补偿 ≠ 补课"：低能量时**囤关系向素材**，等高能量日有料可说。
 * 所以 agent 在低能量日被要求去搜一条关系向的东西，经 `proactive_stash` 入库；
 * 之后 `themes.collectSeeds` 把库存并进候选池（`source: 'search:<topic>'`）。
 *
 * ## 为什么落一个独立小文件
 *
 * 素材库是**搭讪素材的池子**，和 `proactive.json` 的状态语义不同：
 * 前者是"可丢的素材"（有 TTL、有上限、可全清），后者是"必须单写者维护的运行期状态"。
 * 混进状态会让 domain schema 越来越重，也会让"清库存"变成改状态。
 * ⇒ 单独 `<state>/proactive-stash.json`，原子写（`statefile.js` 单点）。
 *
 * ## 硬约束（设计 §5）
 *
 * - **库存上限 `M_high`**（默认 6）：满了**拒收**，防"囤到天荒地老"；
 * - **TTL**（默认 7 天）：过期素材不再进候选池（关系话题有保质期）；
 * - 写入**不覆盖**已有条目：同一条种子重复入库 ⇒ 幂等返回"已在库"。
 */

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileAtomicSync } from '../statefile.js'
import { keepRelationLine } from './material.js'

/** 素材库文件名（落 `<state>/`） */
export const STASH_FILE_NAME = 'proactive-stash.json'
/** 默认 TTL：7 天 */
export const DEFAULT_STASH_TTL_HOURS = 168
/** 默认库存上限 */
export const DEFAULT_STASH_CAPACITY = 6
/** TTL 允许范围（小时）：下限 1h（别秒过期），上限 30 天（别囤垃圾） */
const TTL_MIN_HOURS = 1
const TTL_MAX_HOURS = 720

/**
 * 素材库文件路径（`paths.state` 缺失 ⇒ null，调用方据此跳过）。
 *
 * @param {object} paths - lib/paths.js 的解析结果
 * @returns {string|null}
 */
export function stashFileOf(paths) {
  const dir = paths?.state ?? paths?.stateDir ?? null
  return dir ? join(dir, STASH_FILE_NAME) : null
}

/** 内容指纹（16 位十六进制）：同一条种子/出处 ⇒ 同一个 id（幂等 + 路径安全） */
function fingerprintOf(parts) {
  return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12)
}

/** 由种子内容算 id（ASCII、稳定、路径安全 —— domain 的 per-record 后端只认 ASCII key） */
export function stashIdOf({ seed, axis = 'relation', source = '' } = {}) {
  return `stash-${fingerprintOf([String(axis), String(source), String(seed)])}`
}

/** 数字收敛（坏值 ⇒ 默认） */
function num(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

/**
 * 读素材库并**剔除过期条目**（坏文件 ⇒ 空库，不抛）。
 *
 * @param {string|null} file
 * @param {Date} [now]
 * @returns {object[]} 未过期的条目
 */
export function readStash(file, now = new Date()) {
  if (!file || !existsSync(file)) return []
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  // 同 state.js：别人可能用 PowerShell 写进 BOM ⇒ 剥掉再解析
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.entries) ? parsed.entries : [])
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime()
  const out = []
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    if (typeof e.seed !== 'string' || !e.seed.trim()) continue
    const exp = e.expiresAt ? Date.parse(e.expiresAt) : NaN
    if (Number.isFinite(exp) && Number.isFinite(nowMs) && exp <= nowMs) continue   // 过期
    out.push(e)
  }
  return out
}

/** 写素材库（原子写；失败抛给调用方留痕） */
export function writeStash(file, entries) {
  if (!file) return false
  const payload = { version: 1, entries: Array.isArray(entries) ? entries : [] }
  writeFileAtomicSync(file, JSON.stringify(payload, null, 2), 'utf8')
  return true
}

/**
 * 素材库 → 搭讪候选种子（`themes.collectSeeds` 的第五个来源）。
 *
 * @param {string|null} file
 * @param {Date} [now]
 * @returns {{id: string, seed: string, detail: string, axis: string, source: string, date: string|null}[]}
 */
export function collectStashSeeds(file, now = new Date()) {
  return readStash(file, now).map((e) => ({
    id: String(e.id || stashIdOf(e)),
    seed: String(e.seed),
    // 素材本身就是完整的一句关系向种子 ⇒ detail 直接用（进 prompt 时展开这一条）
    detail: String(e.seed),
    axis: e.axis === 'current' ? 'current' : 'relation',
    source: String(e.source || 'search:agent'),
    date: e.createdAt ? String(e.createdAt).slice(0, 10) : null,
  }))
}

/**
 * 条目是否**关系向**（与 `themes.collectSeeds` 入库/收集时同一把尺子）。
 *
 * P2-5（2026-12-01 审计）：被 `keepRelationLine` 过滤的种子进不了候选池，
 * 但旧实现里它们照样占 `M_high` 名额 ⇒ 库存"虚满"、真正能用的料进不来。
 * 修法：入库时就套同一过滤器（不通过 ⇒ 拒收并明确告知），容量也只数关系向条目
 * （老文件里已存在的被过滤项不计入名额）。
 *
 * @param {{seed?: unknown}} entry
 * @returns {boolean}
 */
function isRelationEntry(entry) {
  return keepRelationLine(String(entry?.seed ?? ''))
}

/**
 * 入库一条素材（`proactive_stash` 工具的实现核心）。
 *
 * 拒收条件（设计 §5）：
 * - 种子为空 / 太长（>300 字）⇒ `invalid-seed`
 * - 不像关系向内容（事务/技术腔，`keepRelationLine` 不过）⇒ `off-topic`
 * - 库存未过期**且关系向**的条目已达 `capacity`（默认 M_high=6）⇒ `capacity`
 *
 * 幂等：同一条（同 axis/source/seed）已在库 ⇒ `duplicate`，不重复写。
 *
 * @param {{seed: string, axis?: string, source?: string, ttlHours?: number}} input
 * @param {{file: string|null, now?: Date, capacity?: number, defaultTtlHours?: number}} opts
 * @returns {{ok: boolean, reason: string, count: number, id?: string}}
 */
export function stashSeed(input = {}, opts = {}) {
  const file = opts.file ?? null
  const now = opts.now instanceof Date ? opts.now : new Date(opts.now ?? Date.now())
  const capacity = num(opts.capacity, DEFAULT_STASH_CAPACITY)
  const rawSeed = String(input.seed ?? '').replace(/\s+/g, ' ').trim()
  if (!rawSeed || rawSeed.length > 300) {
    return { ok: false, reason: 'invalid-seed', count: readStash(file, now).filter(isRelationEntry).length }
  }
  if (!file) return { ok: false, reason: 'no-stash-file', count: 0 }

  const axis = input.axis === 'current' ? 'current' : 'relation'
  const source = String(input.source ?? '').trim() || 'search:agent'
  const id = stashIdOf({ seed: rawSeed, axis, source })

  const entries = readStash(file, now)
  // 容量只数"真能进候选池"的关系向条目（P2-5）
  const relationEntries = entries.filter(isRelationEntry)
  // 入库就套过滤器：事务/技术腔的种子进不了候选池，不该占库存（明确告知拒收原因）
  if (!keepRelationLine(rawSeed)) {
    return { ok: false, reason: 'off-topic', count: relationEntries.length, id }
  }
  if (entries.some((e) => e.id === id)) {
    return { ok: false, reason: 'duplicate', count: relationEntries.length, id }
  }
  if (relationEntries.length >= capacity) {
    return { ok: false, reason: 'capacity', count: relationEntries.length, id }
  }

  const ttlHours = Math.min(
    TTL_MAX_HOURS,
    Math.max(TTL_MIN_HOURS, num(input.ttlHours, num(opts.defaultTtlHours, DEFAULT_STASH_TTL_HOURS))),
  )
  const createdAt = now.toISOString()
  const entry = {
    id,
    seed: rawSeed,
    axis,
    source,
    createdAt,
    expiresAt: new Date(now.getTime() + ttlHours * 3600_000).toISOString(),
  }
  const next = [...entries, entry]
  writeStash(file, next)
  return { ok: true, reason: 'stored', count: relationEntries.length + 1, id }
}
