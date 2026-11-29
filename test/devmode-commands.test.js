/**
 * /dev /chat 斜杠命令 —— **mount 级回归测试**（任务：命令是否真的注册）。
 *
 * 独立审计发现的真 bug：`lib/index.js` 的命令块原来写
 * `ctx.inject(['commands', 'configForms'], ...)`。`configForms` 是**纯客户端服务**，
 * 宿主只有 `commands` / `settings` / `settingsController` / `configEditor` / `config`。
 * cordis 的 inject 依赖是 required（缺一个 ⇒ 回调永不执行）⇒ 命令实际**没注册**，
 * 旧测试因为假 ctx 自带 `configForms` 而假绿。
 *
 * 本文件用 `test/support/host-doubles.js` 的**宿主形状**双打：
 *   - 只提供宿主真实服务（commands / settings / tools / systemPrompt / schedule），
 *     **刻意不提供 configForms**；
 *   - `inject` 复现 cordis 语义：缺依赖 ⇒ 回调不执行；
 *   - commands 双打按宿主 `execute()` 的方式构造 invocation 并 await handler；
 *   - settings 双打按宿主 `mutate(ns, ops, expectedRevision)` + `describe()` 的形状实现。
 *
 * 因此：只要插件再去注入宿主没有的服务，命令就不会注册，下面的测试会失败。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { isDevMode, setDevMode, lastToggle } from '../lib/devmode.js'
import { Config } from '../lib/config.js'
import { makeHostCtx, makeCommandRegistry, makeSettings } from './support/host-doubles.js'

/**
 * 挂载插件（宿主形状假 ctx）。
 *
 * @param {object} [cfg] 插件配置覆盖
 * @param {{settings?: object, withSettings?: boolean, commands?: object}} [opts]
 */
function mount(cfg = {}, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'devmode-commands-'))
  const commands = opts.commands ?? makeCommandRegistry()
  const settings = opts.withSettings === false
    ? undefined
    : (opts.settings ?? makeSettings({ revision: 3, value: { devMode: { enabled: false } } }))

  const services = {
    commands: commands.registry,
    ...(settings ? { settings } : {}),
    tools: { guard: () => () => {}, register: () => () => {} },
    systemPrompt: { section: (def) => def },
    schedule: {},
  }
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
    commands,
    settings,
    auditPath: join(dir, 'devmode-audit.log'),
    logPath: join(dir, 'doubao-memory.log'),
  }
}

const auditLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()) : [])
const stateLogEvents = (p) => (existsSync(p)
  ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).event)
  : [])

test('宿主只有 commands+settings（无 configForms）⇒ /dev /chat 仍然注册', () => {
  setDevMode(false, 'test-setup')
  const { commands, host } = mount()

  // ① 命令真的注册上了（不是"回调没跑但没报错"）
  assert.deepEqual(commands.registered().sort(), ['chat', 'dev'])

  // ② 注册请求的就是宿主真实服务 commands + settings，且注入回调真的执行了
  const cmdInject = host.injections.find((r) => r.deps.includes('commands'))
  assert.ok(cmdInject, '应存在请求 commands 的 inject')
  assert.deepEqual(cmdInject.deps, ['commands', 'settings'])
  assert.deepEqual(cmdInject.missing, [], 'commands/settings 都是宿主真实服务 ⇒ 不该缺')
  assert.equal(cmdInject.ran, true, '依赖齐全 ⇒ 回调必须执行（原来缺 configForms 时永不执行）')

  // ③ 整棵注入树里不再出现客户端服务 configForms
  const allDeps = host.injections.flatMap((r) => r.deps)
  assert.ok(!allDeps.includes('configForms'), `不应再注入客户端服务 configForms，实际：${JSON.stringify(allDeps)}`)

  // ④ 注册的命令本身符合宿主元数据校验（名称 ASCII、描述非空）
  for (const name of ['dev', 'chat']) {
    const def = commands.entries.get(name)
    assert.match(def.name, /^[a-z][a-z0-9_-]*$/u)
    assert.ok(def.description.trim().length > 0)
  }
})

test('/dev 触发 ⇒ isDevMode() 变 true + 审计 source=command + settings.mutate 持久化（revision 来自 describe）', async () => {
  setDevMode(false, 'test-setup')
  const settings = makeSettings({ revision: 3, value: { devMode: { enabled: false } } })
  const { commands, auditPath, settings: settingsSvc } = mount({ devMode: { enabled: false } }, { settings })
  assert.equal(isDevMode(), false)
  assert.deepEqual(auditLines(auditPath), [], 'mount 值没变 ⇒ 不写审计')

  const run = await commands.run('dev')
  assert.equal(run.result.kind, 'success')

  // 运行时态立即生效
  assert.equal(isDevMode(), true)
  // 审计落 source=command
  const t = lastToggle()
  assert.equal(t.source, 'command')
  assert.equal(t.from, false)
  assert.equal(t.to, true)
  const lines = auditLines(auditPath)
  assert.equal(lines.length, 1)
  assert.equal(lines[0], `${t.at} | false->true | command`)

  // 持久化走宿主 settings.mutate(ns, ops, expectedRevision)
  assert.equal(settingsSvc.calls.length, 1)
  const call = settingsSvc.calls[0]
  assert.equal(call.ns, 'doubao-memory')
  assert.deepEqual(call.ops, [{ op: 'set', path: ['devMode', 'enabled'], value: true }])
  assert.equal(call.expectedRevision, 3)

  setDevMode(false, 'test-teardown')
})

