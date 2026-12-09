/**
 * 把「当前选中的那个人格」真的加载进模型视野。
 *
 * ## 为什么需要这个
 *
 * 切换人格如果只改 `dataRoot`，只有记忆系统换个目录；模型看到的身份仍然是
 * 工作区根那份 `AGENTS.md`（可能是手写的、指向旧人格）。结果是
 * "选了别的人格，回话的还是上一个"。
 *
 * 所以插件自己往 system prompt 里注入一段**当前人格的身份摘要**：
 *   - 名字、称呼（来自 config）
 *   - SOUL.md 的正文节选（有界，避免每轮几千 token）
 *   - IDENTITY.md 的身份表（如果有）
 *   - SNAPSHOT_LATEST.md（末那识周期总结）的住相块 + 六问摘要节选
 *     （F5 方案 A，≤500 字符，可配 persona.includeSnapshot；缺失/空模板退空）
 *
 * 有界策略：总长封顶约 2400 字符（三路节选合计）。SOUL 通常 5 KB，只取正文前段；
 * 末那识节选计入总预算 ⇒ SOUL 上限相应让位，总预算不变。
 * 完整内容由本段自带路由引导模型按需读 persona/IDENTITY/（不依赖工作区根 AGENTS.md）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRootAgent } from './agent-utils.js'
import { isPhaseAgent } from './phase-detect.js'
import { readSnapshotDigest } from './core/snapshot-digest.js'

/** 节选上限（字符） */
export const SOUL_EXCERPT_LIMIT = 1600
export const TOTAL_LIMIT = 2400
/** 末那识周期总结节选上限（字符，计入 TOTAL_LIMIT） */
export const SNAPSHOT_EXCERPT_LIMIT = 500

