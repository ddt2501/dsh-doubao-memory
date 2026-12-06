/**
 * **低能量囤料** —— 三层机制的"哪来的话"（DESIGN-proactive-3layer.md §5）。
 *
 * ## 触发（插件侧 · 纯代码 0 token）
 *
 * `energy < gather.lowEnergyMax`（默认 0.25，即 decide 认定的"死日"）
 * 且距上次囤料 > `cooldownHours`（默认 24h）⇒ 置 `state.gatherDue = true`，
 * 然后经 **`agent.followup`**（复用现有投递通道，**不弹新 session**）给 agent
 * 一条系统指令：用末那识 + 近期话题定方向 → `web_search` → 转关系向种子 →
 * 调新工具 `proactive_stash` 入库。
 *
 * ## 为什么走 agent 而不是插件自己搜
 *
 * 插件侧没有 LLM/搜索能力（也不该为一句素材自建搜索链路）；
 * agent 本来就带着人格上下文与 `web_search`。一次 followup 回合即可，
 * 限 1 次/低能量日、失败不补（`lastGatherAt` 先写再发 ⇒ 崩了也不会重试刷 token）。
 *
 * ## 库存
 *
 * 入库/上限/TTL 在 `stash.js`（`<state>/proactive-stash.json`）；
 * `themes.collectSeeds` 会把库存并进候选池（`source: 'search:<topic>'`）。
 */

import { log } from '../log.js'
import { stashSeed, DEFAULT_STASH_CAPACITY, DEFAULT_STASH_TTL_HOURS } from './stash.js'

/** 默认：能量低于这个值才算"低能量日"（与 decide 的 0.25 硬地板对齐） */
export const DEFAULT_LOW_ENERGY_MAX = 0.25
/** 默认：两次囤料请求至少隔 24h（"低能量日最多 1 次"） */
export const DEFAULT_GATHER_COOLDOWN_HOURS = 24

/**
 * 囤料触发判定（纯逻辑）。
 *
 * 两类触发（设计 §5 + 锚点/拨盘补全）：
 * 1. **低能量日**（`energy < lowEnergyMax`）：不硬说，改去囤料；
 * 2. **素材空**（`materialEmpty === true`，拨盘模式）：锚点能保底开口，但"有料"的话更有他
 *    ⇒ 没料就去囤一条（配合 cooldown 限频，不会反复刷 token）。
 *
 * 触发后仍要过：在途（`gatherDue`）与冷却（`cooldownHours`）。
 *
 * @param {object} opts
 * @param {object} opts.state - 主动搭讪状态（含 energy / lastGatherAt / gatherDue）
 * @param {object} [opts.gatherCfg] - `proactive.gather`
 * @param {Date} [opts.now]
 * @param {boolean} [opts.materialEmpty=false] - 当前是否**没有未消费素材**（拨盘模式传入）
 * @returns {{due: boolean, reason: string, energy?: number}}
 */
