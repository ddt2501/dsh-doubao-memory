/**
 * ingest · 裸 LLM 结构化摘要的 prompt / 校验 / RAW 渲染（C2 续做，2026-11-29）。
 *
 * 设计原则（docs/DESIGN-C2-inhost-pipeline.md §2）：
 *   **判断归 LLM，落盘归代码。** LLM 只输出一个 JSON 对象；本文件负责
 *   prompt 组装、JSON 形状校验、防编造（时间/数组/情绪判定口径）、以及
 *   `RAW/conversations/YYYY-MM-DD.md` 的**确定性渲染**（协议格式逐字由代码写）。
 *
 * ## 归 LLM 的
 *   - 主题归纳、关键时刻摘要、新偏好/习惯/梗、纠正、我做的事、风险/待办；
 *   - `moodLow`（{USER}情绪低落的**语义**判定，不是关键词匹配）；
 *   - 一句话 `summary`（last-ingest.result）。
 *
 * ## 归代码的
 *   - 读哪些会话/消息（sessions.js）、窗口/时间口径、prompt 预算；
 *   - JSON 形状与上限校验、moments 的 HH:MM 合法性、空值归一；
 *   - RAW markdown 渲染、last-ingest.json、proactive 状态更新（pipeline.js）。
 *
 * 与 headless 协议（RUNTIME/prompts/ingest.md）的关系：
 *   - 写同一个文件、同一 Markdown 格式、同一条"空就写 `-（无新会话）`"；
 *   - proactive 更新规则（只前进不回退 / paused 不碰 / energy 不动）照协议执行，
 *     但由**代码**做，不再靠 LLM 自觉。
 */

/** 一句话摘要上限（last-ingest.result 一句话） */
export const MAX_SUMMARY_CHARS = 300
/** 主题条数上限 */
export const MAX_TOPICS = 6
/** 关键时刻条数上限 */
export const MAX_MOMENTS = 20
/** 其他列表条数上限 */
export const MAX_LIST_ITEMS = 12
/** 单条文本上限 */
export const MAX_ITEM_CHARS = 400
/** 前一日的 RAW 摘要进 prompt 的字符上限（供连贯，不让 LLM 觉得"没说过"） */
export const PREV_RAW_CHARS = 1200

