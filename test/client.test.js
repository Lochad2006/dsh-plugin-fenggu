/**
 * `client.js` 的单元测试：在 Node 里模拟 `window.__ModuleLoader__` 与最小 Cordis 上下文，
 * 验证 Client 半体注册的 locale / 图标 / 菜单，以及 resolve 与 run 的请求行为。
 *
 * 不依赖真实浏览器、不启动 HTTP 服务；`fetch` 由测试注入。
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

/** 捕获到的 bundle 定义。 */
let definition

globalThis.window = {
  __ModuleLoader__: {
    load(input) {
      definition = input
    },
  },
}
await import('../client.js')
delete globalThis.window

/**
 * 最小 React 假实现：记录 createElement 调用，并补齐设置页组件用到的 hooks。
 *
 * `useSyncExternalStore` 直接返回 `getSnapshot()`（不订阅），因为测试每次渲染都会
 * 重新调用组件函数；其余 hooks 按需返回稳定的占位值。
 */
const React = {
  createElement(type, props, ...children) {
    return { type, props, children }
  },
  useSyncExternalStore(_subscribe, getSnapshot) {
    return getSnapshot()
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useEffect() {},
  useMemo(factory) {
    return factory()
  },
  useCallback(callback) {
    return callback
  },
  useRef(initial) {
    return { current: initial }
  },
}

/**
 * 设置页测试用的默认配置值（与 Host Config 的 9 个 volatile 字段同构）。
 */
const DEFAULT_SETTINGS_VALUE = {
  enabled: true,
  dryRun: false,
  timeZone: 'Asia/Shanghai',
  peakWindows: [
    { weekdays: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' },
    { weekdays: [1, 2, 3, 4, 5], start: '14:00', end: '18:00' },
  ],
  holidays: ['2027-01-01', '2027-01-02'],
  pauseSubagents: true,
  pauseGoals: true,
  resumePrompt: '（峰谷调度）谷时已开始，请继续。',
  tickMs: 20000,
}

/**
 * 深拷贝 JSON 值（undefined 原样返回）。
 * @param {unknown} value - 待拷贝值。
 * @returns {unknown} 副本。
 */
function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * 构造 fake `ConfigForm`：初始快照 ready，`mutate` 记录 ops 并返回可配置结果。
 * @param {{snapshot?: object, mutateResult?: boolean | Function, mutateError?: Error}} [overrides] - 覆盖项。
 * @returns {object} fake form。
 */
function makeForm(overrides = {}) {
  const form = {
    snapshot: {
      status: 'ready',
      value: cloneJson(DEFAULT_SETTINGS_VALUE),
      base: cloneJson(DEFAULT_SETTINGS_VALUE),
      user: {},
      revision: 1,
      writable: true,
    },
    mutations: [],
    mutateResult: true,
    mutateError: undefined,
    onMutate: undefined,
    listeners: new Set(),
    getSnapshot() {
      return form.snapshot
    },
    subscribe(listener) {
      form.listeners.add(listener)
      return () => form.listeners.delete(listener)
    },
    async mutate(ops, expectedRevision) {
      form.mutations.push({ ops: cloneJson(ops), expectedRevision })
      if (form.mutateError !== undefined) throw form.mutateError
      const result = typeof form.mutateResult === 'function' ? form.mutateResult(ops) : form.mutateResult
      // 模拟 Host 在 mutate resolve 前把接受的值折回镜像（并通知订阅者）。
      if (typeof form.onMutate === 'function') form.onMutate(ops, form)
      return result
    },
    async set(field, value) {
      return form.mutate([{ op: 'set', path: [field], value }])
    },
    async unset(field) {
      return form.mutate([{ op: 'unset', path: [field] }])
    },
    publish(next) {
      form.snapshot = { ...form.snapshot, ...next }
      for (const listener of Array.from(form.listeners)) listener()
    },
  }
  if (overrides.snapshot !== undefined) {
    form.snapshot = { ...form.snapshot, ...cloneJson(overrides.snapshot) }
  }
  if (overrides.mutateResult !== undefined) form.mutateResult = overrides.mutateResult
  if (overrides.mutateError !== undefined) form.mutateError = overrides.mutateError
  if (overrides.onMutate !== undefined) form.onMutate = overrides.onMutate
  return form
}

/**
 * 构造最小 Cordis Client 上下文，记录注册项。
 * @returns {{ctx: object, state: object}} fake 上下文与记录。
 */
function makeCtx(options = {}) {
  const state = {
    locale: undefined,
    slots: [],
    menus: [],
    toasts: [],
    disposers: [],
    sections: [],
    icons: [],
    injects: [],
    injectDisposers: [],
    slotInjects: [],
    whileServed: [],
    forms: {},
  }
  const form = makeForm(options.form)
  state.forms.fenggu = form
  /**
   * 记录注册项并返回可撤销的 disposer，用于验证插件卸载时全部副作用都被撤销。
   * @param {object[]} list - 记录数组。
   * @param {object} entry - 注册项。
   * @returns {() => void} 从记录数组移除该项。
   */
  function track(list, entry) {
    list.push(entry)
    return () => {
      const at = list.indexOf(entry)
      if (at !== -1) list.splice(at, 1)
    }
  }
  const slots = {
    inject(owner, callback) {
      const isSettings = owner === 'settings.section' || owner === 'settings.section.icon'
      const entry = { owner }
      const untrack = track(isSettings ? state.slotInjects : state.slots, entry)
      const disposeRegistration = callback()
      return () => {
        untrack()
        if (typeof disposeRegistration === 'function') disposeRegistration()
      }
    },
    register(registerOptions, component) {
      const list = registerOptions?.name === 'settings.section'
        ? state.sections
        : registerOptions?.name === 'settings.section.icon'
          ? state.icons
          : state.slots
      return track(list, { options: registerOptions, component })
    },
  }
  const configForms = {
    get(id) {
      return state.forms[id]
    },
    whileServed(namespaces, register) {
      state.whileServed.push({ namespaces: Array.from(namespaces) })
      const dispose = register(new Set(namespaces))
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  const ctx = {
    effect(callback) {
      const dispose = callback()
      const finalDispose = typeof dispose === 'function' ? dispose : () => {}
      state.disposers.push(finalDispose)
      return finalDispose
    },
    locale: {
      register(namespace, dict) {
        const entry = { namespace, dict }
        state.locale = entry
        return () => { if (state.locale === entry) state.locale = undefined }
      },
      bind() {
        return (key) => {
          const dict = state.locale?.dict?.zh ?? {}
          return typeof dict[key] === 'string' ? dict[key] : key
        }
      },
    },
    slots,
    configForms,
    contextMenus: {
      register(contribution) {
        return track(state.menus, contribution)
      },
      notify(text, success) {
        state.toasts.push({ text, success })
      },
    },
    inject(deps, callback) {
      state.injects.push({ deps: Array.from(deps) })
      if (options.injectChild === false) return () => {}
      const childDisposers = []
      const child = {
        slots,
        configForms,
        effect(effectCallback) {
          const dispose = effectCallback()
          const finalDispose = typeof dispose === 'function' ? dispose : () => {}
          childDisposers.push(finalDispose)
          return finalDispose
        },
      }
      callback(child)
      const dispose = () => {
        for (const childDispose of childDisposers.splice(0).reverse()) childDispose()
      }
      state.injectDisposers.push(dispose)
      return dispose
    },
  }
  return { ctx, state }
}

/** 测试用进程内令牌。 */
const TEST_TOKEN = 'test-token-4f7a2c9e'

/**
 * 模拟 Host 把令牌注入首页（`window.__DSH_FENGGU__`）。
 * @param {string} token - 注入的令牌。
 * @returns {() => void} 还原 `window` 的清理函数。
 */
function installToken(token = TEST_TOKEN) {
  const previous = globalThis.window
  globalThis.window = { ...(previous ?? {}), __DSH_FENGGU__: { token } }
  return () => {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
}

/**
 * 把 bundle 工厂实例化成插件对象。
 * @returns {object} 插件对象（inject + apply）。
 */
function makePlugin() {
  const plugin = definition.factory((name) => {
    if (name === 'react') return React
    throw new Error(`client bundle 不应 require ${name}`)
  })
  return plugin
}

/**
 * 构造 fake fetch 响应。
 * @param {number} status - HTTP 状态码。
 * @param {unknown} payload - JSON 载荷。
 * @returns {object} 最小 Response。
 */
function fakeResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload },
  }
}

/**
 * 安装一个按顺序返回响应的 fetch mock，并记录每次调用。
 * @param {Array<object>} responses - 依次返回的 Response。
 * @returns {object[]} 调用记录。
 */
function installFetch(responses) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    const next = responses.shift()
    if (next instanceof Error) throw next
    return next
  }
  return calls
}

