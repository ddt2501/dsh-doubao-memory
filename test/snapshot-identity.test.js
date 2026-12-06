/**
 * PR1-b 称谓双端解耦
 * （施工单 `docs/PR1-v2.2-住相修复施工单.md` §3.b）。
 *
 * 背景：住相 prompt 曾是写死的「你是助手妹妹」「对象: 用户」，而生产 profile 的
 * `userName` 是「牢大」⇒ 11-22 之后 100% 的住相把对方叫成「用户」；更糟的是同一行
 * 既要求「只用用户」又把「用户」列为禁用变体，校验器于是恒报 `name_variant:用户`
 * （生产 50.5%）。本文件锁死修复后的双端一致性：
 *
 * 1. prompt 工厂按 `assistantName` / `userName` 生成，不再有写死称谓；
 * 2. `validate` 动态剔除真名：默认 `userName: '用户'` 不误报，真名换成「牢大」时
 *    叫「用户」才报警；人格私有变体走 `extraForbiddenNames`；
 * 3. `name_variant` 仍然只是**软警告**（ok=true，不进重试/机器决策）；
 * 4. metrics 带 `prompt_schema_version` / `persona_fingerprint` 供样本切分
 *    （**仅观测**，不参与生成决策）。
 *
 * 注：施工单 §3.b-4 的「promptFingerprint 重置」经独立验证确认是**不可达死代码**
 * （state 与 current 指纹同在 mount 内创建，同一 mount 恒定；改名必走 remount），
 * 已清理，故本文件不再覆盖它。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PROMPT_SCHEMA_VERSION,
  SYSTEM_PROMPT,
  buildSystemPrompt,
  buildBSystemPrompt,
  resolveNames,
} from '../lib/snapshot/generator.js'
import { NAME_VARIANTS, validate } from '../lib/snapshot/instrumental.js'
import { mount as mountSnapshot } from '../lib/snapshot/index.js'

const CFG = {
  model: { provider: 'minimax-cn', model: 'MiniMax-M3' },
  maxTokens: 160,
  temperature: 0.7,
  timeoutMs: 90000,
  maxAttempts: 2,
}

/**
 * 一句能过 validate 全部硬约束的住相（第一人称 / 中文 / 30-150 token /
 * 无工具理性词 / 无第二人称），名字位置由参数替换。
 */
const dwellingOf = (who) =>
  `我看到${who}在收束战线，把这几天悬着的事一件件放回原位，像是先等一个确定的答复再往前走，屋里很安静。`

const nameVariantsOf = (res) => res.warnings.filter((w) => w.startsWith('name_variant'))

// ─────────────────── 1. prompt 工厂 ───────────────────

test('PR1-b buildSystemPrompt：称谓来自配置，不再有「助手妹妹」「对象: 用户」', () => {
  const prompt = buildSystemPrompt({ userName: '牢大', assistantName: '豆包' })

  assert.ok(prompt.includes('你是豆包'), '应以 assistantName 自称')
  assert.ok(prompt.includes('牢大'), '应出现配置里的 userName')
  assert.ok(!prompt.includes('助手妹妹'), '不得残留写死的「助手妹妹」')
  assert.ok(!prompt.includes('对象: 用户'), '不得残留写死的「对象: 用户」')
  // 自相矛盾的那一行换成了配置驱动（不再把真名/「用户」列进禁用变体）
  assert.match(prompt, /称谓: 用「牢大」或第三人称「他」；不要用其他名字变体/)
})

test('PR1-b buildBSystemPrompt：同样按配置生成，并注入上一轮住相', () => {
  const prompt = buildBSystemPrompt({ userName: '牢大', assistantName: '豆包', prev: '上一轮的住相' })
  assert.ok(prompt.includes('你是豆包'))
  assert.ok(prompt.includes('上一轮的住相'))
  assert.ok(prompt.includes('牢大'))
  assert.ok(!prompt.includes('助手妹妹'))
  // 缺省 prev 也要有占位，不能输出 undefined
  assert.ok(!buildBSystemPrompt({}).includes('undefined'))
})

test('PR1-b 缺省回退与旧导出兼容：默认名字 = 助手/用户，SYSTEM_PROMPT = buildSystemPrompt({})', () => {
  assert.deepEqual(resolveNames({}), { assistantName: '助手', userName: '用户' })
  assert.deepEqual(
    resolveNames({ assistantName: '  ', userName: '' }),
    { assistantName: '助手', userName: '用户' },
  )
  assert.equal(SYSTEM_PROMPT, buildSystemPrompt({}))
  assert.equal(typeof SYSTEM_PROMPT, 'string')
  assert.ok(SYSTEM_PROMPT.includes('称谓: 用「用户」或第三人称「他」'))
})

test('PR1-b PROMPT_SCHEMA_VERSION 为 2（metrics 样本切分锚点，不参与生成决策）', () => {
  assert.equal(PROMPT_SCHEMA_VERSION, 2)
})

// ─────────────────── 2. validate 的动态剔除 ───────────────────

test('PR1-b validate：userName=牢大 时叫「牢大」不告警、叫「用户」要告警', () => {
  const opts = { userName: '牢大', assistantName: '豆包' }

  const good = validate(dwellingOf('牢大'), opts)
  assert.equal(good.ok, true)
  assert.deepEqual(nameVariantsOf(good), [], '真名不该被当成名字变体')

  const bad = validate(dwellingOf('用户'), opts)
  assert.equal(bad.ok, true, 'name_variant 只是软警告，不得变成硬门禁')
  assert.deepEqual(nameVariantsOf(bad), ['name_variant:用户'], '配置真名是牢大时，叫用户就是错称谓')
})

