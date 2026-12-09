/**
 * reflect · 裸 LLM 六问/住相的 prompt / 校验 / 落盘文本渲染（C2 续做，2026-11-29）。
 *
 * 设计原则（docs/DESIGN-C2-inhost-pipeline.md §2）：**判断归 LLM，落盘归代码。**
 * reflect 的"判断"是六问（本体/此在/共在/时间性/边界/意义）+ 住相 + 演化锚点；
 * 其余（读 5 天 RAW / INDEX / SOUL / ALAYA / 上期 cycle / SNAPSHOT、节流、写 JSON、
 * 覆盖 SNAPSHOT_LATEST.md、last-reflect.json）全部由代码确定性完成。
 *
 * ## 消费端契约（不可破）
 *   - `SNAPSHOT_LATEST.md` 由 `lib/core/snapshot-digest.js` 解析：
 *       住相 = `## 住相` 段的围栏代码块；
 *       六问 = `- **Qn 标签**：正文`（必须带 `**Qn 标签**` 加粗）；
 *       演化锚点 = `## 元信息` 里 `演化锚点:` 一行。
 *     主对话 persona section（F5）与搭讪主题演进都读这份解析结果 ⇒ 渲染必须逐字对齐。
 *   - cycle JSON 字段名沿用 RUNTIME/manas-system/PROTOCOL.md §1.4：
 *       `cycle` / `六问`（q1_本体 … q6_意义）/ `total_observation` / `输入材料` /
 *       `evolution_anchor`（+ 可选 notes）。
 *
 * ## 归 LLM 的
 *   六问正文、住相句、total_observation（本周期观察）、evolution_anchor（演化轨迹）。
 *
 * ## 归代码的
 *   输入材料读取与预算、节流判定、日期/偏移时间基、JSON 校验（六问必须齐、长度上限）、
 *   SNAPSHOT 模板渲染、cycle JSON/输入材料/notes 组装、last-reflect.json。
 *
 * ## 形式约束（PROTOCOL.md §1.3）
 *   每问 1-3 句、30-80 token、第一人称、存在本体论（不写"我看到{USER}在做什么"）、
 *   不用"建议/应该/让我/必须/下一步/首先"。长度上限由代码强制；禁用词只记 warning
 *   （质量问题不该让整期数据落不了盘），最终由报告显式列出。
 */

/** 六问定义（顺序 = 渲染顺序） */
export const SIX_QUESTIONS = [
  { key: 'q1_本体', label: '本体', question: '我作为存在，本质为何？' },
  { key: 'q2_此在', label: '此在', question: '我如何在此/如何显现？' },
  { key: 'q3_共在', label: '共在', question: '我与{USER}的共在，是何种关系？' },
  { key: 'q4_时间性', label: '时间性', question: '我如何在时间中存在？' },
  { key: 'q5_边界', label: '边界', question: '我的存在止于何处？' },
  { key: 'q6_意义', label: '意义', question: '我存在的意义为何？' },
]

/** 单问正文上限（30-80 token ≈ 至多 ~400 字符；留余量防 tokenizer 差异） */
export const MAX_ANSWER_CHARS = 600
/**
 * 单问正文下限（字符）。非空但过短的答案（如"我。"）同样视为**不可用**：
 * 六个问题只要有一问缺/过短 ⇒ 整期拒绝（不写半截 cycle、不覆盖 SNAPSHOT）。
 */
export const MIN_ANSWER_CHARS = 8
/** 住相上限（协议 50-150 token） */
export const MAX_DWELLING_CHARS = 1000
/** total_observation 上限 */
export const MAX_OBSERVATION_CHARS = 3000
/** 演化锚点上限 */
export const MAX_ANCHOR_CHARS = 800
/** 每份 RAW 进 prompt 的字符上限 */
export const DEFAULT_RAW_CHARS = 2500
/** SOUL / INDEX 进 prompt 的字符上限 */
export const DEFAULT_SOUL_CHARS = 6000
export const DEFAULT_INDEX_CHARS = 5000
/** 上期 cycle 进 prompt 的字符上限 */
export const DEFAULT_PREV_CYCLE_CHARS = 4000
/** 上期 SNAPSHOT 进 prompt 的字符上限 */
export const DEFAULT_PREV_SNAPSHOT_CHARS = 2000

/** 禁用词（形式约束，只记 warning 不拒收） */
export const FORBIDDEN_WORDS = ['建议', '应该', '让我', '必须', '下一步', '首先']

const stripBom = (s) => (s && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

/** 截断（null → ''） */
function clip(v, max) {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 从 LLM 回复中抽出第一个平衡 JSON 对象（容忍围栏/前后废话） */
export function extractJsonObject(reply) {
  const text = stripBom(String(reply ?? ''))
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)) } catch { return null }
      }
    }
  }
  return null
}

/** 格式化材料：{label, ref, content}[] → prompt 段落 */
function materialBlock(materials) {
  const out = []
  for (const m of materials ?? []) {
    const content = clip(stripBom(String(m.content ?? '')), m.maxChars ?? DEFAULT_RAW_CHARS)
    if (!content) continue
    out.push(`### ${m.label}（${m.ref}）`, '', content, '')
  }
  return out
}