/** 一份正常的状态载荷。 */
function statePayload(overrides = {}) {
  return {
    ok: true,
    sessionId: 's1',
    marked: false,
    managed: false,
    pauseMarked: false,
    phase: 'off',
    enabled: true,
    dryRun: false,
    nextLocal: '2026-12-10 09:00',
    text: '峰谷调度：已启用',
    ...overrides,
  }
}

test('client bundle：id 为包名，工厂只 require react', () => {
  assert.equal(definition.id, 'dsh-plugin-fenggu')
  assert.equal(typeof definition.factory, 'function')
  const plugin = makePlugin()
  assert.deepEqual(plugin.inject, ['contextMenus', 'slots', 'locale'])
  assert.equal(typeof plugin.apply, 'function')
})

test('client apply：注册 zh/en 双语字典、半月图标与 session 菜单项', () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)

  // locale：基线语言齐全，所有 key 都在两种语言里出现。
  assert.equal(state.locale.namespace, 'fenggu')
  assert.deepEqual(Object.keys(state.locale.dict).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(state.locale.dict.zh).sort(), Object.keys(state.locale.dict.en).sort())
  for (const key of ['menu.add', 'menu.remove', 'menu.pausedSuffix', 'menu.unavailable', 'toast.added', 'toast.removed', 'failure']) {
    assert.equal(typeof state.locale.dict.zh[key], 'string', `zh 缺少 ${key}`)
    assert.equal(typeof state.locale.dict.en[key], 'string', `en 缺少 ${key}`)
  }

  // 图标：contextMenu.icon keyed 槽位，16×16 currentColor，aria-hidden。
  const iconEntry = state.slots.find((entry) => entry.options?.name === 'contextMenu.icon')
  assert.equal(iconEntry.options.key, 'fenggu.moon')
  const icon = iconEntry.component()
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.viewBox, '0 0 16 16')
  assert.equal(icon.props.width, 16)
  assert.equal(icon.props.height, 16)
  assert.equal(icon.props.fill, 'currentColor')
  assert.equal(icon.props['aria-hidden'], true)

  // 菜单：session 目标、order 500、resolve 存在。
  assert.equal(state.menus.length, 1)
  assert.equal(state.menus[0].id, 'fenggu.schedule')
  assert.equal(state.menus[0].target, 'session')
  assert.equal(state.menus[0].order, 500)
  assert.equal(typeof state.menus[0].resolve, 'function')
})