test('PR1-b validate：默认 userName=用户 时「用户」自动从禁止名单剔除（不误报）', () => {
  const res = validate(dwellingOf('用户'), { userName: '用户', assistantName: '助手' })
  assert.equal(res.ok, true)
  assert.deepEqual(nameVariantsOf(res), [])
  // assistantName 同理：默认「助手」出现时也不该报
  const withAssistant = validate(`我作为助手在旁边看着${dwellingOf('用户')}`, { userName: '用户', assistantName: '助手' })
  assert.deepEqual(nameVariantsOf(withAssistant), [])
})

test('PR1-b validate：extraForbiddenNames 生效，但与真名冲突时让位给真名', () => {
  const long = dwellingOf('大宝')

  const hit = validate(long, { userName: '牢大', assistantName: '豆包', extraForbiddenNames: ['大宝'] })
  assert.deepEqual(nameVariantsOf(hit), ['name_variant:大宝'])
  assert.equal(hit.hard, false, '软警告不得进重试/机器决策')

  // 真名就叫「大宝」⇒ 同一个词不能再被当成禁止变体
  const self = validate(long, { userName: '大宝', assistantName: '豆包', extraForbiddenNames: ['大宝'] })
  assert.deepEqual(nameVariantsOf(self), [])
})

test('PR1-b NAME_VARIANTS：人格私有项已删，通用占位词保留', () => {
  for (const gone of ['大宝', '小明', '豆豆', '妹妹', '小登']) {
    assert.ok(!NAME_VARIANTS.includes(gone), `${gone} 属于人格私有称呼，不该写死在通用表里`)
  }
  assert.ok(NAME_VARIANTS.includes('提问者'))
})

// ─────────────────── 3. 接线：真名进 prompt，版本字段进 metrics ───────────────────

function readJsonl(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
}

function mockCtx(...seqs) {
  let i = 0
  const calls = []
  return {
    calls,
    llm: {
      stream: (req) => {
        calls.push(req)
        const seq = seqs[Math.min(i, seqs.length - 1)] ?? []
        i++
        return (async function* () {
          for (const chunk of seq) yield chunk
        })()
      },
    },
  }
}

async function waitUntil(pred, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

test('PR1-b 接线：mount 传来的真名进 prompt，metrics 带版本字段', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'snapshot-identity-mount-'))
  const metricsDir = join(tmp, 'metrics')
  const logFile = join(tmp, 'doubao-memory.log')
  const rawDir = join(tmp, 'raw')
  mkdirSync(rawDir, { recursive: true })

  const handlers = new Map()
  const ctx = mockCtx([
    { type: 'block-start', blockType: 'text' },
    { type: 'finish', reason: { kind: 'stop' } },
    { type: 'text-delta', text: dwellingOf('牢大') },
  ])
  const scope = {
    llm: ctx.llm,
    effect: (fn) => { fn() },
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    systemPrompt: { section: () => {} },
  }

  try {
    mountSnapshot(scope, {
      ...CFG,
      enabled: true,
      dedupe: true,
      // 与 lib/index.js 的 wiring 一致（PR1-b 补的两项）
      userName: '牢大',
      assistantName: '豆包',
    }, { vault: tmp, metrics: metricsDir, log: logFile, raw: rawDir, state: join(tmp, 'state') })

    const agent = { id: 'agent-identity', session: { header: {} } }
    const preStep = handlers.get('agent/pre-step')?.[0]
    assert.ok(preStep)
    await preStep(
      {
        agent,
        step: 1,
        messages: [{ role: 'user', content: [{ type: 'text', text: '今天有点累' }], source: { kind: 'user' } }],
      },
      async () => ({}),
    )
    const onStatus = handlers.get('agent/status')?.[0]
    assert.ok(onStatus)
    await onStatus({ status: 'idle', agent })

    const done = await waitUntil(() => readJsonl(logFile).some((l) => l.event === 'generated'))
    assert.ok(done, `3s 内没等到 generated 日志：${readFileSync(logFile, 'utf8')}`)

    // 真名真的进了 system prompt（request.messages[0] = `${system}\n\n${user}`）
    assert.equal(ctx.calls.length, 1, '应恰好调一次模型（首次生成，无重试）')
    const sent = ctx.calls[0].messages[0].content[0].text
    assert.ok(sent.includes('你是豆包'), 'prompt 应使用 assistantName')
    assert.ok(sent.includes('称谓: 用「牢大」或第三人称「他」'), 'prompt 应使用 userName')
    assert.ok(!sent.includes('助手妹妹'))
    assert.ok(!sent.includes('对象: 用户'))

    const date = new Date().toISOString().slice(0, 10)
    const rec = readJsonl(join(metricsDir, `${date}.jsonl`)).find((r) => r.session_id === 'agent-identity')
    assert.ok(rec)
    assert.equal(rec.prompt_schema_version, PROMPT_SCHEMA_VERSION)
    assert.equal(
      rec.persona_fingerprint,
      createHash('sha256').update('豆包|牢大').digest('hex').slice(0, 12),
      'persona_fingerprint = assistantName|userName 的短 hash',
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
