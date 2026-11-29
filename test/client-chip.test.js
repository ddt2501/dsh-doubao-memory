/**
 * dev 协调小标（任务 B）静态自测 —— 不依赖浏览器。
 *
 * 用假的 `window.__ModuleLoader__` + 假 React 加载 `lib/client.js`，验证：
 *   1. client 插件把条目注册到 `conversation.composer.dock`（list slot，须带 id）；
 *   2. 组件能读 configForms 快照里的 devMode：开=绿点/「开」、关=灰点/「关」、
 *      未就绪（loading/unavailable/抛错）=中性/「—」（**不冒充关**）；
 *   3. title 文案正确；
 *   4. 订阅了 form.subscribe ⇒ 配置变化会推到 setState（真实浏览器里即自动更新）。
 *
 * ⚠️ 这只证明**注册代码与状态来源正确**；槽位是否真的在浏览器里渲染出像素，
 *    需要真实客户端，本测试不覆盖。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(HERE, '..', 'lib', 'client.js')

/** 最小 React 桩：createElement 出普通对象，useState/useEffect 同步执行 */
const HOOKS = { updates: [], cleanups: [] }
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  useState(init) {
    const value = typeof init === 'function' ? init() : init
    const setter = (next) => {
      const computed = typeof next === 'function' ? next(value) : next
      HOOKS.updates.push(computed)
      return computed
    }
    return [value, setter]
  },
  useEffect(fn) {
    const cleanup = fn()
    if (typeof cleanup === 'function') HOOKS.cleanups.push(cleanup)
  },
  Fragment: Symbol('Fragment'),
}

// 先给全局 window 一个 ModuleLoader 桩，再动态 import 客户端模块
let spec = null
globalThis.window = {
  __ModuleLoader__: { load: (s) => { spec = s } },
}
await import(pathToFileURL(CLIENT_PATH).href + '?test=' + Date.now())

