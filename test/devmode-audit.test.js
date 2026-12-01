/**
 * devMode 切换审计（任务 A）回归测试。
 *
 * 验证四件事：
 *   1. `setDevMode(on, source)` 只在**真变化**时记 lastToggle（默认 source='unknown'）；
 *   2. mount / 设置页钩子 / 斜杠命令三条路径分别以 'mount' / 'ui' / 'command' 落审计；
 *   3. 值没变（重复 mount）**不写**审计行 —— 否则每次 mount 都刷日志；
 *   4. 审计文件按 512KB 轮转（`devmode-audit.log.1`），不会无限增长。
 *
 * ⚠️ 2026-11-25 审计修复：旧版本这里给假 ctx 自带 `configForms`。
 *    `configForms` 是纯客户端服务，宿主根本没有 ⇒ 宿主的 cordis required-inject
 *    永远不会执行命令回调，`/dev` `/chat` 实际没注册。本文件现在的假 ctx 用
 *    `test/support/host-doubles.js`：**宿主形状的 commands + settings**，
 *    不含 configForms，且 inject 缺依赖就**不执行回调**（复现 cordis 语义）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { isDevMode, setDevMode, lastToggle } from '../lib/devmode.js'
import { makeHostCtx, makeCommandRegistry, makeSettings } from './support/host-doubles.js'

/** 最小宿主服务集：只给本测试要跑到的子系统（proactive/snapshot/memory 关闭） */
function hostServices({ settings } = {}) {
  const commands = makeCommandRegistry()
  const services = {
    commands: commands.registry,
    settings: settings ?? makeSettings({ revision: 1 }),
    tools: { guard: () => () => {}, register: () => () => {} },
    systemPrompt: { section: (def) => def },
    schedule: {},
  }
  return { services, commands }
}

function mountWith(cfg, { settings } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'devmode-audit-'))
  const { services, commands } = hostServices({ settings })
  const host = makeHostCtx(services)
  plugin(host.ctx, {
    dataRoot: dir,
    stateDir: dir,
    proactive: { enabled: false },
    snapshot: { enabled: false },
    memory: { enabled: false },
    factMemory: { enabled: false },
    ...cfg,
  })
  return {
    dir,
    host,
    handlers: host.handlers,
    commands,
    settings: services.settings,
    auditPath: join(dir, 'devmode-audit.log'),
  }
}

const auditLines = (auditPath) => {
  if (!existsSync(auditPath)) return []
  return readFileSync(auditPath, 'utf8').split('\n').filter((l) => l.trim())
}

test('lastToggle：尚未切换过 ⇒ null；值不变 ⇒ 不产生新记录', () => {
  // 本文件是新进程，模块级状态从假开始
  assert.equal(lastToggle(), null)
  assert.equal(setDevMode(false, 'test-init'), null)
  assert.equal(lastToggle(), null)
})

test('mount 时 devMode 真的从关变开 ⇒ lastToggle + 审计一行 source=mount', () => {
  setDevMode(false, 'test-setup')          // 不写审计（不经过 index.applyDevMode）
  const { auditPath } = mountWith({ devMode: { enabled: true } })

  assert.equal(isDevMode(), true)
  const t = lastToggle()
  assert.equal(t.from, false)
  assert.equal(t.to, true)
  assert.equal(t.source, 'mount')
  assert.ok(!Number.isNaN(Date.parse(t.at)), 'at 应是 ISO 时间')

  const lines = auditLines(auditPath)
  assert.equal(lines.length, 1, `应只写一行审计，实际：${JSON.stringify(lines)}`)
  assert.equal(lines[0], `${t.at} | false->true | mount`)
})

