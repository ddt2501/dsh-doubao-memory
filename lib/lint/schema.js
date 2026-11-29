/**
 * lint · 语义对齐/冲突识别的 LLM 结构化输出 schema（C2 宿主内管线，2026-11-29）。
 *
 * ## 判断归 LLM，落盘归代码（设计 §2/§4）
 *   lint 绝大部分是确定性数学+规则（aging.js / store.decayBatch / 白名单改写 / 索引对齐），
 *   **唯一需要语义判断**的是"哪些页彼此重复/冲突/陈旧"。这一步交给裸 ctx.llm，
 *   但 LLM **不碰文件系统**，只输出受 schema 约束的 JSON；代码校验后**只把结论写进报告
 *   的"待用户复查"段**——lint 永不改正文（协议铁律 1），所以"代码应用"= 落报告，不落正文。
 *
 * ## 防编造铁律（复用 extract.js 同款思路）
 *   - pages 里的路径必须**逐字**来自代码给出的候选集合（validPaths）⇒ 编造路径拒收；
 *   - kind 只能是 duplicate / conflict / stale；
 *   - reason 必须非空字符串；
 *   - 容忍代码围栏/前后 prose（取第一个 { 到最后一个 }），坏 JSON 拒收不抛。
 *
 * ## 分层
 *   纯函数、无 IO。测试直接喂字符串 + validPaths。
 */

/** 冲突三分类（语义判断的合法 kind） */
export const ALIGN_KINDS = new Set(['duplicate', 'conflict', 'stale'])

/**
 * 构造语义对齐 prompt（只列候选页的主题+断言，控总量）。
 * @param {Array<{path:string, topic:string, assertions:string[]}>} candidates
 * @returns {string}
 */
export function buildAlignPrompt(candidates) {
  const lines = (candidates ?? []).map((c) =>
    `- ${c.path} ｜ 主题:${c.topic || '(无)'} ｜ 断言:${(c.assertions ?? []).join('；') || '(无)'}`)
  return [
    '你是 wiki 语义对齐判断器。只输出 JSON，不要解释、不要前缀。',
    '下面是若干知识页的路径/主题/断言。判断它们之间是否存在语义层面的重复/冲突/陈旧。',
    '',
    '规则：',
    '- 只判断给出的页，**不编造页路径**；pages 里每个路径必须逐字来自下面列表',
    '- 没有发现就输出 {"conflicts":[]}',
    '- kind 只能是 duplicate（重复）/ conflict（矛盾）/ stale（陈旧待更新）',
    '- reason 简短中文说明；suggestion 给人工复查的建议（**不要改正文**，lint 不动正文）',
    '- 每条 conflicts 至少引用 1 个页路径',
    '',
    '输出格式：',
    '{"conflicts":[{"pages":["02-USER/示例.md"],"kind":"conflict","reason":"…","suggestion":"…"}]}',
    '',
    '候选页：',
    ...lines,
  ].join('\n')
}

/**
 * 解析 + schema 校验 LLM 输出。
 * @param {string} text - LLM 原始输出
 * @param {Set<string>|string[]} validPaths - 代码给出的合法页路径集合（防编造）
 * @returns {{conflicts:Array<{pages:string[],kind:string,reason:string,suggestion:string}>,
 *            rejected:Array<{index:number, reason:string}>}}
 */
export function parseAlignJson(text, validPaths) {
  const out = { conflicts: [], rejected: [] }
  const valid = validPaths instanceof Set ? validPaths : new Set(validPaths ?? [])
  const raw = String(text ?? '').trim()
  if (!raw) return out

  let body = raw
  const fence = raw.match(/```(?:json)?\s*\n?([\s\S]*?)```/i)
  if (fence) body = fence[1].trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) {
    out.rejected.push({ index: -1, reason: 'no-json' })
    return out
  }
  let obj
  try {
    obj = JSON.parse(body.slice(start, end + 1))
  } catch (err) {
    out.rejected.push({ index: -1, reason: `bad-json: ${String(err?.message ?? err)}` })
    return out
  }
  const items = Array.isArray(obj?.conflicts) ? obj.conflicts : []
  items.forEach((c, i) => {
    const reject = (reason) => out.rejected.push({ index: i, reason })
    if (!c || typeof c !== 'object') return reject('not-object')
    if (!Array.isArray(c.pages) || c.pages.length === 0) return reject('pages 缺失/空')
    const pages = []
    for (const p of c.pages) {
      if (typeof p !== 'string' || !p.trim()) return reject('pages 含非字符串')
      if (!valid.has(p.trim())) return reject(`编造页路径（不在候选集）: ${p}`)
      pages.push(p.trim())
    }
    const kind = String(c.kind ?? '').trim()
    if (!ALIGN_KINDS.has(kind)) return reject(`kind 非法: ${kind}`)
    const reason = String(c.reason ?? '').trim()
    if (!reason) return reject('reason 缺失')
    out.conflicts.push({
      pages,
      kind,
      reason,
      suggestion: String(c.suggestion ?? '').trim(),
    })
  })
  return out
}