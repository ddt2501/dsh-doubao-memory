/**
 * **实例锁** —— 同一个 stateDir 只允许一个 DSH 进程写/调度（2026-11-28 · P1-3）。
 *
 * ## 为什么需要
 *
 * 插件没有单实例保护：同时开着 Desktop + Web（或两份 Desktop）时，
 * 两个进程都会：
 *   - 挂 phase 服务 ⇒ **同一个 cron 跑两遍**（重复烧 token、重复写 vault）；
 *   - 挂主动搭讪 ⇒ 同一句可能发两次；
 *   - 10 分钟一次的视图刷新互写；
 *   - 抢占同一批 `.tmp` 状态文件（P2 的原子写只保证单文件原子，不保证语义）。
 *
 * ## 怎么做（不碰用户 profile 配置）
 *
 * `<stateDir>/plugin.owner.json`：
 * ```json
 * { "pid": 1234, "nonce": "…", "startedAt": "…", "heartbeat": "…", "host": "win32" }
 * ```
 *  - 启动时尝试**独占创建**（`wx`）；已存在则读出来判断；
 *  - 持有者 pid 活着且 heartbeat 在 5 分钟内 ⇒ **本实例只读**（不再写状态/不再调度）；
 *  - 持有者 pid 已死或 heartbeat 过期 ⇒ 接管；
 *  - 同一进程（HMR 重载）⇒ 直接续用，不打架；
 *  - 每 30 秒心跳刷新 `heartbeat`；dispose 时按 **nonce** 删除。
 *
 * ## 原子性 / 竞态加固（2026-11-28 · P2-1 → P2-2 紧同步竞态修复）
 *
 * 旧实现（P2-1）的"写后回读校验 nonce + unlink/wx 接管"在**紧同步**下仍会双 acquired：
 *   `openSync('wx')` 建出**空文件**到 `writeSync` 写入完整 owner 之间，对手 `readOwner`
 *   读到 null/0 字节/半截 ⇒ `ownerStillActive(null)=false` ⇒ 走僵尸接管 `unlink+wx`
 *   （Windows libuv 共享删除能删掉创建者已打开的文件）。创建者回读若早于对手 unlink+写回，
 *   双方都 acquired。实测：两个真实子进程 + 发令屏障、把空文件窗口拉开后 16/16 轮双 acquired。
 *
 * ⇒ 现在（P2-2）：
 *   1. **空/坏/缺 owner 视为"创建中"，短退避重试**（`readOwnerSettled`，25ms × 8 ≈ 200ms）：
 *      不立即判僵尸。等创建者写完读到**完整**记录再判活/死。空文件窗口不再触发接管。
 *      只有 owner **完整且**（pid 已死 或 心跳过期）才接管；退避预算耗尽仍空 ⇒ 视为
 *      "创建者已死在 openSync/writeSync 之间"的废弃空壳，才接管。
 *   2. **接管走 rename-aside + nonce CAS + 回读**（`takeOverStale`）：先把旧文件**原子改名**
 *      到唯一旁路名（rename 原子 ⇒ 两个接管者只有一个能改名成功，另一个 ENOENT 退让），
 *      改名后**独占持有旧内容**，再校验旁路里的 nonce 仍是要接管的那条 stale 记录：
 *        - 匹配 ⇒ 合法接管，独占 wx 建新记录 + 回读；
 *        - 不匹配（误移走了别人刚建的新锁）⇒ **原样改名放回**并退让（只读）。
 *      这关掉了"两个进程同时接管同一条 stale"以及"接管者误删创建者新锁"的并发窗口。
 *   3. **创建者回读也带退避**（`readBackOwn`）：回读遇到瞬态缺/空（接管者短暂移走又放回）
 *      不立即判负，重试几次；读到完整且 nonce 是自己才算 acquired。杜绝"零 acquired"。
 *   4. **心跳发现 nonce 被换 ⇒ 降级自停**：acquired 置 false、lost 置 true、触发 onLost。
 *      宿主层的写/调度路径据 `acquired && !lost` 做轻量 gate（见 lib/index.js / phases/service.js
 *      / proactive/index.js），lost 后不再起新 phase / 不再写状态 / 不再刷视图。
 *   5. **只读实例可重试接管**：`retry()` + `opts.retryMs` 定时重试，持有者退出即接管（onAcquire）。
 *
 * ### 测试接缝（仅回归测试用，生产恒为 0 / 默认）
 *   - `opts.createWindowMs`：在 `openSync('wx')` 与 `writeSync` 之间停留这么久，**拉开空文件窗口**，
 *     让紧同步竞态可被确定性复现（生产 0 ⇒ 无停留）。
 *   - `opts.takeoverDelayMs`：接管改名前的停留（生产 0），配合上一项把"创建者回读早于接管者
 *     unlink"的双 acquired 时序固定下来。
 *   - `opts.backoffDelayMs / settleRetries / readBackRetries`：退避节奏（默认 25ms × 8）。
 *
 * ⚠️ 锁只保护**写/调度**：第二个实例照样注册设置表单与客户端模块（浏览配置是只读的）。
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { writeFileAtomicSync } from './statefile.js'

/** owner 文件名（相对 stateDir） */
export const OWNER_FILE = 'plugin.owner.json'
/** 心跳间隔 */
export const HEARTBEAT_MS = 30_000
/** 超过这个时间没心跳 ⇒ 视为僵尸持有者（进程可能挂死/pid 被复用兜底） */
export const STALE_MS = 5 * 60_000

