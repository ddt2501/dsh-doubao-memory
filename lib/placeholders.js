/**
 * 占位符替换 —— 机制里唯一的"个性化"入口。
 *
 * | 占位符 | 替换成 |
 * |---|---|
 * | `{PKG}` | 插件包目录（机制） |
 * | `{DATA}` | 人格实例目录（数据） |
 * | `{USER}` | 对方的称呼 |
 * | `{ASSISTANT}` | 我自己的名字 |
 *
 * 协议、模板、生成的 AGENTS.md 都用它 ⇒ **换机器 / 换目录 / 换人，都不用改那些文件**。
 */

import { join } from 'node:path'

/**
 * @param {string} text
 * @param {{pkg?:string, data?:string, user?:string, assistant?:string}} ctx
 * @returns {string}
 */
export function expand(text, ctx = {}) {
  if (!text) return text
  const pkg = ctx.pkg ?? ''
  const data = ctx.data ?? ''
  const user = ctx.user ?? '用户'
  const assistant = ctx.assistant ?? '助手'
  let out = String(text)
  // ── 兼容旧写法：文本里写死的**包根绝对路径**（旧文件把包根当数据目录用）──
  // ⚠️ 必须在 `{PKG}` 展开**之前**做（2026-11-28 F2 修）：
  //    旧顺序是先展开 {PKG} 再 split(pkg)→data，于是**刚展开的机制路径**
  //    也被改写成数据路径，任务里的
  //      `{PKG}\docs\LLM_WIKI_DSH.md` / `{PKG}\RUNTIME\scripts\memory-export.mjs`
  //      / `{PKG}\RUNTIME\manas-system\PROTOCOL.md`
  //    全指向 dataRoot 下不存在的位置（四相全中）。先做 legacy 重写，
  //    `{PKG}` 才能如实展开成包根 —— 协议文件本来就在包里，不在人格目录里。
  if (pkg && data) out = out.split(pkg).join(data)
  return out
    .split('{PKG}').join(pkg)
    .split('{DATA}').join(data)
    .split('{USER}').join(user)
    .split('{ASSISTANT}').join(assistant)
}

/** 把形如 `IDENTITY\SOUL.md` 的相对引用展开成绝对路径（用于生成的 AGENTS.md） */
export function expandMdRefs(text, dataRoot) {
  if (!text) return text
  return String(text).replace(/`([^`\n]*?\.md)`/g, (m, p) => {
    if (/^[A-Za-z]:/.test(p)) return m                    // 已经是绝对路径
    // 2026-11-28 · P2：用 node:path 拼接（旧实现写死 `\`，非 Windows 平台路径是错的）
    const abs = join(dataRoot, p.replace(/\\/g, '/'))
    return `\`${abs}\``                                  // ⚠️ 别把 .md 吃掉
  })
}