export function gatherDecision({
  state, gatherCfg = {}, now = new Date(), materialEmpty = false,
} = {}) {
  if (gatherCfg?.enabled === false) return { due: false, reason: 'disabled' }
  const rawEnergy = state?.energy
  const energyMissing = rawEnergy === null || rawEnergy === undefined || rawEnergy === ''
  const energy = energyMissing ? NaN : Number(rawEnergy)
  const energyFinite = Number.isFinite(energy)
  // 缺 energy 且不按"素材空"触发 ⇒ 老口径 'no-energy'（零变化）
  if (!energyFinite && materialEmpty !== true) return { due: false, reason: 'no-energy' }
  const lowEnergyMax = Number.isFinite(gatherCfg?.lowEnergyMax)
    ? gatherCfg.lowEnergyMax
    : DEFAULT_LOW_ENERGY_MAX
  const lowEnergy = energyFinite && energy < lowEnergyMax
  if (!lowEnergy && materialEmpty !== true) {
    return { due: false, reason: 'energy-ok', energy }
  }

  // P3-1（2026-12-01 审计）：`gatherDue` 是"囤料请求已发出、agent 还没入库"的在途标记。
  // 旧实现只写不清（失败/没调工具就永久 true，且没有读点）；现在它在这里**被读**：
  // 在途期间不重复请求（配合 cooldown，防重复刷 token）。
  if (state?.gatherDue === true) return { due: false, reason: 'pending', energy }

  const cooldownHours = Number.isFinite(gatherCfg?.cooldownHours)
    ? gatherCfg.cooldownHours
    : DEFAULT_GATHER_COOLDOWN_HOURS
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime()
  const last = state?.lastGatherAt ? Date.parse(state.lastGatherAt) : NaN
  if (Number.isFinite(last) && Number.isFinite(nowMs) && nowMs - last < cooldownHours * 3600_000) {
    return { due: false, reason: 'cooldown', energy }
  }
  return { due: true, reason: lowEnergy ? 'low-energy' : 'no-material', energy }
}

/**
 * 给 agent 的**系统指令正文**。
 *
 * ⚠️ 这条会以 `role:'user'` 的 followup 消息进会话（DSH 没有"插件说一句"的通道），
 * 所以正文开头必须**自报身份**（系统指令、不是用户在说话），并要求做完就收、
 * 不要回应、不要给用户发消息 —— 否则模型会把它当成用户的新请求去"回答"。
 *
 * @param {object} [opts]
 * @param {string} [opts.guidance] - 住相给的"我此刻的位置/边界"（可选，约束方向）
 * @param {string} [opts.reason] - 触发原因：`low-energy` / `no-material`（P2-2 审计）
 *   —— 两类触发的处境不同，文案必须分开：低能量是"今天不想说"，
 *   素材空是"想说话但没料"；旧实现两处共用"今天劲头低"，
 *   与"把这句话说出来"（锚点发言轮）直接冲突。
 * @returns {string}
 */
export function buildGatherInstruction({ guidance = '', reason = '' } = {}) {
  const noMaterial = reason === 'no-material'
  const lines = [
    noMaterial
      ? '【系统指令 · 素材囤积】这条不是用户在说话，是插件给你的后台任务；不要向用户回应它、不要提到它。'
      : '【系统指令 · 低能量囤料】这条不是用户在说话，是插件给你的后台任务；不要向用户回应它、不要提到它。',
    '',
    // P2-2：按 reason 分文案。低能量 = 今天别开口；素材空 = 想开口但没料，先去囤一条。
    noMaterial
      ? '现在**没素材**：去搜一条囤着，**别打扰用户**。请只做一件事：替**下一次**搭讪备一条关系向素材。'
      : '今天劲头低，**不要主动找用户说话**。请只做一件事：替**下一次**搭讪囤一条关系向素材。',
    '',
    '1. 先想方向：用你的末那识（SNAPSHOT 六问）和近期话题，判断他现在在意什么、',
    '   有什么还没聊透的**关系向**话头（他的习惯、偏好、你们之间的默契、他在写的东西、他的心情）。',
    '   —— 不要工作汇报、不要技术事务、不要替他做决策。',
    '2. 如果方向还不够具体，用 `web_search` 搜**一次**（只搜一次，不要多轮）。',
    '3. 把结果转成一句**关于他这个人的种子**（一句话，≤120 字），',
    '   出处写成 `search:<你搜的主题>`。',
    '4. 调 `proactive_stash({ seed, axis: "relation", source: "search:<topic>", ttlHours: 168 })` 入库。',
    '   —— 库存满了/重复了它会拒收，拒收也算完成，**不要重试**。',
    '',
    '做完这一步就结束。不要给用户发消息，不要解释，不要调用其它工具。',
  ]
  if (guidance) {
    lines.push('', '【分寸】' + guidance)
  }
  return lines.join('\n')
}

