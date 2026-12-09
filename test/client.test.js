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
 * 最小 React 假实现：只记录 createElement 调用。
 */
const React = {
  createElement(type, props, ...children) {
    return { type, props, children }
  },
}

/**
 * 构造最小 Cordis Client 上下文，记录注册项。
 * @returns {{ctx: object, state: object}} fake 上下文与记录。
 */
function makeCtx() {
  const state = { locale: undefined, slots: [], menus: [], toasts: [], disposers: [] }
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
    slots: {
      inject(owner, callback) {
        const entry = { owner }
        const untrack = track(state.slots, entry)
        const disposeRegistration = callback()
        return () => {
          untrack()
          if (typeof disposeRegistration === 'function') disposeRegistration()
        }
      },
      register(options, component) {
        return track(state.slots, { options, component })
      },
    },
    contextMenus: {
      register(contribution) {
        return track(state.menus, contribution)
      },
      notify(text, success) {
        state.toasts.push({ text, success })
      },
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

test('静态约束：client.js 不写 DOM，只 require react', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(source.includes('document.body'), false, '不得出现 document.body')
  assert.equal(source.includes('innerHTML'), false, '不得出现 innerHTML')
  assert.equal(source.includes('appendChild'), false, '不得出现 appendChild')
  const required = [...source.matchAll(/require\((['"])([^'"]+)\1\)/gu)].map((match) => match[2])
  assert.ok(required.length > 0, 'bundle 至少 require 一个模块')
  assert.deepEqual([...new Set(required)], ['react'], '只允许 require react')
})