const stripBom = (s) => (s && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

/**
 * 把字符串编码成 JSON 字符串字面量**内部**的转义文本（不含外层双引号）。
 *
 * prompt 里的 ```json 示例会被模型照抄；若把称呼直接插进 `"…"` 里，名字含
 * `"` / `\` / 控制字符时示例就不是合法 JSON（模型照抄 ⇒ parse 失败 ⇒ 该日 RAW 落空）。
 * `JSON.stringify` 负责 `"` `\` 换行/制表/控制字符与孤立代理项的转义；默认名渲染不变。
 */
function jsonStringBody(value) {
  return JSON.stringify(String(value ?? '')).slice(1, -1)
}

/** 当前时刻的 HH:MM（宿主本地时区） */
function hhmm(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 组装 ingest 的裸 LLM prompt。
 *
 * @param {object} opts
 * @param {string} opts.targetDate - 要写的 RAW 日报名（昨日，宿主本地日）
 * @param {string} opts.today - 今天（宿主本地日）
 * @param {string} opts.userName
 * @param {string} opts.assistantName
 * @param {Array} opts.sessions - sessions.js 的 sessions（已按时间窗口过滤）
 * @param {{date:string, content:string}|null} [opts.prevRaw] - 前一日 RAW 摘要（可选）
 * @returns {string}
 */
export function buildIngestPrompt({
  targetDate,
  today,
  userName = '用户',
  assistantName = '助手',
  sessions = [],
  prevRaw = null,
}) {
  const transcript = []
  const humanTimes = []
  for (const s of sessions) {
    const msgs = Array.isArray(s?.messages) ? s.messages : []
    if (!msgs.length) continue
    const first = msgs[0]?.timeMs
    const last = msgs[msgs.length - 1]?.timeMs
    transcript.push(`### 会话 ${String(s.id ?? '').slice(0, 8)}（${s.cwd ?? '未知目录'}${first ? `，${hhmm(first)}–${hhmm(last)}` : ''}）`)
    for (const m of msgs) {
      const t = hhmm(m.timeMs)
      if (m.role === 'user') {
        humanTimes.push(t)
        transcript.push(`[${t}] ${userName}：${m.text}`)
      } else {
        transcript.push(`[${t}] ${assistantName}：${m.text}`)
      }
    }
    transcript.push('')
  }

  const prev = prevRaw?.content
    ? `\n## 前一日 RAW（${prevRaw.date}，仅供连贯，不要重复写）\n\n${stripBom(prevRaw.content).slice(0, PREV_RAW_CHARS)}\n`
    : ''
  const timesLine = humanTimes.length
    ? `\n${userName}昨日真人发言时刻（关键时刻只能用这些 HH:MM 或它们的区间）：${humanTimes.join('、')}\n`
    : ''
  // 只有进 ```json 示例的称呼需要转义（上面的正文/transcript 是 markdown，保持原样）
  const userJson = jsonStringBody(userName)

  return [
    `你是 ${assistantName}，正在为 ${userName} 写昨日（${targetDate}）的 RAW 对话摘要。今天是 ${today}（宿主本地日）。`,
    '',
    '只输出**一个 JSON 对象**，不要输出任何其它文字、不要用工具、不要编造没出现过的内容。',
    '',
    '## 昨日全部对话（按会话分组，[HH:MM] 为宿主本地时刻）',
    '',
    transcript.length ? transcript.join('\n') : '（昨日没有任何真人对话）',
    timesLine,
    prev,
    '## 输出 JSON（严格遵守）',
    '```json',
    '{',
    '  "summary": "一句话摘要，<=120 字（last-ingest.result 用）",',
    '  "topics": ["1-2 句主题总结（1~5 条）"],',
    '  "moments": [{"time": "HH:MM", "text": "一句关键时刻"}],',
    `  "preferences": ["${userJson}提到的新偏好/习惯/梗"],`,
    `  "corrections": ["${userJson}纠正我的地方"],`,
    '  "actions": ["我做了哪些事（3~5 条）"],',
    '  "risks": ["风险/待办（0~3 条）"],',
    '  "moodLow": false',
    '}',
    '```',
    '',
    '## 规则',
    `- **只摘要，不分析**：这是 Raw 阶段，不提炼成 wiki 断言。`,
    `- **不写**"早上好/再见"等问候；**不写**技术指令的具体内容；**不写**"今天没聊什么"。`,
    '- 没有对话时：数组全部为空，`summary` 写 "无新会话"。',
    `- \`moodLow\` 是 JSON 布尔或 null（true / false / null 字面量，**不是字符串**），
  只看 ${userName} **自己说的原话**（我累了/好烦/撑不住/不想干了/太难了 等），
  拿不准 ⇒ 写 null；不要做关键词匹配（插件功能介绍里出现"疲惫/压力"不算）。`,
    '- 类型必须正确：数组是字符串数组，`moments[].time` 是 24 小时制 HH:MM。',
  ].join('\n')
}

/** 截断字符串（null → ''） */
function textOf(v, max = MAX_ITEM_CHARS) {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 字符串数组归一：去空、去重、截断 */
function strArrayOf(v, maxItems = MAX_LIST_ITEMS, maxLen = MAX_ITEM_CHARS) {
  if (!Array.isArray(v)) return []
  const out = []
  const seen = new Set()
  for (const item of v) {
    const s = textOf(item, maxLen)
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= maxItems) break
  }
  return out
}

/** 从 LLM 回复中抽出第一个平衡的 JSON 对象（容忍 ```json 围栏/前后废话） */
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

/**
 * 校验/归一 LLM 的 ingest JSON。
 *
 * 坏 JSON / 形状不对 ⇒ `{data:null, rejected:[{index:-1, reason:'no-json'|'no-shape'}]}`，
 * 由 pipeline **抛出**（服务层记失败 + 退避，不把某天的对话静默吞掉）。
 * 合法 JSON 但个别字段越界 ⇒ 丢弃该字段并记 rejected（仍算成功）。
 *
 * @param {string} reply
 * @param {{knownTimes?:Set<string>|string[]}} [opts] - 预留参数（目前未做集合核验）：
 *   真人发言时刻清单只在 **prompt 层约束**（见 buildIngestPrompt 的 `真人发言时刻`），
 *   代码只校验 `moments[].time` 的 24 小时 HH:MM 形状。
 * @returns {{data:object|null, rejected:Array<{index:number, reason:string}>}}
 */
export function parseIngestJson(reply, opts = {}) {
  const rejected = []
  const raw = extractJsonObject(reply)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { data: null, rejected: [{ index: -1, reason: 'no-json' }] }
  }
  const hasShape = ['summary', 'topics', 'moments', 'preferences', 'corrections', 'actions', 'risks', 'moodLow']
    .some((k) => Object.hasOwn(raw, k))
  if (!hasShape) return { data: null, rejected: [{ index: -1, reason: 'no-shape' }] }

  const topics = strArrayOf(raw.topics, MAX_TOPICS, MAX_ITEM_CHARS * 2)
  const moments = []
  if (Array.isArray(raw.moments)) {
    for (const [i, item] of raw.moments.entries()) {
      const time = typeof item?.time === 'string' ? item.time.trim() : ''
      const text = textOf(item?.text)
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        rejected.push({ index: i, reason: `moments[${i}].time 非法（${time}）` })
        continue
      }
      if (!text) { rejected.push({ index: i, reason: `moments[${i}].text 为空` }); continue }
      moments.push({ time, text })
      if (moments.length >= MAX_MOMENTS) break
    }
  }
  const preferences = strArrayOf(raw.preferences)
  const corrections = strArrayOf(raw.corrections)
  const actions = strArrayOf(raw.actions)
  const risks = strArrayOf(raw.risks)

  // moodLow：只接受 true/false/null；其它值当 null（宁可判"没判定"，不误判成低落）
  let moodLow = null
  if (raw.moodLow === true || raw.moodLow === false) moodLow = raw.moodLow
  else if (raw.moodLow !== null && raw.moodLow !== undefined) {
    rejected.push({ index: -1, reason: `moodLow 非布尔（${JSON.stringify(raw.moodLow)}）⇒ null` })
  }

  let summary = textOf(raw.summary, MAX_SUMMARY_CHARS)
  if (!summary) {
    summary = topics.length
      ? topics[0]
      : (actions.length ? `完成 ${actions.length} 项工作` : '无新会话')
    rejected.push({ index: -1, reason: 'summary 缺失 ⇒ 由 topics/actions 派生' })
  }

  return {
    data: { summary, topics, moments, preferences, corrections, actions, risks, moodLow },
    rejected,
  }
}