test('resolve：未标记 → 「加入谷时调度」，GET 带客户端头与令牌', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const restoreToken = installToken()
  const calls = installFetch([fakeResponse(200, statePayload())])
  try {
    const actions = await state.menus[0].resolve({ sessionId: 's1', displayTitle: '会话一' }, new AbortController().signal)
    assert.equal(actions.length, 1)
    assert.equal(actions[0].id, 'fenggu.mark')
    assert.equal(actions[0].label, '加入谷时调度')
    assert.deepEqual(actions[0].icon, { key: 'fenggu.moon' })
    assert.equal(actions[0].failureLabel, '操作失败：请确认峰谷调度插件已启用')
    assert.equal(typeof actions[0].run, 'function')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/fenggu/state?sessionId=s1')
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.headers['x-fenggu-client'], '1')
    assert.equal(calls[0].init.headers['x-fenggu-token'], TEST_TOKEN)
    assert.equal(calls[0].init.cache, 'no-store')
    assert.equal(calls[0].init.credentials, 'same-origin')
  } finally {
    restoreToken()
    delete globalThis.fetch
  }
})

test('resolve：已标记且峰时暂停中 → 「移出谷时调度（峰时暂停中）」', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const restoreToken = installToken()
  installFetch([fakeResponse(200, statePayload({ marked: true, managed: true, pauseMarked: true }))])
  try {
    const actions = await state.menus[0].resolve({ sessionId: 's1', displayTitle: '会话一' })
    assert.equal(actions[0].id, 'fenggu.unmark')
    assert.equal(actions[0].label, '移出谷时调度（峰时暂停中）')
  } finally {
    restoreToken()
    delete globalThis.fetch
  }
})

test('resolve：fetch 非 2xx / 非法 JSON / 抛错 → 禁用占位项，不静默隐藏', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const restoreToken = installToken()

  try {
    for (const bad of [
      fakeResponse(500, { ok: false }),
      fakeResponse(403, { ok: false }),
      { ok: true, status: 200, json: async () => { throw new Error('bad json') } },
      new Error('network down'),
    ]) {
      installFetch([bad])
      const actions = await state.menus[0].resolve({ sessionId: 's1', displayTitle: '会话一' })
      assert.equal(actions.length, 1)
      assert.equal(actions[0].id, 'fenggu.unavailable')
      assert.equal(actions[0].label, '谷时调度不可用（Host 未响应）')
      assert.equal(actions[0].disabled, true)
      assert.equal(actions[0].run, undefined)
    }
  } finally {
    restoreToken()
    delete globalThis.fetch
  }
})

test('resolve：响应 sessionId 不匹配 → 禁用占位项', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const restoreToken = installToken()
  installFetch([fakeResponse(200, statePayload({ sessionId: 'other' }))])
  try {
    const actions = await state.menus[0].resolve({ sessionId: 's1', displayTitle: '会话一' })
    assert.equal(actions[0].id, 'fenggu.unavailable')
  } finally {
    restoreToken()
    delete globalThis.fetch
  }
})

test('resolve：缺 sessionId → 空数组，且不发请求', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const calls = installFetch([])
  try {
    assert.deepEqual(await state.menus[0].resolve({ displayTitle: '无 ID' }), [])
    assert.deepEqual(await state.menus[0].resolve(undefined), [])
    assert.equal(calls.length, 0)
  } finally {
    delete globalThis.fetch
  }
})

test('run：POST marked=!旧状态，成功后 notify 已加入', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const restoreToken = installToken()
  const calls = installFetch([
    fakeResponse(200, statePayload({ marked: false })),
    fakeResponse(200, statePayload({ marked: true })),
  ])
  try {
    const actions = await state.menus[0].resolve({ sessionId: 's1', displayTitle: '会话一' })
    await actions[0].run()
    assert.equal(calls.length, 2)
    assert.equal(calls[1].url, '/fenggu/mark')
    assert.equal(calls[1].init.method, 'POST')
    assert.equal(calls[1].init.headers['x-fenggu-client'], '1')
    assert.equal(calls[1].init.headers['x-fenggu-token'], TEST_TOKEN)
    assert.equal(calls[1].init.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(calls[1].init.body), { sessionId: 's1', marked: true })
    assert.deepEqual(state.toasts, [{ text: '已加入谷时调度：峰时自动暂停，谷时自动恢复', success: true }])
  } finally {
    restoreToken()
    delete globalThis.fetch
  }
})