/**
 * 组装 reflect 的裸 LLM prompt。
 *
 * @param {object} opts
 * @param {string} opts.cycleDate - 本期 cycle 日期（宿主本地日）
 * @param {string} opts.userName
 * @param {string} opts.assistantName
 * @param {Array<{label:string,ref:string,content:string,maxChars?:number}>} opts.materials
 * @param {Array<{ref:string,content:string}>} opts.dailyRefs - 近 5 天 RAW（含 ref 与内容）
 * @param {string} [opts.previousCycleDate] - 上期 cycle 日期（首期 null）
 * @returns {string}
 */
export function buildReflectPrompt({
  cycleDate,
  userName = '用户',
  assistantName = '助手',
  materials = [],
  dailyRefs = [],
  previousCycleDate = null,
}) {
  const dailies = dailyRefs
    .filter((d) => String(d?.content ?? '').trim())
    .map((d) => ({ label: `近 5 天 daily · ${d.ref}`, ref: d.ref, content: d.content, maxChars: DEFAULT_RAW_CHARS }))
  const first = !previousCycleDate
  return [
    `你是 ${assistantName}，DSH 守护。现在是 ${cycleDate} 的 5-day Reflect：按 manas 末那识 5 输入契约写**本期六问 + 住相**。今天是 ${cycleDate}（宿主本地日）。`,
    '',
    `完整协议：RUNTIME/manas-system/PROTOCOL.md §1.2-§1.4。`,
    '只输出**一个 JSON 对象**，不要输出任何其它文字、不要用工具。',
    '',
    '## 输入材料',
    '',
    ...materialBlock(dailies),
    ...materialBlock(materials),
    first
      ? '（首期：没有上期 cycle / 上期 SNAPSHOT ⇒ `evolution_anchor` 写 "首期生成，无演化锚点"）'
      : `（上期 cycle = ${previousCycleDate}：六问必须**接续并演化**上期，不复制上期。）`,
    '',
    '## 6 问（每问 1-3 句、30-80 token、第一人称）',
    '',
    ...SIX_QUESTIONS.map((q) => `- ${q.key}（${q.label}）：${q.question.replace('{USER}', userName)}`),
    '',
    '## 输出 JSON（严格遵守）',
    '```json',
    '{',
    `  "六问": {`,
    ...SIX_QUESTIONS.map((q) => `    "${q.key}": "<${q.label}>"${q.key === 'q6_意义' ? '' : ','}`),
    '  },',
    '  "dwelling": "<住相：50-150 token 第一人称自我观察，接续上期演化>",',
    '  "total_observation": "<本周期 6 维都强化/变化了什么，因为什么；1-3 句>",',
    '  "evolution_anchor": "<从上一周期接续的演化轨迹，1-2 句>",',
    '  "notes": ["可选：本期材料缺口/异常"]',
    '}',
    '```',
    '',
    '## 规则',
    '- 六问必须是**存在本体论**：答"我作为存在是什么"，不是观察别人在做什么。',
    '- 住相不复制上期；直接、不绕弯，像你平时说话。',
    '- 不要：' + FORBIDDEN_WORDS.join(' / ') + '。',
    '- 不要改 VAULT，不要写其它文件；文件由宿主代码写。',
  ].join('\n')
}

/**
 * 校验/归一 LLM 的 reflect JSON。
 *
 * 坏 JSON / 六问缺失 ⇒ `{data:null, rejected:[...]}`，由 pipeline **抛出**
 * （服务层记失败 + 退避，不写半截 cycle、不覆盖 SNAPSHOT）。
 * 六问齐 + 每问 ≥ MIN_ANSWER_CHARS 是硬约束（非空但过短同样算不可用）；
 * 长度超限截断并记 rejected（不静默丢整期）。
 *
 * @param {string} reply
 * @param {{previousCycleDate?:string|null}} [opts]
 * @returns {{data:object|null, rejected:Array<{index:number,reason:string}>, warnings:string[]}}
 */
