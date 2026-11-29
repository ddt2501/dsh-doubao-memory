/**
 * 事实记忆工具 —— 按需召回通道（独立于住相，服务日常会话）。
 *
 * 注册两个工具（对齐 OpenClaw memory_search/memory_get、Letta archival_memory_search）：
 *   - recall_memory(query, max_tokens?, deep?)：按当前问题召回相关事实（gist，省 token）。
 *   - memory_get(id)：取某条的全量 + 出处（核对时才花这份 token）。
 *
 * ## 为什么纯对象注册（不 import defineTool）
 *   插件是 link 安装，裸包名 `@deepseek-ai/dsh-tools` 解析不到（见踩坑页）。
 *   `ctx.tools.register` 直接收定义对象（output.render + JSON schema 即可），
 *   故这里手写 JSON schema，不依赖 defineTool。
 *
 * ## 扩展余地
 *   工具是薄适配层，逻辑都在 recall.js/store.js。未来加 memory_add（主动记）、
 *   memory_graph（关系查询）等，只需在此追加注册，不动底层。
 */

import { recallMemories } from './recall.js'
import { openMemoryStore } from './store.js'
import { log } from '../log.js'

/**
 * 现开一个只读连接（读新鲜，2026-11-28 修 Bug2）。
 *
 * 长寿命 currentStore 的预编译语句/快照在运行进程里会 stale（list 现 prepare 正常、
 * get 缓存语句返回 null）。WAL 下**每次调用现开 readonly 连接**必然看到已提交写，
 * 对"缓存语句 stale"与"模块单例 stale"两种成因都免疫。成本 ~ms/次，可接受。
 *
 * 打不开（库不存在/路径缺失/IO 错）⇒ 返回 null，调用方回退主 store。
 * @param {string|null|undefined} dbPath
 * @returns {object|null}
 */
function openFreshReadonly(dbPath) {
  if (!dbPath) return null
  try {
    return openMemoryStore(dbPath, { readonly: true })
  } catch {
    return null
  }
}

/** 用完即关（关闭失败不影响结果）。 */
function closeQuietly(store) {
  if (!store) return
  try { store.close() } catch { /* ignore */ }
}

const GUIDANCE = [
  '你有一份跨会话的长期事实记忆（SQLite）。它独立于你的人格，存的是具体事实：用户的 ID、配置、偏好、过往事件。',
  '当对话涉及用户过往的事实/ID/配置/偏好，或你不确定某个具体值时，先用 recall_memory 查，不要凭印象编。',
  'recall_memory 返回精简事实卡；要核对某条的原话与出处，用 memory_get(id)。记忆随时间衰减，以查到的当前值为准。',
].join('\n')

/** 全量记忆 → 核对文本（含出处） */
function formatFull(m) {
  return [
    `#${m.id} ${m.subject} · ${m.predicate} = ${m.object}`,
    `类型 ${m.type} · 强度 ${Number(m.importance).toFixed(2)} · 命中 ${m.recall_count}${m.pinned ? ' · 钉住' : ''} · ${m.status}`,
    `原话：${m.quote}`,
    `出处：${m.source_ref}`,
  ].join('\n')
}

/**
 * 挂载事实记忆工具 + 引导段。
 * @param {object} scope - 已 inject ['tools','systemPrompt'] 的 cordis scope
 * @param {() => object|null} getStore - 取当前记忆库句柄（live；只用于强化与回退）
 * @param {string} [dbPath] - 记忆库路径。**读走现开只读连接**（读新鲜）；缺失时回退 getStore()。
 * @param {string} [logPath] - 诊断日志路径；强化成功/失败都记 fact-reinforced（P2-F3 计数可见性）。
 * @param {object} [opts]
 * @param {() => {retrieve: Function}} [opts.getRetriever] - 现读检索策略（P2.5：wiring 按
 *   factMemory.retriever 配置造选择器传入）。不传 ⇒ recallMemories 用默认 lexical，行为同旧版。
 */