/**
 * 注册 `proactive_stash` 工具（只在 `pipeline: three-layer` 且 `gather.enabled` 时挂）。
 *
 * 注册方式与 `memory/tools.js` 一致：**纯对象 + JSON schema**
 * （插件是 link 安装，裸包名 `@deepseek-ai/dsh-tools` 解析不到 ⇒ 不 import defineTool）。
 *
 * @param {object} tools - 宿主 `tools` 服务（有 `register(definition)`）
 * @param {object} opts
 * @param {string|null} opts.file - 素材库文件
 * @param {number} [opts.capacity] - 库存上限（M_high）
 * @param {number} [opts.ttlHours] - 默认 TTL
 * @param {string} [opts.logPath] - 诊断日志
 * @param {() => Promise<boolean>} [opts.markFulfilled] - 入库成功后清 `state.gatherDue`
 * @returns {boolean} 是否注册成功
 */
export function mountStashTool(tools, opts = {}) {
  if (!tools || typeof tools.register !== 'function') return false
  const file = opts.file ?? null
  const capacity = Number.isFinite(opts.capacity) ? opts.capacity : DEFAULT_STASH_CAPACITY
  const ttlHours = Number.isFinite(opts.ttlHours) ? opts.ttlHours : DEFAULT_STASH_TTL_HOURS

  tools.register({
    name: 'proactive_stash',
    description: '把一条**关系向**素材存入主动搭讪素材库（低能量囤料专用）。'
      + '只存一句关于他这个人的东西（习惯/偏好/默契/近况），不要工作事务；库存满会拒收。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['seed'],
      properties: {
        seed: { type: 'string', description: '一句话种子：关于他这个人的习惯/偏好/默契/近况（≤120 字）。' },
        axis: {
          type: 'string',
          enum: ['relation', 'current'],
          description: '轴：relation=关于他这个人（默认），current=他最近的样子。',
        },
        source: { type: 'string', description: '出处，如 search:<topic>；不传记 search:agent。' },
        ttlHours: { type: 'number', description: '保质期（小时），默认 168（7 天），1~720。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'text', 'count'],
        properties: {
          ok: { type: 'boolean', description: '是否入库。' },
          text: { type: 'string', description: '结果说明（成功/拒收原因）。' },
          count: { type: 'number', description: '当前库存条目数。' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      let res
      try {
        res = stashSeed({
          seed: args.seed,
          axis: args.axis,
          source: args.source,
          ttlHours: args.ttlHours ?? ttlHours,
        }, { file, capacity, defaultTtlHours: ttlHours })
      } catch (err) {
        log(opts.logPath, 'error', { where: 'proactive-stash', message: String(err?.message ?? err) })
        return { ok: false, text: `入库失败：${String(err?.message ?? err)}`, count: 0 }
      }

      if (res.ok) {
        log(opts.logPath, 'stash-stored', { id: res.id, count: res.count })
        // 囤料完成 ⇒ 清 gatherDue（失败不影响入库结果）
        try { await opts.markFulfilled?.() } catch (err) {
          log(opts.logPath, 'error', { where: 'stash-mark-fulfilled', message: String(err?.message ?? err) })
        }
        return { ok: true, text: `已入库（库存 ${res.count}/${capacity}）。`, count: res.count }
      }

      const reasonText = {
        'invalid-seed': '种子为空或太长（>300 字），未入库。',
        'off-topic': '这条不像关系向内容（事务/技术腔），未入库——请换一条关于他这个人的。',
        duplicate: '这条种子已在库里，未重复入库。',
        capacity: `库存已满（上限 ${capacity}，只数关系向条目），拒收。`,
        'no-stash-file': '素材库路径不可用，未入库。',
      }[res.reason] ?? `未入库（${res.reason}）。`
      log(opts.logPath, 'stash-rejected', { reason: res.reason, count: res.count })
      return { ok: false, text: reasonText, count: res.count }
    },
  })
  return true
}
