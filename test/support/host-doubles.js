/**
 * 测试用的「宿主形状」双打（host doubles）。
 *
 * 不是随手写的假对象：**形状/语义照着宿主源码抄**，因为本插件这两个服务
 * 曾经因为"形状猜错"出过真 bug（假 ctx 自带了宿主没有的 `configForms` ⇒ 假绿）：
 *
 *  - `commands`：`@deepseek-ai/dsh-commands/lib/index.js`
 *      `register(definition)` 校验 name / description / handler（:149-153），
 *      每个 command 靠 name 唯一（:89）。
 *      `execute()` 构造 `{ commandId, agent, rawInput, attachments, signal }`
 *      并 `await handler(invocation)`，再收 `{ kind, text }`（:379-394）。
 *  - `settings`：`@deepseek-ai/dsh-settings/lib/index.js`
 *      `describe(options?)` 返回 `[{ ns, revision, value, schema, ... }]`（:413）；
 *      `mutate(ns, ops, expectedRevision)`（:488 → write :501）：
 *        * ops 的 path 必须是 volatile 字段；
 *        * `expectedRevision === undefined` ⇒ **跳过**冲突检查（:511 只有
 *          `expected !== void 0` 才比对），传了且不匹配 ⇒ SettingsConflictError。
 *
 * ⚠️ 关键语义：`ctx.inject(deps, cb)` 的依赖是 **required**（cordis/lib/index.js:1672）——
 *    缺任一服务时**回调永不执行**。`makeHostCtx` 的 inject 忠实复现这一点，
 *    这样"插件又去注入宿主没有的服务"这类回归会被测试抓住，而不是被无条件 cb 掩盖。
 */

/**
 * @typedef {{ deps: string[], missing: string[], ran: boolean }} InjectRecord
 */

/**
 * 造一个最小宿主 ctx。
 *
 * @param {Record<string, any>} services - 宿主已就绪的服务（commands / settings / tools / ...）
 * @returns {{ctx: object, handlers: Record<string, Function>, effects: Function[],
 *            injections: InjectRecord[]}}
 */
export function makeHostCtx(services = {}) {
  /** @type {InjectRecord[]} */
  const injections = []
  const handlers = {}
  const effects = []
  /**
   * 每个事件的**全部**监听器（注册顺序）。真实 cordis 的 `ctx.on` 允许同一事件多个监听，
   * 且监听器随 fiber dispose **自动摘除**。旧双打用 `handlers[event] = handler` 单值覆盖，
   * 既掩盖"多监听"又无法断言"dispose 后监听摘干净"。P2.6 改为多监听 + fiber dispose。
   * @type {Map<string, Function[]>}
   */
  const listeners = new Map()

  const host = {
    ...services,
    /** cordis 的 `ctx.get(name, strict?)`：strict=false 时缺服务返回 undefined（我们统一给 fallback） */
    get(name, fallback) {
      return host[name] !== undefined ? host[name] : fallback
    },
    on(event, handler) {
      const arr = listeners.get(event) ?? []
      arr.push(handler)
      listeners.set(event, arr)
      // 向后兼容：`handlers[event]` 仍指向**最后注册**的监听器（旧测试直接调它）。
      handlers[event] = handler
      return () => {
        const cur = listeners.get(event)
        if (!cur) return
        const i = cur.indexOf(handler)
        if (i >= 0) cur.splice(i, 1)
        if (cur.length) handlers[event] = cur[cur.length - 1]
        else { listeners.delete(event); delete handlers[event] }
      }
    },
    // ★ 真实 cordis 语义（cordis/lib/index.js）：`effect(fn)` **立即执行 fn**，
    //   把 fn 的**返回值**当 disposer 存进 fiber 的 effect 表；dispose 时调用返回值。
    //   曾经这里写成"把 fn 推进数组，等 dispose 再执行 fn"（disposer 语义）——
    //   与宿主相反 ⇒ 既让"body 形式做清理"的错误写法（挂载即清理）永远看不到、
    //   也让正确写法（立即 setup + 返回清理）永远不执行 cleanup ⇒ 假绿。
    //   2026-11-28 审计+实测确认后改为真实语义。
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
      return () => {}
    },
    inject(deps, callback) {
      const list = Array.isArray(deps) ? deps : Object.keys(deps ?? {})
      const missing = list.filter((name) => host[name] === undefined)
      const record = { deps: list, missing, ran: false }
      injections.push(record)
      // ★ 复现 cordis required 语义：缺一个服务 ⇒ 回调永远不执行
      if (missing.length) return record
      record.ran = true
      callback(host)
      return record
    },
  }

  /**
   * 触发一个事件的**全部**监听器（注册顺序）。供 remount/能力探测测试用。
   * 复制数组再迭代，避免监听器在回调里增删导致漏调/重调。
   * @returns {any[]} 各监听器返回值
   */
  const emit = (event, ...args) => {
    const arr = [...(listeners.get(event) ?? [])]
    return arr.map((fn) => fn(...args))
  }

  /** 某事件当前监听器数量（断言"dispose 后监听摘干净"用）。 */
  const listenerCount = (event) => (listeners.get(event)?.length ?? 0)

  /**
   * 模拟 cordis **fiber dispose**：LIFO 执行 effect disposer，再摘除本 ctx 注册的全部监听。
   * 真实 cordis 里 `ctx.on` 的监听器随 fiber 生命周期自动清理；effect disposer 倒序跑。
   * 旧测试手动 `effects.splice(0).reverse()` 只跑 effect、不摘监听 —— 本方法补全后者，
   * 让"卸载 = 连接/定时器/监听/插槽订阅全关"可被断言。
   */
  const dispose = () => {
    for (const d of effects.splice(0).reverse()) {
      try { d() } catch { /* 清理失败不影响其余清理 */ }
    }
    listeners.clear()
    for (const key of Object.keys(handlers)) delete handlers[key]
  }

  return { ctx: host, handlers, effects, injections, listeners, emit, listenerCount, dispose }
}