/** 去掉生成标记与 html 注释，压缩连续空行 */
function normalize(text) {
  return String(text ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 取 markdown 里第一个非标题、非引用的正文段落 */
function firstBodyText(md) {
  const lines = normalize(md).split('\n')
  const out = []
  for (const line of lines) {
    const t = line.trim()
    if (!t) { if (out.length) break; else continue }
    if (t.startsWith('#')) continue
    if (t.startsWith('>')) continue
    if (t.startsWith('---')) continue
    out.push(t)
    if (out.join('').length > 400) break
  }
  return out.join(' ').trim()
}

/** 读一个文件的正文节选（失败返回空串） */
function excerpt(file, limit) {
  try {
    if (!existsSync(file)) return ''
    const body = normalize(readFileSync(file, 'utf8'))
    if (body.length <= limit) return body
    // 尽量在句子/段落边界截断
    const cut = body.slice(0, limit)
    const lastBreak = Math.max(cut.lastIndexOf('\n\n'), cut.lastIndexOf('。'), cut.lastIndexOf('\n'))
    return (lastBreak > limit * 0.6 ? cut.slice(0, lastBreak + 1) : cut).trim() + '…'
  } catch {
    return ''
  }
}

/**
 * 末那识周期总结 → 有界节选文本（住相块 + 六问摘要，≤ SNAPSHOT_EXCERPT_LIMIT 字符）。
 * 不含演化锚点（那是搭讪主题演进用的方向信号，不是身份材料）。
 * @param {{dwelling: string, questions: object[]}|null} digest - core/snapshot-digest 的结果
 * @returns {string} 空 digest ⇒ ''（不占位）
 */
function snapshotExcerpt(digest) {
  if (!digest) return ''
  const parts = []
  if (digest.dwelling) parts.push(digest.dwelling)
  for (const q of digest.questions ?? []) {
    parts.push(`- ${q.key} ${q.label}：${q.text}`)
  }
  const text = parts.join('\n').trim()
  if (!text) return ''
  if (text.length <= SNAPSHOT_EXCERPT_LIMIT) return text
  // 超限：在行/句边界截断（留 1 字符给省略号，保证结果严格 ≤ 上限）
  const cut = text.slice(0, SNAPSHOT_EXCERPT_LIMIT - 1)
  const lastBreak = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('。'))
  return (lastBreak > SNAPSHOT_EXCERPT_LIMIT * 0.6 ? cut.slice(0, lastBreak + 1) : cut).trim() + '…'
}

/**
 * 读取当前人格的身份材料。
 * @param {object} paths - lib/paths.js 的解析结果（用 dataRoot / identity / snapshotLatest）
 * @param {object} [persona] - 配置里的自我定位（文件读不到时兜底）
 * @param {object} [opts]
 * @param {boolean} [opts.includeSnapshot=true] - 是否注入末那识周期总结节选（F5 可配开关）
 * @returns {{ assistantName:string, userName:string, soul:string, identity:string, snapshot:string, loaded:boolean }}
 */
export function loadPersonaIdentity(paths, persona = {}, opts = {}) {
  const dir = paths.dataRoot
  const soulFile = join(paths.identity ?? join(dir, 'IDENTITY'), 'SOUL.md')
  const identityFile = join(paths.identity ?? join(dir, 'IDENTITY'), 'IDENTITY.md')
  const snapshotFile = paths.snapshotLatest ?? join(dir, 'SNAPSHOT_LATEST.md')

  // 第三路：末那识周期总结节选（缺失/首期空模板 ⇒ digest=null ⇒ 退空，不报错不占位）
  const snapshot = opts.includeSnapshot === false
    ? ''
    : snapshotExcerpt(readSnapshotDigest(snapshotFile))

  // 总预算不变：SOUL 节选上限给末那识节选让位
  const soulCap = Math.max(0, SOUL_EXCERPT_LIMIT - snapshot.length)
  let soul = excerpt(soulFile, soulCap)
  let identity = excerpt(identityFile, Math.max(300, TOTAL_LIMIT - soul.length - snapshot.length))

  // 总长封顶（三路合计）
  if (soul.length + identity.length + snapshot.length > TOTAL_LIMIT) {
    identity = identity.slice(0, Math.max(0, TOTAL_LIMIT - soul.length - snapshot.length))
  }

  // 文件读不到时退回配置里的自我定位，至少不注入空段
  if (!soul) soul = String(persona.selfDescription ?? '').trim()

  return {
    assistantName: persona.assistantName ?? '助手',
    userName: persona.userName ?? '用户',
    soul,
    identity,
    snapshot,
    loaded: Boolean(soul || identity || snapshot),
  }
}

/** 组装要注入的段落文本 */
export function renderPersonaSection(ident, personaDir) {
  if (!ident.loaded) return ''
  const lines = [
    `【当前人格 · ${ident.assistantName}】`,
    `对你的称呼：${ident.userName}。你自己的名字：${ident.assistantName}。`,
    `（这个人格的身份文件在 ${personaDir}。下面是它的核心节选；`,
    `完整内容按需读 ${personaDir}/IDENTITY/ 的 SOUL.md / IDENTITY.md / USER.md，完整工作入口见 ${personaDir}/IDENTITY/PERSONA.md，不预读全部。）`,
    '',
  ]
  if (ident.soul) {
    lines.push('## 灵魂骨架（SOUL.md 节选）', ident.soul, '')
  }
  if (ident.identity) {
    lines.push('## 身份档案（IDENTITY.md 节选）', ident.identity, '')
  }
  if (ident.snapshot) {
    lines.push('## 末那识（周期总结节选）', ident.snapshot, '')
  }
  return lines.join('\n').trim()
}

/**
 * 挂 system prompt 段落。
 *
 * `systemPrompt/section` 是 shim：注册的函数会在每次组装时被调用，
 * 所以换人格后**下一次请求**就是新的人格，不需要重启。
 *
 * @param {object} [opts]
 * @param {() => boolean} [opts.getIncludeSnapshot] - 现读「是否注入末那识节选」
 *   （volatile 配置 persona.includeSnapshot 的 getter；每次组装现读 ⇒ 设置页
 *   开关下一次请求即生效）。缺省 = 注入。末那识节选与 SOUL/IDENTITY 同段，
 *   共用下面的 root/非 phase 闸门——子代理/phase 不付这份 token。
 * @returns {() => void} 卸载函数（由 ctx.effect 托管）
 */
export function mountPersonaPrompt(scope, paths, persona, logPath, log, opts = {}) {
  const text = () => {
    try {
      let includeSnapshot = true
      try {
        if (typeof opts.getIncludeSnapshot === 'function') {
          includeSnapshot = opts.getIncludeSnapshot() !== false
        }
      } catch { /* getter 失败 ⇒ 按默认开处理，不拖累整段 */ }
      const ident = loadPersonaIdentity(paths, persona, { includeSnapshot })
      return renderPersonaSection(ident, paths.dataRoot)
    } catch (err) {
      if (log && logPath) {
        log(logPath, 'error', { where: 'persona-prompt', message: String(err?.message ?? err) })
      }
      return ''
    }
  }

  // ⚠️ 接口形状照抄本仓库 snapshot 子系统的用法：
  //    { name, order, interpolate, text: (context) => string }
  //    （用 id/content 不会被采纳，段落会静默不出现）
  const dispose = scope.systemPrompt.section({
    name: 'doubao-persona',
    order: 5,                       // 排在住相之前：先知道"我是谁"，再知道"此刻在看什么"
    interpolate: false,             // 人格文件里有 {} 和标点，别让渲染器插值
    // 子代理 / phase 会话不需要"我是谁"的人格投影 ⇒ 判空，省掉 ~1000 tok 前缀。
    // 无 agent 上下文时保留注入（不误伤主请求）。与住相段的 isRoot 闸门一致。
    text: (context) => {
      const agent = context?.agent
      if (agent && (!isRootAgent(agent, scope) || isPhaseAgent(agent, scope))) return ''
      return text()
    },
  })

  if (log && logPath) {
    log(logPath, 'persona-prompt-mounted', {
      dir: paths.dataRoot,
      assistant: persona.assistantName,
      chars: text().length,
    })
  }

  return dispose
}
