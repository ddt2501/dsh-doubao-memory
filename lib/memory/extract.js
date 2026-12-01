/**
 * 事实抽取（S2 写入解耦，2026-11-28）—— 事件驱动，聚焦短 prompt。
 *
 * ## 为什么独立成模块（修 Bug1 + 架构错配）
 *   原来事实抽取是 ingest.md 的**末尾段**：重日 LLM 漏掉 ⇒ 事实库停更；
 *   且 SQLite（要求及时）绑在 wiki（可滞后）的每日班车上。
 *   现在：**一轮对话结束（agent idle）就抽**，聚焦短 prompt 单一职责，
 *   解析后直接 upsert 入库（幂等：同值跳过、新值作废旧值）。
 *   ingest 只产 RAW 日报；本模块的 extractFactsFromText 是可复用纯函数，
 *   **每日 RAW 安全网**（`lib/memory/safety-net.js`，ingest 成功后由宿主侧确定性触发）
 *   与手工/脚本都复用它读 RAW 做幂等 upsert——事件驱动漏了也有兜底。
 *
 * ## 防编造铁律（可执行，不只写在 prompt 里）
 *   - 必填字段（subject/predicate/object/type/source_ref/quote）任一为空 ⇒ 拒收；
 *   - quote 必须是所给文本里的**原话**（归一空白后子串匹配）⇒ 不是原话就拒收；
 *   - source_ref 由调用方代码填（不靠 LLM 自觉）。
 *
 * ## 纯函数 + 注入 llmCall
 *   extractFactsFromMessages(messages, llmCall) 不依赖 cordis/DSH：
 *   llmCall(prompt) → Promise<string>，测试用 mock，运行时由 idle-extract 提供。
 */

const TYPES = new Set(['fact', 'preference', 'episode', 'correction', 'relation'])
const REQUIRED = ['subject', 'predicate', 'object', 'type', 'source_ref', 'quote']

/** 归一空白（原话核验用：跨行/多空格不算改写） */
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

/**
 * 聚焦短 prompt —— 单一职责：只抽事实，输出 JSON。
 * source_ref 不进 prompt（由代码填，更可靠）。
 * @param {string} transcript - 带角色标注的对话文本
 */
export function buildExtractPrompt(transcript) {
  return [
    '你是事实抽取器。只从下面对话里抽取**明确说出**的长期事实，只输出 JSON。',
    '',
    '规则：',
    '- 只抽明确说出的，不推断、不脑补；没有就输出 {"memories":[]}',
    '- 每条必须带 quote = 对话里的**原话片段（逐字）**；抽不出原话就不抽这条',
    '- type 只能是 fact / preference / episode / correction / relation',
    '- 不抽问候、一次性技术指令、情绪闲聊、工作进度汇报',
    '- confidence：明确直说 0.8–0.95；含糊/间接 0.4–0.6',
    '',
    '输出格式（只输出 JSON，不要解释、不要前缀）：',
    '{"memories":[{"subject":"用户","predicate":"open_id","object":"ou_xxx","type":"fact","quote":"原话片段","confidence":0.9}]}',
    '',
    '对话：',
    transcript,
  ].join('\n')
}

/**
 * 把 [{role,text}] 拼成带角色标注的 transcript（保尾部，控总量）。
 * @param {Array<{role:string,text:string}>} messages
 * @param {object} [opts]
 * @param {number} [opts.maxMessages=10]
 * @param {number} [opts.maxChars=6000]
 * @returns {string}
 */
export function buildTranscript(messages, { maxMessages = 10, maxChars = 6000 } = {}) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.text ?? '').trim())
    .slice(-maxMessages)
  const lines = list.map((m) => `[${m.role === 'user' ? '用户' : '助手'}] ${String(m.text).trim()}`)
  // 从尾部往前装，超预算就丢最旧的（保最新对话）
  const kept = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    let line = lines[i]
    let cost = line.length + 1
    if (used + cost > maxChars) {
      if (kept.length) break   // 装不下更旧的 ⇒ 丢最旧（保最新）
      // 最新一条 alone 就超预算 ⇒ 硬截断到预算内（maxChars 是硬上限，修 P4；
      // 旧实现 `&& kept.length` 会让单条超大消息照收，突破上限）。
      const room = Math.max(0, maxChars - used - 1)
      if (room <= 0) break
      line = line.slice(0, Math.max(0, room - 1)) + '…'
      cost = line.length + 1
    }
    kept.unshift(line)
    used += cost
  }
  return kept.join('\n')
}