/** 退避默认节奏：25ms × 8 ≈ 200ms（> 测试接缝拉开的窗口，远大于真实创建者的写完耗时） */
const BACKOFF_DELAY_MS = 25
const SETTLE_RETRIES = 8
const READBACK_RETRIES = 8

/** 同步小睡（不烧 CPU）：Atomics.wait 在 Node 主线程可用。锁的抢/接管本就是同步路径。 */
const _sleepBuf = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms) {
  if (Number.isFinite(ms) && ms > 0) Atomics.wait(_sleepBuf, 0, 0, ms)
}

/**
 * 读并解析一个 owner 文件（缺/空/坏一律返回 null）。
 * @param {string} file - 绝对路径
 * @returns {object|null}
 */
function parseOwnerFile(file) {
  try {
    if (!existsSync(file)) return null
    let raw = readFileSync(file, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)   // BOM 会让 JSON.parse 抛
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * 读 owner 文件（坏文件返回 null）。
 * @param {string} stateDir
 * @returns {object|null}
 */
export function readOwner(stateDir) {
  return parseOwnerFile(join(stateDir, OWNER_FILE))
}

/** pid 是否还活着（`process.kill(pid, 0)` 在 Windows 也只探测存在性） */
export function isPidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch {
    return false
  }
}

/** 持有者记录是否**仍然有效**（活着 + 心跳未过期） */
function ownerStillActive(owner, now = Date.now()) {
  if (!owner) return false
  if (Number(owner.pid) === process.pid) return true      // 同进程重挂载：续用
  if (!isPidAlive(owner.pid)) return false
  const beat = Date.parse(owner.heartbeat ?? owner.startedAt ?? 0)
  if (!Number.isFinite(beat)) return false
  return now - beat < STALE_MS
}

/** 一句人类可读的冲突说明（日志用） */
function describeOwner(owner) {
  if (!owner) return null
  return { pid: owner.pid ?? null, startedAt: owner.startedAt ?? null, heartbeat: owner.heartbeat ?? null, host: owner.host ?? null }
}

/** 退避参数（带默认） */
function backoffOpts(opts = {}) {
  return {
    delay: Number.isFinite(opts.backoffDelayMs) ? opts.backoffDelayMs : BACKOFF_DELAY_MS,
    settle: Number.isInteger(opts.settleRetries) ? opts.settleRetries : SETTLE_RETRIES,
    readBack: Number.isInteger(opts.readBackRetries) ? opts.readBackRetries : READBACK_RETRIES,
  }
}

/**
 * **退避读**：读到 null（缺/空/坏 = 可能"创建中"）就短退避重试，等创建者写完。
 * 退避预算耗尽仍 null ⇒ 返回 null（调用方据此判"废弃空壳"）。
 * @returns {object|null}
 */
function readOwnerSettled(stateDir, opts = {}) {
  const { delay, settle } = backoffOpts(opts)
  let cur = readOwner(stateDir)
  for (let i = 0; cur === null && i < settle; i++) {
    sleepSync(delay)
    cur = readOwner(stateDir)
  }
  return cur
}

/**
 * **创建者回读校验**：读到完整记录立即判 nonce；遇到瞬态缺/空（接管者短暂移走又放回）
 * 退避重试，绝不因瞬态空文件就误判抢锁失败（杜绝"零 acquired"）。
 * @returns {boolean} 磁盘上的 nonce 是不是自己
 */
function readBackOwn(stateDir, nonce, opts = {}) {
  const { delay, readBack } = backoffOpts(opts)
  for (let i = 0; i <= readBack; i++) {
    const cur = readOwner(stateDir)
    if (cur) return cur.nonce === nonce
    if (i < readBack) sleepSync(delay)
  }
  return false
}

/**
 * 独占创建 owner 文件并写 payload；EEXIST 返回 false（不抛）。
 * `createWindowMs` 是**测试接缝**：在 openSync 与 writeSync 之间停留，拉开空文件窗口。
 */
function createExclusive(file, payload, createWindowMs = 0) {
  try {
    const fd = openSync(file, 'wx')
    if (Number(createWindowMs) > 0) sleepSync(Number(createWindowMs))   // 测试接缝（生产 0）
    try { writeSync(fd, JSON.stringify(payload, null, 2), 'utf8') } finally { closeSync(fd) }
    return true
  } catch (err) {
    if (err?.code === 'EEXIST') return false
    throw err
  }
}

/**
 * **接管 stale/废弃 owner（rename-aside + nonce CAS + 回读）**。
 *
 * rename 是原子的：两个接管者只有一个能把旧文件改名成功，另一个 ENOENT ⇒ 退让。
 * 改名成功后**独占持有旧内容**（旁路名唯一），再校验 nonce 仍是要接管的那条：
 *   - 匹配 ⇒ 合法接管（wx 建新 + 回读）；
 *   - 不匹配 ⇒ 误移走了别人的新锁 ⇒ 原样放回 + 退让。
 *
 * @param {string|null} staleNonce - 决定接管时读到的 stale 记录 nonce（废弃空壳为 null）
 * @returns {{acquired:boolean, reason:string, owner?:object|null}}
 */
function takeOverStale(stateDir, file, payload, staleNonce, opts = {}) {
  if (Number(opts.takeoverDelayMs) > 0) sleepSync(Number(opts.takeoverDelayMs))   // 测试接缝（生产 0）
  const aside = `${file}.stale-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    renameSync(file, aside)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      // 别人先移走/删掉了 ⇒ 重新评估当前持有者
      const cur = readOwnerSettled(stateDir, opts)
      if (cur && ownerStillActive(cur, Date.now())) {
        return { acquired: false, reason: 'another-live-instance', owner: describeOwner(cur) }
      }
      if (createExclusive(file, payload, opts.createWindowMs)) {
        if (readBackOwn(stateDir, payload.nonce, opts)) return { acquired: true, reason: 'took-over-stale' }
        return { acquired: false, reason: 'takeover-race-lost', owner: describeOwner(readOwnerSettled(stateDir, opts)) }
      }
      return { acquired: false, reason: 'another-live-instance', owner: describeOwner(readOwnerSettled(stateDir, opts)) }
    }
    // 改名失败（权限/只读盘等）⇒ 不强行接管，退让只读
    return { acquired: false, reason: 'takeover-move-failed', owner: describeOwner(readOwnerSettled(stateDir, opts)) }
  }

  // 已独占持有旧内容：CAS 校验它仍是要接管的那条 stale 记录
  const moved = parseOwnerFile(aside)
  if ((moved?.nonce ?? null) !== staleNonce) {
    // 误移走了别人刚建的新锁 ⇒ 原样放回，退让只读
    try { renameSync(aside, file) } catch { /* 放不回就留旁路当证据，下次启动按 stale 处理 */ }
    return { acquired: false, reason: 'takeover-cas-lost', owner: describeOwner(readOwnerSettled(stateDir, opts)) }
  }

  // 合法接管：独占建新记录 + 回读
  if (createExclusive(file, payload, opts.createWindowMs)) {
    const ok = readBackOwn(stateDir, payload.nonce, opts)
    try { unlinkSync(aside) } catch { /* ignore */ }
    if (ok) return { acquired: true, reason: 'took-over-stale' }
    return { acquired: false, reason: 'takeover-race-lost', owner: describeOwner(readOwnerSettled(stateDir, opts)) }
  }
  // 别人在我们改名后抢先建出来了 ⇒ 退让
  try { unlinkSync(aside) } catch { /* ignore */ }
  return { acquired: false, reason: 'another-live-instance', owner: describeOwner(readOwnerSettled(stateDir, opts)) }
}

/**
 * 一次抢锁尝试。
 * @returns {{acquired:boolean, reason:string, owner?:object|null}}
 */
function attemptAcquire(stateDir, file, payload, now, opts = {}) {
  // ── ① 独占创建（真正的"抢锁"）+ 回读校验（带退避）──────────────
  if (createExclusive(file, payload, opts.createWindowMs)) {
    if (readBackOwn(stateDir, payload.nonce, opts)) return { acquired: true, reason: 'created' }
    return { acquired: false, reason: 'create-race-lost', owner: describeOwner(readOwnerSettled(stateDir, opts)) }
  }

  // ── ② 已存在：退避读到完整记录再判活/死（空文件窗口不触发接管）─────
  const previous = readOwnerSettled(stateDir, opts)
  if (previous && ownerStillActive(previous, now)) {
    if (Number(previous.pid) === process.pid) {
      // 同进程 = HMR 重载/重复 apply：续用（换 nonce，旧 fiber 的 release/心跳自动退让）
      writeFileAtomicSync(file, JSON.stringify(payload, null, 2))
      if (readBackOwn(stateDir, payload.nonce, opts)) return { acquired: true, reason: 'same-process-renewed' }
      return { acquired: false, reason: 'renew-race-lost', owner: describeOwner(readOwnerSettled(stateDir, opts)) }
    }
    return { acquired: false, reason: 'another-live-instance', owner: describeOwner(previous) }
  }

  // ── ③ 完整但 stale（pid 死/心跳过期）或 废弃空壳 ⇒ rename-aside CAS 接管 ──
  const staleNonce = previous?.nonce ?? null
  return takeOverStale(stateDir, file, payload, staleNonce, opts)
}

/**
 * 尝试获取实例锁。
 *
 * @param {object} paths - resolvePaths 结果（用 paths.state）
 * @param {object} [opts]
 * @param {number} [opts.now] - 测试注入的"现在"
 * @param {number} [opts.heartbeatMs]
 * @param {number} [opts.retryMs] - 只读实例的定时重试间隔（>0 才启用；持有者退出即接管）
 * @param {(lock:object)=>void} [opts.onAcquire] - 重试接管成功时回调（如重新挂载写子系统）
 * @param {(owner:object|null)=>void} [opts.onLost] - 心跳发现 nonce 被换（降级自停）时回调
 * @param {number} [opts.createWindowMs] - 测试接缝：拉开空文件窗口（生产 0）
 * @param {number} [opts.takeoverDelayMs] - 测试接缝：接管改名前停留（生产 0）
 * @param {number} [opts.backoffDelayMs] - 退避间隔（默认 25ms）
 * @param {number} [opts.settleRetries] - 退避读重试次数（默认 8）
 * @param {number} [opts.readBackRetries] - 回读退避重试次数（默认 8）
 * @returns {{
 *   acquired: boolean, reason: string, ownerFile: string|null, owner: object|null,
 *   lost: boolean, release: () => void, heartbeat: () => void, retry: () => object,
 * }}
 */
export function acquireInstanceLock(paths, opts = {}) {
  const stateDir = paths?.state
  if (!stateDir) {
    return {
      acquired: true, reason: 'no-state-dir', ownerFile: null, owner: null, lost: false,
      release() {}, heartbeat() {}, retry() { return { acquired: true, reason: 'no-state-dir' } },
    }
  }

  const file = join(stateDir, OWNER_FILE)
  mkdirSync(stateDir, { recursive: true })

  /** @type {any} */
  const result = {
    acquired: false, reason: '', ownerFile: file, owner: null, lost: false,
    release() {}, heartbeat() {}, retry() { return { acquired: result.acquired, reason: result.reason } },
  }
  let interval = null
  let retryTimer = null
  let currentNonce = null

  const stopHeartbeat = () => { if (interval) clearInterval(interval); interval = null }
  const stopRetry = () => { if (retryTimer) clearInterval(retryTimer); retryTimer = null }

  const startHeartbeat = (payload) => {
    stopHeartbeat()
    const heartbeat = () => {
      try {
        const cur = readOwnerSettled(stateDir, opts)
        // 已被别的实例接管（完整且 nonce 不同）⇒ **降级自停**
        if (cur && cur.nonce !== payload.nonce) {
          stopHeartbeat()
          result.acquired = false
          result.lost = true
          result.reason = 'lost'
          result.owner = describeOwner(cur)
          try { opts.onLost?.(describeOwner(cur)) } catch { /* 回调失败不影响退让 */ }
          return
        }
        // 仍是自己 ⇒ 刷心跳；瞬态缺/空 ⇒ 跳过这一拍（不覆盖可能正在建锁的接管者）
        if (cur && cur.nonce === payload.nonce) {
          writeFileAtomicSync(file, JSON.stringify({ ...payload, heartbeat: new Date().toISOString() }, null, 2))
        }
      } catch { /* 心跳失败不影响运行；锁可能因此过期，下次启动接管 */ }
    }
    result.heartbeat = heartbeat
    interval = setInterval(heartbeat, opts.heartbeatMs ?? HEARTBEAT_MS)
    interval?.unref?.()
  }

  /** 一次完整抢锁（新 nonce）；成功则起心跳、停重试。 */
  const claim = (now) => {
    const nonce = randomBytes(8).toString('hex')
    const payload = {
      pid: process.pid,
      nonce,
      startedAt: new Date(now).toISOString(),
      heartbeat: new Date(now).toISOString(),
      host: process.platform,
    }
    const r = attemptAcquire(stateDir, file, payload, now, opts)
    currentNonce = nonce
    result.acquired = r.acquired
    result.reason = r.reason
    result.owner = r.acquired ? describeOwner(payload) : (r.owner ?? null)
    result.lost = false
    if (r.acquired) {
      stopRetry()
      startHeartbeat(payload)
    }
    return r
  }

  const first = claim(opts.now ?? Date.now())

  result.release = () => {
    stopHeartbeat()
    stopRetry()
    try {
      const cur = readOwner(stateDir)
      if (cur?.nonce === currentNonce) unlinkSync(file)
    } catch { /* 删不掉就留给下次当过期记录（确实进程已退，pid 会判死） */ }
  }

  // 手动重试：已持有（且未丢）直接返回；否则重新抢一次
  result.retry = () => {
    if (result.acquired && !result.lost) return { acquired: true, reason: result.reason }
    return claim(Date.now())
  }

  // 只读实例的定时重试：持有者退出后接管，不再整个生命周期放弃
  if (!first.acquired && Number(opts.retryMs) > 0) {
    retryTimer = setInterval(() => {
      const r = result.retry()
      if (r.acquired) {
        stopRetry()
        try { opts.onAcquire?.(result) } catch { /* 回调失败不影响已拿到的锁 */ }
      }
    }, Number(opts.retryMs))
    retryTimer?.unref?.()
  }

  return result
}