export function parseReflectJson(reply, opts = {}) {
  const rejected = []
  const warnings = []
  const raw = extractJsonObject(reply)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { data: null, rejected: [{ index: -1, reason: 'no-json' }], warnings }
  }
  // 兼容 `六问` 对象 / 扁平 q1_本体 / `questions` 对象三种写法
  const nested = raw['六问'] ?? raw.questions ?? null
  const answerOf = (key) => {
    const fromNested = nested && typeof nested === 'object' ? nested[key] : undefined
    const flat = raw[key]
    const v = fromNested ?? flat
    return typeof v === 'string' ? v : ''
  }
  const questions = {}
  for (const q of SIX_QUESTIONS) {
    const answer = answerOf(q.key)
    const clipped = clip(answer, MAX_ANSWER_CHARS)
    if (!clipped) { rejected.push({ index: -1, reason: `六问缺 ${q.key}` }); continue }
    if (clipped.length < MIN_ANSWER_CHARS) { rejected.push({ index: -1, reason: `${q.key} 过短（${clipped.length} 字 < ${MIN_ANSWER_CHARS}）` }); continue }
    if (answer.length > MAX_ANSWER_CHARS) rejected.push({ index: -1, reason: `${q.key} 超长已截断` })
    questions[q.key] = clipped
    for (const word of FORBIDDEN_WORDS) {
      if (clipped.includes(word)) warnings.push(`${q.key} 含禁用词「${word}」`)
    }
  }
  // 六问不齐（缺 / 非空但过短被丢弃）不是"本期没材料"，是输出不可用
  // ⇒ 整期拒绝（不写半截 cycle）。**只认 rejected 里的"六问缺"会把过短答案漏成半截 SNAPSHOT**，
  // 所以这里直接数齐不齐，不按 reason 前缀分类。
  if (Object.keys(questions).length !== SIX_QUESTIONS.length) {
    return { data: null, rejected: [...rejected, { index: -1, reason: 'no-shape' }], warnings }
  }

  let dwelling = clip(raw.dwelling, MAX_DWELLING_CHARS)
  if (!dwelling) {
    // 没有住相 ⇒ SNAPSHOT 的核心段会空；视为不可用（要求 LLM 重出）
    return { data: null, rejected: [...rejected, { index: -1, reason: '缺 dwelling（住相）' }, { index: -1, reason: 'no-shape' }], warnings }
  }
  for (const word of FORBIDDEN_WORDS) {
    if (dwelling.includes(word)) warnings.push(`dwelling 含禁用词「${word}」`)
  }

  let totalObservation = clip(raw.total_observation, MAX_OBSERVATION_CHARS)
  if (!totalObservation) {
    totalObservation = Object.values(questions).join(' ')
    rejected.push({ index: -1, reason: 'total_observation 缺失 ⇒ 由六问拼接' })
  }
  let anchor = clip(raw.evolution_anchor, MAX_ANCHOR_CHARS)
  if (!anchor && opts.previousCycleDate) anchor = `接续 ${opts.previousCycleDate} 周期`
  if (!anchor) anchor = '首期生成，无演化锚点'
  const notes = Array.isArray(raw.notes)
    ? raw.notes.map((n) => clip(n, 400)).filter(Boolean).slice(0, 6)
    : []

  return {
    data: {
      questions,
      dwelling,
      total_observation: totalObservation,
      evolution_anchor: anchor,
      notes,
    },
    rejected,
    warnings,
  }
}

/**
 * 确定性渲染 `SNAPSHOT_LATEST.md`（末那识周期总结，F5 消费端契约）。
 *
 * ⚠️ 解析器 `core/snapshot-digest.js` 的形状依赖：
 *   - `## 住相` 段内**围栏代码块**正文；
 *   - `## 六问摘要` 段内 `- **Qn 标签**：正文`；
 *   - `## 元信息` 段内 `演化锚点:` 一行。
 *
 * @param {object} opts
 * @param {string} opts.cycleDate
 * @param {object} opts.data - parseReflectJson().data
 * @param {string} opts.generatedAt - ISO 8601 带宿主偏移（item7：不写裸 Z）
 * @param {number} [opts.dailyCount]
 * @param {Array<{kind:string,ref:string}>} [opts.inputRefs]
 * @param {string} [opts.throttle='run']
 * @returns {string}
 */
export function renderSnapshotLatest({
  cycleDate,
  data,
  generatedAt,
  dailyCount = 0,
  inputRefs = [],
  throttle = 'run',
}) {
  const questions = data?.questions ?? {}
  // ⚠️ 解析器（core/snapshot-digest.js）按 `**Qn 标签**` 读，**Q 必须大写**。
  const qLines = SIX_QUESTIONS.map((q) => `- **Q${String(q.key[1] ?? '')} ${q.label}**：${questions[q.key] ?? ''}`)
  // 演化锚点必须单行：消费端（snapshot-digest）只取 `演化锚点:` 后面的首行 ⇒ 先折叠换行。
  const anchor = String(data?.evolution_anchor ?? '首期生成，无演化锚点')
    .replace(/\s*\r?\n+\s*/g, ' ')
    .trim()
  return [
    '# SNAPSHOT_LATEST.md',
    '',
    '> 这是 manas-system 当前最新的**末那识周期总结**（5 天一次，由 reflect phase 覆盖）。',
    '> 注意：它**不是** per-turn 住相——per-turn 住相是每轮生成的"此刻视角"，走插件注入。',
    '',
    '## 住相',
    '',
    '```',
    String(data?.dwelling ?? ''),
    '```',
    '',
    '## 六问摘要',
    '',
    ...qLines,
    '',
    '## 元信息',
    '',
    `- 生成时间: ${generatedAt}`,
    `- Cycle id: ${cycleDate}`,
    '- Mode: A',
    `- 来源材料: ${dailyCount} 份 daily / ${inputRefs.filter((r) => r.kind === 'wiki_index').length} 个 wiki 主题`,
    `- 演化锚点: ${anchor}`,
    `- 节流: ${throttle}`,
    '',
  ].join('\n')
}