test('run：移除标记成功后 notify 已移出', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const restoreToken = installToken()
  installFetch([
    fakeResponse(200, statePayload({ marked: true })),
    fakeResponse(200, statePayload({ marked: false })),
  ])
  try {
    const actions = await state.menus[0].resolve({ sessionId: 's1', displayTitle: '会话一' })
    await actions[0].run()
    assert.deepEqual(state.toasts, [{ text: '已移出谷时调度', success: true }])
  } finally {
    restoreToken()
    delete globalThis.fetch
  }
})

test('run：非 2xx 或状态异常 → 抛错（交给 failureLabel）', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const restoreToken = installToken()
  try {
    for (const bad of [fakeResponse(500, { ok: false }), fakeResponse(403, { ok: false }), fakeResponse(200, statePayload({ marked: false }))]) {
      installFetch([fakeResponse(200, statePayload({ marked: false })), bad])
      const actions = await state.menus[0].resolve({ sessionId: 's1', displayTitle: '会话一' })
      await assert.rejects(() => actions[0].run())
    }
  } finally {
    restoreToken()
    delete globalThis.fetch
  }
})

test('resolve：读不到注入令牌 → 返回 []（菜单项隐藏），且不发请求', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const calls = installFetch([])
  const previous = globalThis.window
  globalThis.window = {}
  try {
    assert.deepEqual(await state.menus[0].resolve({ sessionId: 's1', displayTitle: '会话一' }), [])
    assert.equal(calls.length, 0)
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
    delete globalThis.fetch
  }
})

test('resolve：window 不存在（Desktop file:// 无注入）→ 返回 [] 且不抛', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const calls = installFetch([])
  delete globalThis.window
  try {
    assert.deepEqual(await state.menus[0].resolve({ sessionId: 's1' }), [])
    assert.equal(calls.length, 0)
  } finally {
    delete globalThis.fetch
  }
})

test('resolve：令牌为空字符串同样隐藏菜单项', async () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  const calls = installFetch([])
  const restoreToken = installToken('')
  try {
    assert.deepEqual(await state.menus[0].resolve({ sessionId: 's1' }), [])
    assert.equal(calls.length, 0)
  } finally {
    restoreToken()
    delete globalThis.fetch
  }
})

test('卸载：调用全部 disposer 后 locale、图标、菜单全部撤销', () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)

  assert.equal(state.disposers.length, 3, 'locale / 图标 / 菜单各注册一个 effect')
  assert.equal(state.locale.namespace, 'fenggu')
  assert.equal(state.slots.filter((entry) => entry.options?.name === 'contextMenu.icon').length, 1)
  assert.equal(state.menus.length, 1)

  // 与 Cordis 一致：逆序撤销。
  for (const dispose of state.disposers.splice(0).reverse()) dispose()

  assert.equal(state.locale, undefined, 'locale 字典应被撤销')
  assert.deepEqual(state.slots, [], '图标槽位注册应被撤销')
  assert.deepEqual(state.menus, [], '菜单项应被撤销')
})

// ---------------------------------------------------------------------------
// Settings 页
// ---------------------------------------------------------------------------

/**
 * 启动插件并取回 fake form。
 * @param {object} [options] - 传给 `makeCtx` 的选项。
 * @returns {{plugin: object, ctx: object, state: object, form: object}} 启动结果。
 */
function bootPlugin(options = {}) {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx(options)
  plugin.apply(ctx)
  return { plugin, ctx, state, form: state.forms.fenggu }
}

/**
 * 递归收集 React 元素节点。
 * @param {unknown} node - 渲染树。
 * @param {object[]} [results] - 累加结果。
 * @returns {object[]} 元素节点。
 */
function collectElements(node, results = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return results
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, results)
    return results
  }
  if (typeof node !== 'object') return results
  results.push(node)
  for (const child of node.children ?? []) collectElements(child, results)
  return results
}

/**
 * 按谓词筛选渲染树里的元素节点。
 * @param {unknown} tree - 渲染树。
 * @param {(node: object) => boolean} predicate - 谓词。
 * @returns {object[]} 命中节点。
 */
function nodesWhere(tree, predicate) {
  return collectElements(tree).filter((node) => typeof node.type === 'string' && predicate(node))
}

/**
 * 拼接渲染树里的全部文本。
 * @param {unknown} node - 渲染树。
 * @returns {string} 文本。
 */
function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children ?? [])
}

/**
 * 渲染设置页。
 * @param {object} state - fake 上下文状态。
 * @param {object} [extraProps] - 追加的 props。
 * @returns {object} React 元素树。
 */
function renderSettings(state, extraProps = {}) {
  const section = state.sections.find((entry) => entry.options?.name === 'settings.section')
  assert.ok(section, 'settings.section 应已注册')
  const t = (key) => state.locale?.dict?.zh?.[key] ?? key
  return section.component({ close() {}, t, ...extraProps })
}

/**
 * 点击某个动作按钮并返回其返回值（save 返回 Promise）。
 * @param {object} state - fake 上下文状态。
 * @param {string} action - `data-action`。
 * @param {number} [index] - 可选的 `data-index`。
 * @returns {unknown} 事件处理器返回值。
 */