test('/chat 触发 ⇒ 运行时关 + 持久化 value=false；再去触发一次也不会崩', async () => {
  setDevMode(true, 'test-setup')
  const { commands, auditPath, settings } = mount({ devMode: { enabled: true } })
  assert.deepEqual(auditLines(auditPath), [])

  const run = await commands.run('chat')
  assert.equal(run.result.kind, 'success')
  assert.equal(isDevMode(), false)
  assert.equal(lastToggle().source, 'command')
  assert.equal(settings.calls.at(-1).ops[0].value, false)
  assert.equal(auditLines(auditPath).length, 1)

  // 再开一次（状态真变化）⇒ 第二条审计
  await commands.run('dev')
  assert.equal(isDevMode(), true)
  assert.equal(auditLines(auditPath).length, 2)

  setDevMode(false, 'test-teardown')
})

test('describe() 里找不到本条目 ⇒ mutate 的 expectedRevision 传 undefined（宿主允许，跳过冲突检查）', async () => {
  setDevMode(false, 'test-setup')
  const settings = makeSettings({ revision: 9, hideFromDescribe: true })
  const { commands } = mount({ devMode: { enabled: false } }, { settings })

  const run = await commands.run('dev')
  assert.equal(run.result.kind, 'success')
  assert.equal(isDevMode(), true)
  assert.equal(settings.calls.length, 1)
  assert.equal(settings.calls[0].expectedRevision, undefined, '拿不到 revision 时应传 undefined，而不是瞎编一个')
  assert.deepEqual(settings.calls[0].ops, [{ op: 'set', path: ['devMode', 'enabled'], value: true }])

  setDevMode(false, 'test-teardown')
})

test('持久化失败（settings.mutate 抛错）⇒ 命令仍 success、运行时态生效、审计照写、错误只进日志', async () => {
  setDevMode(false, 'test-setup')
  const settings = makeSettings({ fail: new Error('read-only profile patch') })
  const { commands, auditPath, logPath } = mount({ devMode: { enabled: false } }, { settings })

  const run = await commands.run('dev')
  assert.equal(run.result.kind, 'success', '持久化失败不该让 /dev 报错（运行时已生效）')
  assert.equal(isDevMode(), true)
  const lines = auditLines(auditPath)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /false->true \| command$/)
  assert.ok(stateLogEvents(logPath).includes('error'), '持久化失败应落日志（where=devmode-toggle-persist）')
  assert.equal(settings.calls.length, 1)

  setDevMode(false, 'test-teardown')
})

test('反证：宿主缺 settings ⇒ 注入回调不执行（cordis required 语义），命令不注册', () => {
  setDevMode(false, 'test-setup')
  const { commands, host } = mount({ devMode: { enabled: false } }, { withSettings: false })

  const cmdInject = host.injections.find((r) => r.deps.includes('commands'))
  assert.ok(cmdInject)
  assert.deepEqual(cmdInject.missing, ['settings'])
  assert.equal(cmdInject.ran, false, '缺 required 依赖 ⇒ 回调不得执行')
  assert.deepEqual(commands.registered(), [], '依赖不齐时命令不该注册（这正是原来 configForms 造成的症状）')

  setDevMode(false, 'test-teardown')
})

test('持久化路径 devMode.enabled 是 volatile ⇒ 宿主的 mutate 白名单校验会放行', () => {
  // 宿主 mutate→write 会做 `isVolatilePath(schema, path)` 校验（dsh-settings/lib/index.js:507）。
  // 这里按宿主同一套算法（schema.dict 逐层下钻 + node.meta.volatile）验证我们的路径合法；
  // 哪天有人把 devMode.enabled 的 .volatile() 去掉，/dev 持久化会被宿主拒绝 ⇒ 这条先红。
  const isVolatilePath = (node, path) => {
    if (node?.meta?.volatile) return true
    const [key, ...rest] = path
    const child = key === undefined ? undefined : node?.dict?.[key]
    return child !== undefined && isVolatilePath(child, rest)
  }
  // 宿主的 settings.schema(entry) 取的是插件 Config（`'toJSON' in schema`）
  assert.ok('toJSON' in Config, '插件导出的 Config 必须是 schemastery schema（宿主据此生成表单）')
  assert.equal(isVolatilePath(Config, ['devMode', 'enabled']), true)
  assert.equal(isVolatilePath(Config, ['devMode']), false, 'devMode 容器本身不是 volatile（只有字段是）')
})
