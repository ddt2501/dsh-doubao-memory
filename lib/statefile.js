/**
 * 状态文件原子写 —— **全插件单点**（2026-11-28 · P2 隔离加固）。
 *
 * ## 为什么需要统一
 *
 * 全插件原来有五处手写 `writeFileSync(`${file}.tmp`)` + `renameSync`：
 * phase 审计、phase 调度状态、收尾归一（两处）、JitRL 记忆。
 * 固定 `.tmp` 名有两个问题：
 *   1. **并发/多实例**：两个写者（双开 DSH、HMR 重载与旧 fiber 收尾、
 *      phase 子进程与宿主）会抢同一个 `.tmp` 文件——一个写、一个 rename，
 *      轻则 rename 到半截内容，重则 ENOENT/EPERM 让状态静默丢失。
 *   2. **崩溃残留**：固定名残留的 `.tmp` 会被下次写入覆盖，看起来"没问题"，
 *      但它可能是别的写者正在写的文件。
 *
 * ⇒ 统一用 **唯一临时名** `${file}.tmp-${pid}-${随机}`，写完 rename，
 *   失败清理自己的临时文件。rename 在同一目录内是原子的（POSIX / NTFS 同卷）。
 *
 * 注意：这里只是"单个文件写入原子化"，**不是**跨文件事务；需要多文件一致性的
 * 业务仍要自己设计（当前没有）。
 */

import { writeFileSync, renameSync, unlinkSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'

/** 进程内计数器：同一毫秒内多次写也拿不到同名临时文件 */
let seq = 0

/**
 * 生成一个**唯一**的临时文件名（与目标文件同目录）。
 *
 * 唯一性来源：pid（不同进程）+ 时间戳（同进程不同时刻）+ 自增（同毫秒）
 * + 4 字节随机（兜底极端 collision / 时钟回拨）。
 *
 * @param {string} file - 目标文件绝对/相对路径
 * @returns {string}
 */
export function tmpPathFor(file) {
  seq += 1
  const rand = randomBytes(4).toString('hex')
  return `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${seq}-${rand}`
}

/**
 * 原子写一个文本/二进制文件。
 *
 * 步骤：确保父目录存在 → 写唯一临时名 → rename 到目标。
 * 任一步失败都会**清理临时文件**并原样抛出（调用方决定是否降级）。
 *
 * @param {string} file - 目标路径
 * @param {string|Buffer|Uint8Array} data - 内容
 * @param {BufferEncoding|object} [encoding='utf8'] - 编码，或 `{ encoding }`
 * @returns {string} 写入的目标路径
 */
export function writeFileAtomicSync(file, data, encoding = 'utf8') {
  const enc = typeof encoding === 'object' && encoding !== null
    ? (encoding.encoding ?? 'utf8')
    : encoding
  const tmp = tmpPathFor(file)
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, data, enc)
    renameSync(tmp, file)
    return file
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* 临时文件可能根本没建出来 */ }
    throw err
  }
}