test('设置页钩子触发切换 ⇒ source=ui；值没变时不写审计', () => {
  setDevMode(false, 'test-setup')
  const live = { devMode: { enabled: false } }
  const { handlers, auditPath } = mountWith(live)   // mount 读 false ⇒ 与当前一致，不写
  assert.equal(isDevMode(), false)
  assert.deepEqual(auditLines(auditPath), [], 'mount 没变化就不该写审计')

  live.devMode.enabled = true                    // 设置页保存后 config 现读值变 true
  handlers['settings/document-updated']('doubao-memory')

  assert.equal(isDevMode(), true)
  const t = lastToggle()
  assert.equal(t.source, 'ui')
  assert.equal(t.from, false)
  assert.equal(t.to, true)
  const lines = auditLines(auditPath)
  assert.equal(lines.length, 1)
  assert.equal(lines[0], `${t.at} | false->true | ui`)

  // 同一配置再触发一次（值没变）⇒ 审计仍是 1 行
  handlers['settings/document-updated']('doubao-memory')
  assert.equal(auditLines(auditPath).length, 1)
})

test('斜杠命令 /chat 关 ⇒ source=command；/dev 再开也记一行；并走宿主 settings 持久化', async () => {
  setDevMode(true, 'test-setup')                 // 固定起始态，不依赖上一个测试
  const settings = makeSettings({ revision: 5, value: { devMode: { enabled: true } } })
  const { commands, settings: settingsSvc, auditPath } = mountWith({ devMode: { enabled: true } }, { settings })
  assert.deepEqual(auditLines(auditPath), [], 'mount 读到的值与当前一致 ⇒ 不写审计')

  // /chat（走宿主 execute 的同一路径：构造 invocation + await handler）
  const chat = await commands.run('chat')
  assert.equal(chat.result.kind, 'success')
  assert.equal(isDevMode(), false)
  let t = lastToggle()
  assert.equal(t.source, 'command')
  assert.equal(t.from, true)
  assert.equal(t.to, false)
  assert.equal(auditLines(auditPath).length, 1)

  // 持久化用的是宿主的 mutate(ns, ops, expectedRevision)，revision 来自 describe()
  assert.equal(settingsSvc.calls.length, 1, `mutate 应被调用一次，实际 ${settingsSvc.calls.length}`)
  assert.equal(settingsSvc.calls[0].ns, 'doubao-memory')
  assert.deepEqual(settingsSvc.calls[0].ops, [{ op: 'set', path: ['devMode', 'enabled'], value: false }])
  assert.equal(settingsSvc.calls[0].expectedRevision, 5, 'revision 应取自宿主 describe()')

  // /dev
  const dev = await commands.run('dev')
  assert.equal(dev.result.kind, 'success')
  assert.equal(isDevMode(), true)
  t = lastToggle()
  assert.equal(t.source, 'command')
  assert.equal(t.from, false)
  assert.equal(t.to, true)
  const lines = auditLines(auditPath)
  assert.equal(lines.length, 2)
  assert.equal(lines[1], `${t.at} | false->true | command`)
  assert.equal(settingsSvc.calls.at(-1).ops[0].value, true)

  setDevMode(false, 'test-teardown')
})

test('审计文件超 512KB ⇒ 轮转成 devmode-audit.log.1（与 log.js 同一套轮转）', () => {
  setDevMode(false, 'test-setup')
  const live = { devMode: { enabled: false } }
  const { handlers, auditPath } = mountWith(live)
  assert.deepEqual(auditLines(auditPath), [], 'mount 无变化不该写审计')

  // 模拟长期运行：先塞一个超 512KB 的审计文件
  writeFileSync(auditPath, `${'x'.repeat(513 * 1024)}\n`, 'utf8')
  live.devMode.enabled = true
  handlers['settings/document-updated']('doubao-memory')

  assert.ok(existsSync(`${auditPath}.1`), '超限后应轮转为 devmode-audit.log.1')
  assert.ok(readFileSync(`${auditPath}.1`, 'utf8').length > 512 * 1024, '轮转出去的是旧内容')
  const lines = auditLines(auditPath)
  assert.equal(lines.length, 1, `轮转后新文件只应保留本次审计行，实际：${JSON.stringify(lines)}`)
  assert.match(lines[0], /false->true \| ui$/)
})

test('setDevMode 不传 source ⇒ lastToggle.source = unknown', () => {
  setDevMode(false, 'test-setup')
  setDevMode(true)
  assert.equal(lastToggle().source, 'unknown')
  setDevMode(false, 'test-teardown')
})