function clickAction(state, action, index) {
  const tree = renderSettings(state)
  const node = nodesWhere(tree, (element) => element.props?.['data-action'] === action
    && (index === undefined || element.props?.['data-index'] === index))[0]
  assert.ok(node, `找不到动作 ${action}`)
  return node.props.onClick()
}

/**
 * 点击布尔开关。
 * @param {object} state - fake 上下文状态。
 * @param {string} field - 字段名。
 * @returns {void}
 */
function clickSwitch(state, field) {
  const tree = renderSettings(state)
  const node = nodesWhere(tree, (element) => element.props?.role === 'switch' && element.props?.['data-field'] === field)[0]
  assert.ok(node, `找不到开关 ${field}`)
  node.props.onClick()
}

/**
 * 修改输入框的值。
 * @param {object} state - fake 上下文状态。
 * @param {string} id - 输入框 id。
 * @param {string} value - 新值。
 * @returns {void}
 */
function setInput(state, id, value) {
  const tree = renderSettings(state)
  const node = nodesWhere(tree, (element) => element.props?.id === id)[0]
  assert.ok(node, `找不到输入 ${id}`)
  node.props.onChange({ target: { value } })
}

/**
 * 切换某个窗口里的一个星期。
 * @param {object} state - fake 上下文状态。
 * @param {number} windowIndex - 窗口下标。
 * @param {number} day - 星期编号。
 * @returns {void}
 */
function toggleDay(state, windowIndex, day) {
  const tree = renderSettings(state)
  const id = `fg-settings-window-${windowIndex}-day-${day}`
  const node = nodesWhere(tree, (element) => element.props?.id === id)[0]
  assert.ok(node, `找不到星期 ${id}`)
  node.props.onChange()
}

/**
 * 点击某个字段的「恢复默认」按钮。
 * @param {object} state - fake 上下文状态。
 * @param {string} field - 字段名。
 * @returns {void}
 */
function clickReset(state, field) {
  const tree = renderSettings(state)
  const node = nodesWhere(tree, (element) => element.props?.['data-action'] === 'reset'
    && element.props?.['data-field'] === field)[0]
  assert.ok(node, `找不到恢复默认按钮 ${field}`)
  node.props.onClick()
}

test('settings 注册：可选注入 configForms，注册 settings.section 与图标，卸载后撤销', () => {
  const { state, form } = bootPlugin()

  assert.equal(state.injects.length, 1)
  assert.deepEqual(state.injects[0].deps, ['configForms'])
  assert.deepEqual(state.whileServed.map((entry) => entry.namespaces), [['fenggu']])
  assert.deepEqual(state.slotInjects.map((entry) => entry.owner), ['settings.section', 'settings.section.icon'])

  assert.equal(state.sections.length, 1)
  const section = state.sections[0]
  assert.equal(section.options.name, 'settings.section')
  assert.equal(section.options.id, 'fenggu')
  assert.equal(section.options.order, 65)
  assert.equal(section.options.locale, 'fenggu')
  assert.equal(section.options.label(), '峰谷调度')

  assert.equal(state.icons.length, 1)
  assert.equal(state.icons[0].options.name, 'settings.section.icon')
  assert.equal(state.icons[0].options.id, 'fenggu')
  const iconElement = state.icons[0].component({ size: 16, active: true })
  const icon = iconElement.type(iconElement.props)
  assert.equal(icon.props.width, 16)
  assert.equal(icon.props.height, 16)

  assert.equal(form.listeners.size, 1)
  for (const dispose of state.injectDisposers.splice(0)) dispose()
  assert.deepEqual(state.sections, [])
  assert.deepEqual(state.icons, [])
  assert.equal(form.listeners.size, 0, '控制器应取消表单订阅')
})

test('settings：没有 configForms 时菜单与图标照常，设置页不注册', () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx({ injectChild: false })
  assert.doesNotThrow(() => plugin.apply(ctx))

  assert.equal(state.injects.length, 1)
  assert.equal(state.menus.length, 1)
  assert.equal(state.slots.filter((entry) => entry.options?.name === 'contextMenu.icon').length, 1)
  assert.deepEqual(state.sections, [])
  assert.deepEqual(state.icons, [])
})

test('settings：老环境没有 ctx.inject 时 apply 不抛错且菜单正常', () => {
  const plugin = makePlugin()
  const { ctx, state } = makeCtx()
  delete ctx.inject
  assert.doesNotThrow(() => plugin.apply(ctx))
  assert.equal(state.menus.length, 1)
  assert.deepEqual(state.sections, [])
})

