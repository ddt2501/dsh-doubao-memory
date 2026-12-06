/**
 * 主动搭讪状态的**唯一读写入口**（single-writer facade）。
 *
 * ## 为什么要有这层（2026-11-28 修 P1-1：双写者 → 单写者）
 *
 * 修之前是"**双轨双写**"：
 *   - 读：domain 优先、文件兜底；
 *   - 写：先 `writeDomainState()`，再 `saveState()` 镜像一份；
 *   - 于是 domain 与 `proactive.json` **同时**都是"可写的权威"，
 *     而 ingest phase 这类外部进程还会绕过插件直接改**两边**的落盘 JSON。
 *
 * 结果（实测事故）：11-26 00:08 插件跨日重抽，把**内存里的旧快照**写回，
 * 覆盖掉 ingest 刚写进 `proactive.json` 的 `lastUserMessageAt`
 * ⇒ 沉默计时基准回滚到 11-23（实际最后发言 11-25）。
 *
 * ## 现在的规则（同一时刻只有一个权威写者）
 *
 * | domain | 读 | 写 |
 * |---|---|---|
 * | 可用 | domain（domain 里还没有记录时才回落文件，用于首次迁移） | **只写 domain**，文件一律不碰 |
 * | 不可用 | 文件 | **只写文件** |
 *
 * 文件从此只是"**可迁移镜像**"：domain 可用时插件不写它；
 * 它由 ingest 之类的**外部**进程维护，只在 domain 不可用 / 换到新 `$DSH_HOME`
 * 迁移时被读。这样就不会出现"插件拿旧内存快照把外部写入盖掉"。
 *
 * ## 只前进不回退
 *
 * `lastUserMessageAt` 是"他最后一次说话的时刻"，语义上单调不回退。
 * 但插件写的是**整份状态快照**（先读后写）⇒ 读与写之间若有别的写者更新了它，
 * 写回就会把新值覆盖成旧值。⇒ `write()` 在落盘前**重读权威状态**，
 * 取两者中更晚的 `lastUserMessageAt`（旧值不可解析时保守保留现有值）。
 *
 * @see ./state.js —— 文件轨/domain 轨的底层 IO（本模块是它们之上的唯一策略层）
 * @see ./storage.js —— domain 的 schema 与 open
 */

import { readDomainState, writeDomainState, loadState, saveState } from './state.js'
import { STATE_KEY } from './storage.js'

/**
 * 取两个时间值里**更晚**的那个（`lastUserMessageAt` 只前进不回退）。
 *
 * 容错：
 *   - 只有一边能解析 ⇒ 用能解析的那边；
 *   - 都不可解析 ⇒ 保留 `a`（"现有值"），绝不因为格式坏就把它清成 `b`；
 *   - 两边都为空 ⇒ `null`。
 *
 * @param {string|null|undefined} a - 现有（权威）时间
 * @param {string|null|undefined} b - 候选（要写入）时间
 * @returns {string|null}
 */
export function laterIso(a, b) {
  const isEmpty = (v) => v === null || v === undefined || v === ''
  if (isEmpty(a) && isEmpty(b)) return null
  if (isEmpty(a)) return b
  if (isEmpty(b)) return a
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (!Number.isFinite(ta)) return Number.isFinite(tb) ? b : a
  if (!Number.isFinite(tb)) return a
  return tb > ta ? b : a   // 相等或更旧 ⇒ 保留现有值
}

/**
 * 把候选状态与权威状态合并，保证 `lastUserMessageAt` **只前进不回退**。
 *
 * 只动这一个字段：其它字段（todayCount / recentProactive / paused…）是插件
 * 当前决策逻辑自己的写入，语义上没有单调性。
 *
 * @param {object|null} prev - 权威状态（落盘前重读到的）
 * @param {object} next - 调用方想写的状态
 * @returns {object} 合并后的状态（新对象）
 */
export function mergeMonotonic(prev, next) {
  const merged = { ...next }
  if (prev && typeof prev === 'object') {
    merged.lastUserMessageAt = laterIso(prev.lastUserMessageAt, next?.lastUserMessageAt)
  }
  return merged
}

/**
 * 造一个"单一写者"状态仓库。
 *
 * @param {object} [opts]
 * @param {() => object|null} [opts.getDomain] - 取当前 domain 句柄（domain 是异步打开的 ⇒ 传 getter）
 * @param {object|null} [opts.domain] - 固定 domain（测试用；`getDomain` 优先）
 * @param {string} [opts.statePath] - `proactive.json` 路径（domain 不可用时的唯一写目标）
 * @param {(event: string, data?: object) => void} [opts.onError] - 写失败回调（不吞错，交给调用方留痕）
 * @returns {{
 *   hasDomain: () => boolean,
 *   read: () => object,
 *   readDomain: () => object|null,
 *   readFile: () => object,
 *   write: (state: object) => Promise<{ok: boolean, writer: 'domain'|'file'|'none'}>
 * }}
 */
export function createProactiveStore(opts = {}) {
  const { statePath, onError } = opts
  const domainOf = typeof opts.getDomain === 'function'
    ? opts.getDomain
    : () => opts.domain ?? null

  const report = (event, data) => {
    try { onError?.(event, data) } catch { /* 日志失败不影响主流程 */ }
  }

  /** domain 是否可用（存在句柄即算可用；句柄内部错误由下面各自的 try/catch 兜） */
  const hasDomain = () => Boolean(domainOf())

  /**
   * 读**权威状态**：domain 优先；domain 里还没有记录 ⇒ 回落文件（首次迁移）。
   * @returns {object}
   */
  const read = () => {
    const domain = domainOf()
    if (domain) {
      const record = readDomainState(domain, STATE_KEY)
      if (record) return record
    }
    return loadState(statePath)
  }

  /** 只读 domain 轨（不回退文件）；不打开 domain 时返回 null */
  const readDomain = () => readDomainState(domainOf(), STATE_KEY)

  /** 只读文件镜像（给"外部改文件 → 重载接管"用，只读不写） */
  const readFile = () => loadState(statePath)

  /**
   * 写状态 —— **同一时刻只写一个权威**。
   *
   * - domain 可用 ⇒ 只写 domain（文件不写）；
   * - domain 不可用 ⇒ 只写文件。
   *
   * 写前重读权威状态并做 `lastUserMessageAt` 单调合并，防旧快照回滚。
   *
   * @param {object} next
   * @returns {Promise<{ok: boolean, writer: 'domain'|'file'|'none'}>}
   */
  const write = async (next) => {
    if (!next || typeof next !== 'object') return { ok: false, writer: 'none' }
    const domain = domainOf()
    if (domain) {
      // 重读**权威状态**：domain 有记录用 domain；domain 还没有记录时
      // 权威视角就是文件镜像（首次迁移）—— 同样要做单调合并，避免迁移瞬间回滚。
      const prev = read()
      const merged = mergeMonotonic(prev, next)
      const ok = await writeDomainState(domain, STATE_KEY, merged)
      if (!ok) report('write-domain-failed', { statePath })
      return { ok, writer: 'domain' }
    }
    const prev = loadState(statePath)
    const merged = mergeMonotonic(prev, next)
    const ok = saveState(statePath, merged)
    if (!ok) report('write-file-failed', { statePath })
    return { ok, writer: 'file' }
  }

  return { hasDomain, read, readDomain, readFile, write }
}