/**
 * 宿主 commands 服务的双打（注册 + 按宿主 execute 的方式跑 handler）。
 *
 * @returns {{registry: object, entries: Map<string, object>, run: Function, registered: () => string[]}}
 */
export function makeCommandRegistry() {
  /** @type {Map<string, {name: string, description: string, handler: Function}>} */
  const entries = new Map()
  let seq = 0

  const registry = {
    /** 与宿主 normalizeDefinition 一致的最小校验（dsh-commands :149-153） */
    register(definition) {
      const name = definition?.name
      if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]*$/u.test(name)) {
        throw new TypeError(`command name "${String(name)}" must match /^[a-z][a-z0-9_-]*$/`)
      }
      if (typeof definition.description !== 'string' || definition.description.trim().length === 0) {
        throw new TypeError(`command "${name}" description must not be empty`)
      }
      if (typeof definition.handler !== 'function') {
        throw new TypeError(`command "${name}" handler must be a function`)
      }
      if (entries.has(name)) throw new Error(`command "${name}" is already registered`)
      entries.set(name, definition)
      return () => entries.delete(name)
    },
    list() {
      return [...entries.values()].map((d) => ({ name: d.name, description: d.description }))
    },
    find(name) {
      return entries.get(name)
    },
  }

  /** 模拟宿主 execute()：构造 invocation，await handler，返回 { commandId, result } */
  const run = async (name, rawInput = '') => {
    const definition = entries.get(name)
    if (!definition) return undefined
    seq += 1
    const commandId = `cmd-test-${seq}`
    const controller = new AbortController()
    const output = definition.handler({
      commandId,
      agent: {},
      rawInput,
      attachments: Object.freeze([]),
      signal: controller.signal,
    })
    return { commandId, result: Object.freeze(await output) }
  }

  return { registry, entries, run, registered: () => [...entries.keys()] }
}

/**
 * 宿主 settings 服务的双打：describe() + mutate(ns, ops, expectedRevision)。
 *
 * @param {object} [options]
 * @param {string} [options.ns='doubao-memory'] - profile 条目 id
 * @param {number} [options.revision=1] - describe() 报告的当前 revision
 * @param {object} [options.value] - 当前表单值
 * @param {boolean} [options.hideFromDescribe=false] - 模拟 describe 里没有本条目（如插件还没 active）
 * @param {Error|((call: object) => void)} [options.fail] - mutate 抛错 / 自定义行为
 */
export function makeSettings(options = {}) {
  const ns = options.ns ?? 'doubao-memory'
  let revision = options.revision ?? 1
  let value = options.value ?? { devMode: { enabled: false } }
  /** @type {{ns: string, ops: object[], expectedRevision?: number}[]} */
  const calls = []

  const settings = {
    calls,
    describe() {
      if (options.hideFromDescribe) return []
      return [{ ns, revision, applies: 'live', value, schema: {}, autoGenerate: true }]
    },
    async mutate(nsArg, ops, expectedRevision) {
      calls.push({ ns: nsArg, ops, expectedRevision })
      if (typeof options.fail === 'function') { options.fail({ ns: nsArg, ops, expectedRevision }); return true }
      if (options.fail) throw options.fail
      // 宿主 write() 的冲突检查：expected 为 undefined 时跳过（dsh-settings :511）
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        const err = new Error(
          `settings namespace "${nsArg}" changed since it was read (expected revision ${expectedRevision}, now ${revision})`,
        )
        err.name = 'SettingsConflictError'
        err.code = 'SETTINGS_CONFLICT'
        throw err
      }
      // 真的应用 ops（只支持本测试用到的 set），并把 revision 往前推
      for (const op of ops) {
        if (op?.op !== 'set') continue
        let node = value
        for (const key of op.path.slice(0, -1)) node = node[key] ??= {}
        node[op.path.at(-1)] = op.value
      }
      revision += 1
      return true
    },
  }

  return settings
}