test('settings 页面：9 个字段、4 个开关、输入控件与保存按钮都渲染出来', () => {
  const { state } = bootPlugin()
  const tree = renderSettings(state)

  assert.equal(nodesWhere(tree, (node) => node.props?.role === 'switch').length, 4)
  assert.equal(nodesWhere(tree, (node) => node.props?.id === 'fg-settings-timeZone').length, 1)
  assert.equal(nodesWhere(tree, (node) => node.props?.id === 'fg-settings-tickMs').length, 1)
  assert.equal(nodesWhere(tree, (node) => node.props?.id === 'fg-settings-resumePrompt').length, 1)
  assert.equal(nodesWhere(tree, (node) => node.props?.['data-action'] === 'add-window').length, 1)
  assert.equal(nodesWhere(tree, (node) => node.props?.['data-action'] === 'add-holiday').length, 1)
  assert.equal(nodesWhere(tree, (node) => node.props?.['data-action'] === 'save').length, 1)

  const text = textOf(tree)
  for (const field of ['enabled', 'dryRun', 'pauseSubagents', 'pauseGoals', 'timeZone', 'tickMs', 'peakWindows', 'holidays', 'resumePrompt']) {
    const label = state.locale.dict.zh[`settings.${field}`]
    assert.ok(text.includes(label), `页面应显示 ${field} 的标签（${label}）`)
  }
  assert.equal(nodesWhere(tree, (node) => node.props?.['data-field'] === 'peakWindows' && node.props?.['data-index'] === 0).length > 0, true)
  assert.equal(nodesWhere(tree, (node) => node.props?.['data-field'] === 'holidays' && node.props?.['data-index'] === 0).length > 0, true)
  assert.equal(nodesWhere(tree, (node) => node.type === 'textarea').length, 1)
})

test('settings 保存：只提交变化字段，数组整值、数字、星期排序、日期去重', async () => {
  const { state, form } = bootPlugin()

  clickSwitch(state, 'enabled')
  setInput(state, 'fg-settings-timeZone', 'UTC')
  setInput(state, 'fg-settings-tickMs', '30000')
  await clickAction(state, 'add-window')
  toggleDay(state, 2, 3)
  toggleDay(state, 2, 7)
  await clickAction(state, 'add-holiday')
  setInput(state, 'fg-settings-holiday-2', '2027-12-25')
  await clickAction(state, 'add-holiday')
  setInput(state, 'fg-settings-holiday-3', '2027-12-25')
  await clickAction(state, 'save')

  assert.equal(form.mutations.length, 1, '一次保存只应提交一次 mutate')
  const ops = form.mutations[0].ops
  assert.equal(ops.length, 5, `应只有 5 个变化字段，实际 ${JSON.stringify(ops)}`)
  const byField = Object.fromEntries(ops.map((op) => [op.path[0], op]))
  assert.deepEqual(byField.enabled, { op: 'set', path: ['enabled'], value: false })
  assert.deepEqual(byField.timeZone, { op: 'set', path: ['timeZone'], value: 'UTC' })
  assert.deepEqual(byField.tickMs, { op: 'set', path: ['tickMs'], value: 30000 })
  assert.deepEqual(byField.peakWindows.value[2], { weekdays: [1, 2, 4, 5, 7], start: '09:00', end: '12:00' })
  assert.deepEqual(byField.holidays.value, ['2027-01-01', '2027-01-02', '2027-12-25'])
  assert.ok(!('dryRun' in byField), '未变化的字段不应提交')
})

test('settings 校验：非法时区 / tickMs / 窗口时间 / 日期阻止提交并显示错误', async () => {
  const { state, form } = bootPlugin()

  setInput(state, 'fg-settings-timeZone', 'Not/AZone')
  setInput(state, 'fg-settings-tickMs', '0')
  setInput(state, 'fg-settings-window-0-start', '25:00')
  setInput(state, 'fg-settings-holiday-0', '2027-02-30')
  await clickAction(state, 'save')

  assert.equal(form.mutations.length, 0, '校验失败时不应调用 mutate')
  const tree = renderSettings(state)
  const text = textOf(tree)
  for (const key of ['settings.invalidTimeZone', 'settings.invalidTickMs', 'settings.invalidTime', 'settings.invalidDate']) {
    assert.ok(text.includes(state.locale.dict.zh[key]), `页面应显示 ${key}`)
  }
  assert.ok(nodesWhere(tree, (node) => node.props?.role === 'alert').length >= 4)
  const save = nodesWhere(tree, (node) => node.props?.['data-action'] === 'save')[0]
  assert.equal(save.props.disabled, true, '有校验错误时保存按钮应禁用')
})

test('settings 已覆盖：user 含 tickMs 时显示徽标，恢复默认后保存发 unset', async () => {
  const { state, form } = bootPlugin({
    form: {
      snapshot: {
        user: { tickMs: 30000 },
        value: { ...DEFAULT_SETTINGS_VALUE, tickMs: 30000 },
      },
    },
  })

  const tree = renderSettings(state)
  assert.ok(textOf(tree).includes('已覆盖'), '已覆盖字段应显示徽标')
  clickReset(state, 'tickMs')
  await clickAction(state, 'save')

  assert.equal(form.mutations.length, 1)
  assert.deepEqual(form.mutations[0].ops, [{ op: 'unset', path: ['tickMs'] }])
})

test('settings 保存失败：显示 saveFailed 文案且草稿保留', async () => {
  const { state, form } = bootPlugin({ form: { mutateResult: false } })

  setInput(state, 'fg-settings-tickMs', '25000')
  await clickAction(state, 'save')

  assert.equal(form.mutations.length, 1)
  const tree = renderSettings(state)
  assert.ok(textOf(tree).includes(state.locale.dict.zh['settings.saveFailed']))
  const input = nodesWhere(tree, (node) => node.props?.id === 'fg-settings-tickMs')[0]
  assert.equal(input.props.value, '25000', '保存失败后草稿应保留')
})