export function mountFactMemoryTools(scope, getStore, dbPath, logPath, opts = {}) {
  const getRetriever = typeof opts.getRetriever === 'function' ? opts.getRetriever : null
  scope.tools.register({
    name: 'recall_memory',
    description: '召回与当前问题相关的长期事实记忆（跨会话）。返回精简事实卡（subject › predicate=object）。涉及用户过往的 ID/配置/偏好/事件且你不确定具体值时使用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: '要召回的主题或问题，如「用户的飞书 open_id」「gitee 账号」。' },
        max_tokens: { type: 'number', description: '返回事实卡的 token 预算，默认 200。' },
        deep: { type: 'boolean', description: 'true 时连沉底（dormant/archived）记忆一起查，默认只查活跃+钉住。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'count', 'more'],
        properties: {
          text: { type: 'string', description: '事实卡文本（可能为空）。' },
          count: { type: 'number', description: '本次返回的事实条数。' },
          more: { type: 'number', description: '还有多少条相关但未返回（可细化 query 或调大 max_tokens）。' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text || '（无相关事实记忆）' }],
    },
    async execute(args) {
      // 读：现开只读连接（跨进程写后立即可见）；打不开才回退主 store。
      const fresh = openFreshReadonly(dbPath)
      const store = fresh ?? getStore()
      try {
        // 检索策略现读（P2.5）：getRetriever 由 wiring 按 factMemory.retriever 配置传入；
        // 不传 ⇒ undefined ⇒ recallMemories 回落默认 lexical（行为同旧版）。
        const retriever = getRetriever ? getRetriever() : undefined
        const r = recallMemories(store, args.query, {
          maxTokens: Number.isFinite(args.max_tokens) ? args.max_tokens : 200,
          deep: args.deep === true,
          reinforceHits: false,   // 强化单独走主 store（只读连接写不了）
          ...(retriever ? { retriever } : {}),
        })
        // 强化：best-effort 走主 store，失败忽略（不影响召回结果）。
        // 成功/失败都记 fact-reinforced（P2-F3）：固化闸门靠 recall_count，
        // 静默失败会让"闸门为何恒 0"无从排查。
        const main = getStore()
        if (main) {
          for (const f of r.hits) {
            try {
              const row = main.reinforceById(f.id)
              log(logPath, 'fact-reinforced', { id: f.id, recall_count: row?.recall_count ?? null, ok: row != null })
            } catch (err) {
              log(logPath, 'fact-reinforced', { id: f.id, recall_count: null, ok: false, error: String(err?.message ?? err) })
            }
          }
        }
        return { text: r.text, count: r.hits.length, more: r.more }
      } finally {
        closeQuietly(fresh)
      }
    },
  })

  scope.tools.register({
    name: 'memory_get',
    description: '按 id 取一条事实记忆的全量内容与出处（原话 quote + source_ref）。仅在需要核对某条事实的来源时用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'number', description: 'recall_memory 返回的事实 id。' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'found'],
        properties: {
          text: { type: 'string', description: '记忆全量 + 出处，或未找到提示。' },
          found: { type: 'boolean', description: '是否找到该 id。' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      // 读：现开只读连接（同 recall_memory，规避长连接 stale）；打不开才回退主 store。
      const fresh = openFreshReadonly(dbPath)
      const store = fresh ?? getStore()
      try {
        const m = store ? store.get(args.id) : null
        if (!m) return { text: `未找到记忆 #${args.id}`, found: false }
        return { text: formatFull(m), found: true }
      } finally {
        closeQuietly(fresh)
      }
    },
  })

  // 引导段：告诉主对话模型有这份记忆、何时查（只给顶层 agent）
  scope.systemPrompt.section({
    name: 'doubao-fact-memory',
    order: 62,
    interpolate: false,
    text: (context) => {
      try {
        const agent = context?.agent
        if (!agent) return ''
        const depth = agent.session?.header?.delegationDepth
        if (agent.session?.header?.origin === 'subagent' || (depth ?? 0) > 0) return ''
        return GUIDANCE
      } catch {
        return ''
      }
    },
  })
}