/** 假 ctx：捕获 slots.register，并暴露 form 订阅者 */
function makeCtx(snapshotRef) {
  const registered = []
  const injected = []
  const subscriptions = []
  const form = {
    getSnapshot: () => snapshotRef.current,
    subscribe: (fn) => { subscriptions.push(fn); return () => {} },
    mutate: async () => true,
  }
  const ctx = {
    configForms: { get: () => form },
    slots: {
      inject: (name, cb) => { injected.push(name); cb() },
      register: (opts, comp) => { registered.push({ opts, comp }); return () => {} },
    },
  }
  return { ctx, registered, injected, subscriptions, form }
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

function walk(node, visit) {
  if (node == null || typeof node !== 'object') return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

const chipOf = (registered) => registered.find((r) => r.opts.name === 'conversation.composer.dock')

test('client 加载成功，并把小标注册到 conversation.composer.dock（list slot 用 id）', () => {
  assert.ok(spec, 'window.__ModuleLoader__.load 应被调用')
  assert.equal(spec.id, 'dsh-doubao-memory')

  const plugin = spec.factory((id) => {
    if (id === 'react') return ReactStub
    throw new Error(`unexpected require: ${id}`)
  })
  assert.ok(Array.isArray(plugin.inject))
  assert.ok(plugin.inject.includes('slots'))
  assert.ok(plugin.inject.includes('configForms'))

  const snapshotRef = { current: { status: 'ready', value: { devMode: { enabled: true } } } }
  const { ctx, registered, injected } = makeCtx(snapshotRef)
  plugin.apply(ctx)

  assert.ok(injected.includes('conversation.composer.dock'), '应 inject 该槽位')
  const reg = chipOf(registered)
  assert.ok(reg, 'conversation.composer.dock 应有一条注册')
  assert.equal(reg.opts.id, 'doubao-devmode-chip')
  assert.equal(typeof reg.opts.order, 'number')
  assert.equal(typeof reg.comp, 'function')
})

test('开态：绿点 + 「dev 协调：开」+ 正确 title', () => {
  HOOKS.updates.length = 0
  HOOKS.cleanups.length = 0
  const snapshotRef = { current: { status: 'ready', value: { devMode: { enabled: true } } } }
  const { ctx, registered, subscriptions } = makeCtx(snapshotRef)
  spec.factory((id) => ReactStub).apply(ctx)
  const reg = chipOf(registered)

  const el = reg.comp({})
  assert.equal(el.props.title, 'dev 协调模式 · /dev 开 /chat 关')
  assert.equal(el.props['data-dev-mode'], 'on')
  assert.ok(textOf(el).includes('dev 协调：开'), `实际文案：${textOf(el)}`)

  const dots = []
  walk(el, (n) => {
    if (n.props?.style?.background) dots.push(n.props.style.background)
  })
  assert.ok(dots.some((c) => c.includes('--dsw-alias-state-success-primary')), '开态应用绿色 token')
  assert.ok(!dots.some((c) => c.includes('--dsw-alias-state-idle-primary')))
  assert.equal(subscriptions.length, 1, '应订阅 form 快照变化')

  // 清理函数可调用（卸载时取消订阅）
  for (const fn of HOOKS.cleanups) fn()
})

test('关态：灰点 + 「dev 协调：关」', () => {
  HOOKS.updates.length = 0
  HOOKS.cleanups.length = 0
  const snapshotRef = { current: { status: 'ready', value: { devMode: { enabled: false } } } }
  const { ctx, registered } = makeCtx(snapshotRef)
  spec.factory((id) => ReactStub).apply(ctx)
  const reg = chipOf(registered)

  const el = reg.comp({})
  assert.equal(el.props['data-dev-mode'], 'off')
  assert.ok(textOf(el).includes('dev 协调：关'), `实际文案：${textOf(el)}`)

  const dots = []
  walk(el, (n) => {
    if (n.props?.style?.background) dots.push(n.props.style.background)
  })
  assert.ok(dots.some((c) => c.includes('--dsw-alias-state-idle-primary')), '关态应用灰色 token')
})

test('未就绪（loading）⇒ 中性/未知，**不得**渲染成「关」（2026-11-25 修复）', () => {
  HOOKS.updates.length = 0
  HOOKS.cleanups.length = 0
  const snapshotRef = { current: { status: 'loading' } }
  const { ctx, registered } = makeCtx(snapshotRef)
  spec.factory((id) => ReactStub).apply(ctx)
  const el = chipOf(registered).comp({})

  assert.equal(el.props['data-dev-mode'], 'unknown')
  assert.ok(!textOf(el).includes('关'), `未就绪不该显示「关」，实际：${textOf(el)}`)
  assert.ok(textOf(el).includes('dev 协调：—'), `应显示未知文案，实际：${textOf(el)}`)
  assert.equal(el.props['aria-label'], 'dev 协调模式：状态未知')

  const dots = []
  walk(el, (n) => {
    if (n.props?.style?.background) dots.push(n.props.style.background)
  })
  assert.ok(!dots.some((c) => c.includes('--dsw-alias-state-idle-primary')), '未就绪不该用「关」的灰点')
  assert.ok(!dots.some((c) => c.includes('--dsw-alias-state-success-primary')), '未就绪不该用「开」的绿点')
  assert.ok(dots.some((c) => c.includes('--dsw-alias-label-secondary')), '未就绪应用中性色')
})

test('未就绪（unavailable / 抛错）同样是未知，不冒充关', () => {
  HOOKS.updates.length = 0
  HOOKS.cleanups.length = 0
  const snapshotRef = { current: { status: 'unavailable' } }
  const { ctx, registered } = makeCtx(snapshotRef)
  spec.factory((id) => ReactStub).apply(ctx)
  const un = chipOf(registered).comp({})
  assert.equal(un.props['data-dev-mode'], 'unknown')
  assert.ok(!textOf(un).includes('关'))

  // getSnapshot 自己抛错 ⇒ 也是未知，而不是 false
  const throwing = makeCtx({ current: null })
  throwing.form.getSnapshot = () => { throw new Error('boom') }
  spec.factory((id) => ReactStub).apply(throwing.ctx)
  const errEl = chipOf(throwing.registered).comp({})
  assert.equal(errEl.props['data-dev-mode'], 'unknown')
})

test('loading → ready 的订阅更新：未就绪不报「关」，就绪后显示真实值', () => {
  HOOKS.updates.length = 0
  HOOKS.cleanups.length = 0
  const snapshotRef = { current: { status: 'loading' } }
  const { ctx, registered, subscriptions } = makeCtx(snapshotRef)
  spec.factory((id) => ReactStub).apply(ctx)
  chipOf(registered).comp({})

  assert.equal(subscriptions.length, 1)
  snapshotRef.current = { status: 'ready', value: { devMode: { enabled: true } } }
  subscriptions[0]()
  assert.equal(HOOKS.updates.at(-1), true, '就绪后应推真实值 true')
})

test('配置快照变化 ⇒ 订阅回调把新值推给 setState（浏览器里即自动更新）', () => {
  HOOKS.updates.length = 0
  HOOKS.cleanups.length = 0
  const snapshotRef = { current: { status: 'ready', value: { devMode: { enabled: true } } } }
  const { ctx, registered, subscriptions } = makeCtx(snapshotRef)
  spec.factory((id) => ReactStub).apply(ctx)
  chipOf(registered).comp({})

  assert.equal(subscriptions.length, 1)
  snapshotRef.current = { status: 'ready', value: { devMode: { enabled: false } } }
  subscriptions[0]()   // form 广播变化

  // 最后推给 setState 的值应是布尔 false（关），而不是旧值
  assert.equal(HOOKS.updates.at(-1), false)
})