test('settings 只读：writable=false 时输入与按钮 disabled 且显示 readOnly', () => {
  const { state } = bootPlugin({ form: { snapshot: { writable: false } } })
  const tree = renderSettings(state)

  const switches = nodesWhere(tree, (node) => node.props?.role === 'switch')
  assert.equal(switches.length, 4)
  for (const node of switches) assert.equal(node.props.disabled, true, '只读时开关应禁用')
  const inputs = nodesWhere(tree, (node) => node.type === 'input' || node.type === 'textarea')
  assert.ok(inputs.length > 0)
  for (const node of inputs) assert.equal(node.props.disabled, true, `只读时 ${node.props?.id ?? node.type} 应禁用`)
  const save = nodesWhere(tree, (node) => node.props?.['data-action'] === 'save')[0]
  assert.equal(save.props.disabled, true, '只读时保存按钮应禁用')
  assert.ok(textOf(tree).includes(state.locale.dict.zh['settings.readOnly']))
})

test('settings 字典：zh/en 键集合一致，设置页全部键齐全且英文为首字母大写', () => {
  const { state } = bootPlugin()
  const zh = state.locale.dict.zh
  const en = state.locale.dict.en
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())

  const required = [
    'settings.title', 'settings.description', 'settings.groupSchedule', 'settings.groupTime',
    'settings.groupWindows', 'settings.groupHolidays', 'settings.groupResume',
    'settings.enabled', 'settings.enabledHint', 'settings.dryRun', 'settings.dryRunHint',
    'settings.pauseSubagents', 'settings.pauseSubagentsHint', 'settings.pauseGoals', 'settings.pauseGoalsHint',
    'settings.timeZone', 'settings.timeZoneHint', 'settings.tickMs', 'settings.tickMsHint',
    'settings.peakWindows', 'settings.peakWindowsHint', 'settings.weekdays', 'settings.start', 'settings.end',
    'settings.addWindow', 'settings.removeWindow', 'settings.crossMidnightHint',
    'settings.holidays', 'settings.holidaysHint', 'settings.addHoliday', 'settings.removeHoliday',
    'settings.resumePrompt', 'settings.resumePromptHint',
    'settings.overridden', 'settings.resetField', 'settings.resetAll', 'settings.save', 'settings.saving',
    'settings.saved', 'settings.saveFailed', 'settings.discard', 'settings.dirtyHint', 'settings.loading',
    'settings.readOnly', 'settings.unavailable',
    'settings.invalidTimeZone', 'settings.invalidTickMs', 'settings.invalidTime', 'settings.invalidWeekdays',
    'settings.invalidWindowRange', 'settings.invalidDate', 'settings.emptyResumePrompt',
  ]
  for (const key of required) {
    assert.equal(typeof zh[key], 'string', `zh 缺少 ${key}`)
    assert.equal(typeof en[key], 'string', `en 缺少 ${key}`)
    assert.ok(zh[key].length > 0, `zh.${key} 不能为空`)
    assert.ok(en[key].length > 0, `en.${key} 不能为空`)
  }
  for (const key of Object.keys(en)) {
    if (!key.startsWith('settings.')) continue
    assert.match(en[key], /^[A-Z0-9]/u, `${key} 的英文应为 sentence case：${en[key]}`)
  }
  assert.equal('settings.loadFailed' in zh, false, '未使用的死键应删除')
  assert.equal('settings.loadFailed' in en, false, '未使用的死键应删除')
})

test('settings 可访问性：窗口 / 节假日错误经 aria-describedby 关联到输入', async () => {
  const { state, form } = bootPlugin()
  setInput(state, 'fg-settings-window-0-start', '25:00')
  setInput(state, 'fg-settings-holiday-0', '2027-02-30')
  await clickAction(state, 'save')
  assert.equal(form.mutations.length, 0)

  const tree = renderSettings(state)
  for (const id of ['fg-settings-window-0-start', 'fg-settings-window-0-end']) {
    const node = nodesWhere(tree, (element) => element.props?.id === id)[0]
    assert.match(String(node.props['aria-describedby']), /fg-settings-peakWindows-error/u, `${id} 应关联窗口错误`)
  }
  const holidayInput = nodesWhere(tree, (element) => element.props?.id === 'fg-settings-holiday-0')[0]
  assert.match(String(holidayInput.props['aria-describedby']), /fg-settings-holidays-error/u)
  assert.ok(nodesWhere(tree, (element) => element.props?.role === 'alert').length >= 2)

  // 无错误时不引用不存在的节点（React 会省略该属性）。
  const clean = bootPlugin()
  const cleanStart = nodesWhere(renderSettings(clean.state), (element) => element.props?.id === 'fg-settings-window-0-start')[0]
  const cleanHoliday = nodesWhere(renderSettings(clean.state), (element) => element.props?.id === 'fg-settings-holiday-0')[0]
  assert.equal(cleanStart.props['aria-describedby'], undefined)
  assert.equal(cleanHoliday.props['aria-describedby'], undefined)
})

