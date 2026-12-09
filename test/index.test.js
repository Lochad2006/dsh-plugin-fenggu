/**
 * `index.js` 的单元测试：门闸等待与中止信号的竞态。
 *
 * 只测纯逻辑（`waitForGate`），不启动插件、不依赖真实 DSH 服务。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommandInput, waitForGate } from '../index.js'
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
