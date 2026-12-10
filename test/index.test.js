/**
 * `index.js` 的单元测试：门闸等待与中止信号的竞态。
 *
 * 只测纯逻辑（`waitForGate`），不启动插件、不依赖真实 DSH 服务。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommandInput, registerSettingsPolicy, waitForGate } from '../index.js'
import { buildToolValue } from '../lib/render.js'

test('waitForGate：正常路径在门闸释放后 resolve', async () => {
  const controller = new AbortController()
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const waiting = waitForGate(gate, controller.signal)
  release()
  await waiting
  assert.equal(controller.signal.aborted, false)
})

test('waitForGate：先 abort 再调用时立即抛出 signal.reason', async () => {
  const controller = new AbortController()
  const reason = new Error('用户中止')
  controller.abort(reason)
  const never = new Promise(() => {})
  await assert.rejects(() => waitForGate(never, controller.signal), (error) => error === reason)
})

test('waitForGate：检查之后、监听生效之前发生中止也不会漏掉（竞态）', async () => {
  const reason = new Error('竞态中止')
  let aborted = false
  // 最小 fake：初次检查时 aborted=false，注册监听时同步变成 true，
  // 模拟「检查通过 → 中止发生 → 监听尚未生效」的竞态窗口。
  const signal = {
    get aborted() { return aborted },
    reason,
    addEventListener() { aborted = true },
    removeEventListener() {},
  }
  const never = new Promise(() => {})
  await assert.rejects(() => waitForGate(never, signal), (error) => error === reason)
})

test('parseCommandInput：hold / release / auto / status / mark / unmark / list 与非法参数', () => {
  assert.deepEqual(parseCommandInput(''), { action: 'toggle' })
  assert.deepEqual(parseCommandInput('   '), { action: 'toggle' })
  assert.deepEqual(parseCommandInput(123), { action: 'toggle' })

  for (const action of ['hold', 'release', 'auto', 'status', 'mark', 'unmark', 'list']) {
    assert.deepEqual(
      parseCommandInput(` ${action.toUpperCase()} session-1 `),
      { action, sessionId: 'session-1' },
      `${action} 应被识别（大小写不敏感）并带出会话 ID`,
    )
    assert.deepEqual(parseCommandInput(action), { action, sessionId: undefined })
  }

  const bad = parseCommandInput('nope session-1')
  assert.match(bad.error, /无法识别的参数/u)
  assert.match(bad.error, /status\|mark\|unmark\|list\|hold\|release\|auto/u)
})

test('buildToolValue：pauseMarked 输出暂停标记数量', () => {
  const value = buildToolValue({
    ok: true,
    action: 'status',
    view: {
      phase: 'off',
      enabled: true,
      dryRun: false,
      marked: [],
      paused: [],
      pauseMarks: [{ sessionId: 's1', rootId: 's1', markedAt: 1 }],
      waiting: [],
    },
    text: 'x',
  })
  assert.equal(value.pauseMarked, 1)
})

test('registerSettingsPolicy：inject settings 后以 auto:false 与外层 fiber 登记，cleanup 撤销 configure', () => {
  const outerFiber = { kind: 'outer-fiber' }
  const injectCalls = []
  const configureCalls = []
  const cleanups = []
  let configureDisposed = 0
  const ctx = {
    fiber: outerFiber,
    inject(deps, callback) {
      injectCalls.push(deps)
      const child = {
        effect(effectCallback) {
          const cleanup = effectCallback()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
          return cleanup
        },
        settings: {
          configure(...args) {
            configureCalls.push(args)
            return () => {
              configureDisposed += 1
            }
          },
        },
      }
      callback(child)
      return 'injected-fiber'
    },
  }

  assert.equal(registerSettingsPolicy(ctx), 'injected-fiber')
  assert.deepEqual(injectCalls, [['settings']])
  assert.equal(configureCalls.length, 1)
  assert.deepEqual(configureCalls[0], [{ auto: false }, outerFiber])
  assert.equal(cleanups.length, 1, 'configure 返回的 disposer 应登记为 effect cleanup')
  assert.equal(configureDisposed, 0)
  cleanups[0]()
  assert.equal(configureDisposed, 1, '卸载 cleanup 应撤销设置页策略')
})

test('registerSettingsPolicy：没有 ctx.inject 时返回 undefined 且不抛错', () => {
  const ctx = { fiber: {} }
  assert.equal(registerSettingsPolicy(ctx), undefined)
  assert.equal(registerSettingsPolicy(undefined), undefined)
})

test('registerSettingsPolicy：child 没有 settings 时 effect 执行不抛错', () => {
  const ctx = {
    fiber: {},
    inject(_deps, callback) {
      const child = {
        effect(effectCallback) {
          return effectCallback()
        },
      }
      assert.doesNotThrow(() => callback(child))
      return 'injected-fiber'
    },
  }
  assert.equal(registerSettingsPolicy(ctx), 'injected-fiber')
})