test('settings 保存成功：Host 规范化后草稿同步重建（tickMs 去空格、节假日去重排序）', async () => {
  const { state, form } = bootPlugin({
    form: {
      onMutate(ops, target) {
        // 模拟 Host 接受并规范化：只把收到 set 值折回镜像，然后通知订阅者。
        const nextValue = cloneJson(target.snapshot.value)
        for (const op of ops) {
          if (op.op === 'set') nextValue[op.path[0]] = cloneJson(op.value)
        }
        target.publish({ value: nextValue, revision: 2 })
        return true
      },
    },
  })

  setInput(state, 'fg-settings-tickMs', '25000 ')
  setInput(state, 'fg-settings-holiday-0', '2027-12-25')
  setInput(state, 'fg-settings-holiday-1', '2027-12-25')
  await clickAction(state, 'save')

  assert.equal(form.mutations.length, 1)
  const tree = renderSettings(state)
  const tickInput = nodesWhere(tree, (element) => element.props?.id === 'fg-settings-tickMs')[0]
  assert.equal(tickInput.props.value, '25000', '保存后草稿应重建为规范化文本')
  const holidayRows = nodesWhere(tree, (element) => element.props?.['data-field'] === 'holidays')
  assert.equal(holidayRows.length, 1, '重复日期应被去重后回显')
  const holidayInput = nodesWhere(tree, (element) => element.props?.id === 'fg-settings-holiday-0')[0]
  assert.equal(holidayInput.props.value, '2027-12-25')
})

test('settings 校验补充：end==start 与空 weekdays 分别报 invalidWindowRange / invalidWeekdays', async () => {
  const rangeCase = bootPlugin()
  setInput(rangeCase.state, 'fg-settings-window-0-end', '09:00')
  await clickAction(rangeCase.state, 'save')
  assert.equal(rangeCase.form.mutations.length, 0)
  assert.ok(textOf(renderSettings(rangeCase.state)).includes(rangeCase.state.locale.dict.zh['settings.invalidWindowRange']))

  const weekdaysCase = bootPlugin()
  for (const day of [1, 2, 3, 4, 5]) toggleDay(weekdaysCase.state, 0, day)
  await clickAction(weekdaysCase.state, 'save')
  assert.equal(weekdaysCase.form.mutations.length, 0)
  assert.ok(textOf(renderSettings(weekdaysCase.state)).includes(weekdaysCase.state.locale.dict.zh['settings.invalidWeekdays']))
})

test('settings 校验补充：空 resumePrompt 报 emptyResumePrompt', async () => {
  const { state, form } = bootPlugin()
  setInput(state, 'fg-settings-resumePrompt', '   ')
  await clickAction(state, 'save')
  assert.equal(form.mutations.length, 0)
  assert.ok(textOf(renderSettings(state)).includes(state.locale.dict.zh['settings.emptyResumePrompt']))
})

test('settings 无变更：保存按钮禁用，调用处理器也不发 mutate 并提示 noChanges', async () => {
  const { state, form } = bootPlugin()
  const save = nodesWhere(renderSettings(state), (element) => element.props?.['data-action'] === 'save')[0]
  assert.equal(save.props.disabled, true, '无变更时保存按钮应禁用')

  await save.props.onClick()
  assert.equal(form.mutations.length, 0)
  assert.ok(textOf(renderSettings(state)).includes(state.locale.dict.zh['settings.noChanges']))
})

test('settings 保存异常：mutate 抛错显示 saveFailed 并保留草稿', async () => {
  const { state, form } = bootPlugin({ form: { mutateError: new Error('network down') } })
  setInput(state, 'fg-settings-tickMs', '25000')
  await clickAction(state, 'save')

  assert.equal(form.mutations.length, 1)
  const tree = renderSettings(state)
  const text = textOf(tree)
  assert.ok(text.includes(state.locale.dict.zh['settings.saveFailed']))
  assert.ok(text.includes('network down'), '异常详情应显示出来')
  const input = nodesWhere(tree, (element) => element.props?.id === 'fg-settings-tickMs')[0]
  assert.equal(input.props.value, '25000', '异常后草稿应保留')
})

test('settings 静态约束：bundle 只 require react、不写 DOM，注册经 whileServed 与 slots.inject', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(source.includes('document.body'), false, '不得出现 document.body')
  assert.equal(source.includes('innerHTML'), false, '不得出现 innerHTML')
  assert.equal(source.includes('appendChild'), false, '不得出现 appendChild')
  const required = [...source.matchAll(/require\((['"])([^'"]+)\1\)/gu)].map((match) => match[2])
  assert.deepEqual([...new Set(required)], ['react'], '只允许 require react')
  assert.ok(source.includes("whileServed(['fenggu']"), '设置页必须经 whileServed 跟随命名空间')
  assert.ok(source.includes("slots.inject('settings.section'"), '槽位注册必须包在 slots.inject 里')
  assert.ok(source.includes("name: 'settings.section'"))

  const plugin = makePlugin()
  assert.deepEqual(plugin.inject, ['contextMenus', 'slots', 'locale'], '顶层 inject 不应加入 configForms')
})

test('静态约束：client.js 不写 DOM，只 require react', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(source.includes('document.body'), false, '不得出现 document.body')
  assert.equal(source.includes('innerHTML'), false, '不得出现 innerHTML')
  assert.equal(source.includes('appendChild'), false, '不得出现 appendChild')
  const required = [...source.matchAll(/require\((['"])([^'"]+)\1\)/gu)].map((match) => match[2])
  assert.ok(required.length > 0, 'bundle 至少 require 一个模块')
  assert.deepEqual([...new Set(required)], ['react'], '只允许 require react')
})