/** 值为空数组时渲染一条 `-（无）` */
function bullets(list) {
  if (!Array.isArray(list) || !list.length) return ['-（无）']
  return list.map((x) => `- ${x}`)
}

/**
 * 确定性渲染 RAW 日报（协议格式，逐字由代码写）。
 *
 * - 完全无对话 ⇒ `# YYYY-MM-DD\n\n-（无新会话）\n`（与 headless 产物逐字节同形）；
 * - 否则按 ingest.md 的六段格式渲染，空段写 `-（无）`。
 *
 * @param {{targetDate:string, userName:string, data:object|null, empty?:boolean}} opts
 * @returns {string}
 */
export function renderRawReport({ targetDate, userName = '用户', data = null, empty = false }) {
  if (empty || !data) return `# ${targetDate}\n\n-（无新会话）\n`
  const moments = (data.moments ?? []).map((m) => `- ${m.time} - ${m.text}`)
  return [
    `# ${targetDate}`,
    '',
    '## 主题',
    ...bullets(data.topics),
    '',
    '## 关键时刻',
    ...(moments.length ? moments : ['-（无）']),
    '',
    `## ${userName}提到的新偏好/习惯/梗`,
    ...bullets(data.preferences),
    '',
    `## ${userName}纠正/纠正我`,
    ...bullets(data.corrections),
    '',
    '## 我做了哪些事',
    ...bullets(data.actions),
    '',
    '## 风险/待办',
    ...bullets(data.risks),
    '',
  ].join('\n')
}