/**
 * 解析 LLM 输出 → 合格事实数组 + 拒收明细。
 *
 * 容忍：代码围栏、前后多余 prose（取第一个 { 到最后一个 }）。
 * 拒收：必填缺失 / type 非法 / quote 不是所给文本的原话。
 *
 * @param {string} text - LLM 原始输出
 * @param {object} [opts]
 * @param {string} [opts.sourceRef] - 缺 source_ref 时代填（调用方出处）
 * @param {string} [opts.sourceText] - 原话核验源（transcript/RAW 文本）；给了就强制 quote 逐字命中
 * @returns {{memories: Array<object>, rejected: Array<{index:number, reason:string}>}}
 */
export function parseFactsJson(text, { sourceRef, sourceText } = {}) {
  const out = { memories: [], rejected: [] }
  const raw = String(text ?? '').trim()
  if (!raw) return out

  // 剥围栏 / 取 JSON 主体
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
  const items = Array.isArray(obj?.memories) ? obj.memories : []
  const haystack = sourceText != null ? norm(sourceText) : null

  items.forEach((m, i) => {
    const reject = (reason) => out.rejected.push({ index: i, reason })
    if (!m || typeof m !== 'object') return reject('not-object')
    // 防强转（修 P4）：文本字段必须是字符串；数字/对象/数组/布尔一律拒收，
    // 不再 String() 强转入库（旧实现会把 {object:123} 变成 "123" 混进事实库）。
    for (const k of ['subject', 'predicate', 'object', 'type', 'quote', 'source_ref']) {
      const v = m[k]
      if (v != null && typeof v !== 'string') return reject(`字段 ${k} 非字符串（拒收，不强转）`)
    }
    const mem = {
      subject: (m.subject ?? '').trim(),
      predicate: (m.predicate ?? '').trim(),
      object: (m.object ?? '').trim(),
      type: (m.type ?? '').trim(),
      source_ref: (m.source_ref ?? '').trim() || String(sourceRef ?? '').trim(),
      quote: (m.quote ?? '').trim(),
    }
    for (const k of REQUIRED) {
      if (!mem[k]) return reject(`缺少必填字段 ${k}`)
    }
    if (!TYPES.has(mem.type)) return reject(`type 非法: ${mem.type}`)
    const conf = Number(m.confidence)
    mem.confidence = Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0.8
    // 防编造铁律：quote 必须是所给文本里的原话（归一空白后子串匹配）
    if (haystack != null && !haystack.includes(norm(mem.quote))) {
      return reject('quote 非原话（未在对话文本中逐字出现）')
    }
    out.memories.push(mem)
  })
  return out
}

/**
 * 从一段文本抽事实（核心；消息通道与 RAW 安全网共用）。
 * @param {string} text - 对话 transcript 或 RAW 日报全文
 * @param {(prompt:string)=>Promise<string>} llmCall
 * @param {object} [opts] - { sourceRef }
 * @returns {Promise<{memories:Array, rejected:Array}>}
 */
export async function extractFactsFromText(text, llmCall, opts = {}) {
  const src = String(text ?? '').trim()
  if (!src) return { memories: [], rejected: [] }
  const prompt = buildExtractPrompt(src)
  const reply = await llmCall(prompt)
  return parseFactsJson(reply, { sourceRef: opts.sourceRef, sourceText: src })
}

/**
 * 从最近用户/助手消息抽事实（事件驱动入口）。
 * @param {Array<{role:string,text:string}>} messages - 最近消息（旧→新）
 * @param {(prompt:string)=>Promise<string>} llmCall
 * @param {object} [opts] - { sourceRef, maxMessages, maxChars }
 * @returns {Promise<{memories:Array, rejected:Array}>} 空消息不调 LLM，直接空结果
 */
export async function extractFactsFromMessages(messages, llmCall, opts = {}) {
  const transcript = buildTranscript(messages, opts)
  if (!transcript.trim()) return { memories: [], rejected: [] }
  return extractFactsFromText(transcript, llmCall, opts)
}