/**
 * `lib/engine.js` 的单元测试：用 fake host + 可控时钟覆盖暂停、门闸、恢复、
 * 重试、幂等、持久化与失败兜底。
 *
 * 测试不依赖真实时钟、真实 DSH 服务或真实文件系统。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MANUAL_RELEASE_PROMPT,
  RESTORE_WARN_LIMIT,
  STALE_RECORD_MS,
  UNMARK_RELEASE_PROMPT,
  createEngine,
} from '../lib/engine.js'

/** 峰时瞬间：2026-12-10T01:30:00Z = 周四 09:30 CST。 */
const PEAK_TIME = Date.parse('2026-12-10T01:30:00Z')

/** 谷时瞬间：2026-12-10T04:30:00Z = 周四 12:30 CST（午休，非峰时）。 */
const OFF_TIME = Date.parse('2026-12-10T04:30:00Z')

/** 让已排队的微任务跑完。 */
const flush = () => new Promise((resolve) => { setImmediate(resolve) })

/**
 * 内存版持久化，模拟 `storage` 的 KV 语义（mark 与 paused 两张表）。
 * @param {{marks?: string[], paused?: object[], pauseMarks?: object[]}} [seed] - 初始数据。
 * @returns {object} store。
 */
function createMemoryStore(seed = {}) {
  const marks = new Set(seed.marks ?? [])
  const paused = new Map((seed.paused ?? []).map((record) => [record.sessionId, { ...record }]))
  const pauseMarks = new Map((seed.pauseMarks ?? []).map((record) => [record.sessionId, { ...record }]))
  const calls = {
    saveMark: [],
    deleteMark: [],
    savePaused: [],
    deletePaused: [],
    savePauseMark: [],
    deletePauseMark: [],
  }
  return {
    calls,
    async load() {
      return { marks: [...marks], paused: [...paused.values()].map((record) => ({ ...record })) }
    },
    async loadPauseMarks() {
      return [...pauseMarks.values()].map((record) => ({ ...record }))
    },
    async saveMark(sessionId) {
      marks.add(sessionId)
      calls.saveMark.push(sessionId)
    },
    async deleteMark(sessionId) {
      marks.delete(sessionId)
      calls.deleteMark.push(sessionId)
    },
    async savePaused(record) {
      paused.set(record.sessionId, { ...record })
      calls.savePaused.push(record.sessionId)
    },
    async deletePaused(sessionId) {
      paused.delete(sessionId)
      calls.deletePaused.push(sessionId)
    },
    async savePauseMark(record) {
      pauseMarks.set(record.sessionId, { ...record })
      calls.savePauseMark.push(record.sessionId)
    },
    async deletePauseMark(sessionId) {
      pauseMarks.delete(sessionId)
      calls.deletePauseMark.push(sessionId)
    },
    snapshot() {
      return {
        marks: [...marks],
        paused: [...paused.values()].map((record) => ({ ...record })),
        pauseMarks: [...pauseMarks.values()].map((record) => ({ ...record })),
      }
    },
  }
}

/**
 * 构造 fake host。
 * @param {object} [options] - 选项。
 * @param {number} [options.now] - 初始时钟。
 * @param {object} [options.config] - 初始配置覆盖。
 * @param {object} [options.store] - 持久化。
 * @returns {object} fake host。
 */
function createFakeHost(options = {}) {
  let time = options.now ?? PEAK_TIME
  let config = {
    enabled: true,
    dryRun: false,
    tickMs: 20_000,
    pauseSubagents: true,
    pauseGoals: true,
    resumePrompt: '请从中断处继续。',
    timeZone: 'Asia/Shanghai',
    peakWindows: [
      { weekdays: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' },
      { weekdays: [1, 2, 3, 4, 5], start: '14:00', end: '18:00' },
    ],
    holidays: [],
    ...options.config,
  }
  const agents = new Map()
  const states = new Map()
  const descendants = new Map()
  const goals = new Map()
  const resolvePlan = new Map()
  const calls = { cancel: [], inject: [], followup: [], goalPause: [], goalResume: [], logs: [], sessionState: [] }
  const store = options.store ?? createMemoryStore()

  /**
   * 注册一个 fake agent。
   * @param {string} id - 会话 ID。
   * @param {object} [spec] - `{status, parent, inbox}`。
   * @returns {object} agent。
   */
  function addAgent(id, spec = {}) {
    const agent = {
      id,
      status: spec.status ?? 'idle',
      session: { id, header: { id, ...spec.parent === undefined ? {} : { parentSession: spec.parent } } },
      inbox: spec.inbox ?? { nextTurn: [], nextStep: [] },
      cancel(cause, cancelOptions) {
        calls.cancel.push({ id, cause, options: cancelOptions })
        this.status = 'idle'
      },
    }
    agents.set(id, agent)
    return agent
  }

  const host = {
    now: () => time,
    readConfig: () => config,
    getAgent: (id) => agents.get(id),
    listAgents: () => [...agents.values()],
    // 与真实 sessionController.state(request, signal) 的签名一致：signal 必须存在且是 AbortSignal。
    sessionState: async (id, signal) => {
      calls.sessionState.push({ sessionId: id, signal })
      if (!(signal instanceof AbortSignal)) {
        throw new TypeError('sessionState(request, signal) 需要 AbortSignal')
      }
      return states.get(id) ?? {
        running: agents.get(id)?.status === 'running',
        active: agents.has(id),
        queue: [],
      }
    },
    resolveAgent: async (id) => {
      const plan = resolvePlan.get(id)
      if (Array.isArray(plan) && plan.length > 0) {
        const step = plan.shift()
        if (step === 'throw') throw new Error('resolveAgent 暂时失败')
        if (step === 'not-found') {
          const error = new Error(`session "${id}" not found`)
          error.code = 'session/not-found'
          throw error
        }
        if (step === 'error') return { error: { code: 'session/not-found' } }
        if (step === 'missing') return undefined
      }
      const agent = agents.get(id)
      return agent === undefined ? { error: { code: 'session/agent-busy' } } : { agent }
    },
    listDescendants: async (rootId) => descendants.get(rootId) ?? [],
    goals: {
      get: (agent) => goals.get(agent.id),
      pause: (agent, ref) => {
        const goal = goals.get(agent.id)
        if (goal === undefined) throw new Error('没有 goal')
        if (goal.id !== ref.id || goal.revision !== ref.revision) throw new Error('goal revision 冲突')
        calls.goalPause.push({ id: agent.id, ref: { ...ref } })
        goal.phase = 'paused'
        goal.revision += 1
        return { ...goal }
      },
      resume: (agent, ref) => {
        const goal = goals.get(agent.id)
        if (goal === undefined) throw new Error('没有 goal')
        if (goal.id !== ref.id || goal.revision !== ref.revision) throw new Error('goal revision 冲突')
        calls.goalResume.push({ id: agent.id, ref: { ...ref } })
        goal.phase = 'active'
        goal.revision += 1
        return { ...goal }
      },
    },
    store,
    logger: {
      info: (message) => calls.logs.push({ level: 'info', message: String(message) }),
      warn: (message) => calls.logs.push({ level: 'warn', message: String(message) }),
      error: (message) => calls.logs.push({ level: 'error', message: String(message) }),
    },
    followup: (agent, text) => calls.followup.push({ id: agent.id, text }),
    inject: (agent, text) => calls.inject.push({ id: agent.id, text }),
  }

  return {
    host,
    calls,
    store,
    agents,
    states,
    descendants,
    goals,
    resolvePlan,
    addAgent,
    setNow: (next) => { time = next },
    setConfig: (patch) => { config = { ...config, ...patch } },
    getConfig: () => config,
    /** 断言的便捷入口。 */
    cancelIds: () => calls.cancel.map((entry) => entry.id),
    followupIds: () => calls.followup.map((entry) => entry.id),
  }
}

test('峰时暂停：根 + 2 个后代全部中止，goal 被暂停，根收到注入说明', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'running' })
  fake.addAgent('child-1', { status: 'running', parent: 'root' })
  fake.addAgent('child-2', { status: 'running', parent: 'root' })
  fake.descendants.set('root', [
    { kind: 'child', id: 'child-1', parentId: 'root', depth: 1 },
    { kind: 'child', id: 'child-2', parentId: 'root', depth: 1 },
  ])
  fake.goals.set('root', { id: 'goal-1', revision: 3, phase: 'active' })
  const engine = createEngine(fake.host)

  await engine.mark('root')

  assert.deepEqual(fake.cancelIds().sort(), ['child-1', 'child-2', 'root'], '根与两个后代都应被中止')
  for (const entry of fake.calls.cancel) {
    assert.deepEqual(entry.cause, { kind: 'hook', reason: 'fenggu:peak' }, '取消原因必须是 hook/fenggu:peak')
    assert.deepEqual(entry.options, { keepInbox: true }, '必须保留 inbox')
  }
  assert.equal(fake.calls.goalPause.length, 1, '活跃 goal 应被暂停一次')
  assert.deepEqual(fake.calls.goalPause[0], { id: 'root', ref: { id: 'goal-1', revision: 3 } })
  assert.equal(fake.calls.inject.length, 1, '根会话应收到一次注入说明')
  assert.equal(fake.calls.inject[0].id, 'root')
  assert.match(fake.calls.inject[0].text, /峰时已开始/u)
  assert.match(fake.calls.inject[0].text, /自动恢复/u)
  assert.equal(engine.pausedCount(), 3, '根与两个后代都应留下暂停记录')
  assert.equal(fake.store.snapshot().paused.length, 3, '暂停记录应写入持久化')
  assert.deepEqual(fake.store.snapshot().paused.find((record) => record.sessionId === 'root').goal,
    { id: 'goal-1', revision: 4 }, 'goal 暂停后的 revision 应被记录')
})

test('未标记会话：峰时没有任何 cancel / inject / followup', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'running' })
  fake.addAgent('stranger', { status: 'running' })
  const engine = createEngine(fake.host)

  await engine.mark('root')
  await engine.tick()
  fake.setNow(OFF_TIME)
  await engine.tick()

  assert.deepEqual(fake.cancelIds(), ['root'], '只有被标记的根被中止')
  assert.ok(!fake.calls.inject.some((entry) => entry.id === 'stranger'), '未标记会话不得被注入')
  assert.ok(!fake.calls.followup.some((entry) => entry.id === 'stranger'), '未标记会话不得被唤醒')
  assert.equal(engine.managed('stranger'), false)
})

test('门闸：峰时 managed 会话得到一个未决 promise，谷时释放；未标记返回 null', async () => {
  const fake = createFakeHost()
  const root = fake.addAgent('root')
  const stranger = fake.addAgent('stranger')
  const engine = createEngine(fake.host)

  await engine.mark('root')
  assert.equal(fake.calls.cancel.length, 0, '空闲且无排队的会话不需要中止')

  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise, '被管理会话在峰时应拿到门闸 promise')
  let settled = false
  gate.then(() => { settled = true })
  await flush()
  assert.equal(settled, false, '门闸在峰时不应提前释放')
  assert.equal(engine.gateFor(stranger), null, '未标记会话必须立刻放行')
  assert.equal(engine.gateFor(undefined), null, '没有 agent 时立刻放行')

  fake.setNow(OFF_TIME)
  const stats = await engine.tick()
  await gate
  await flush()
  assert.equal(settled, true, '谷时 tick 后门闸应释放')
  assert.equal(stats.released, 1)
  assert.equal(engine.gateCount(), 0)
})

test('谷时恢复：恰好一次 followup 且只发给根，子代理不发，记录被删除', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'running' })
  fake.addAgent('child-1', { status: 'running', parent: 'root' })
  fake.descendants.set('root', [{ kind: 'child', id: 'child-1', parentId: 'root', depth: 1 }])
  const engine = createEngine(fake.host)

  await engine.mark('root')
  assert.equal(engine.pausedCount(), 2)
  assert.equal(fake.calls.followup.length, 0, '峰时不应唤醒')

  fake.setNow(OFF_TIME)
  await engine.tick()

  assert.deepEqual(fake.followupIds(), ['root'], '只应唤醒根会话一次')
  assert.match(fake.calls.followup[0].text, /请从中断处继续/u)
  assert.equal(engine.pausedCount(), 0, '恢复后记录应被删除')
  assert.equal(fake.store.snapshot().paused.length, 0, '持久化记录也应被删除')

  await engine.tick()
  assert.equal(fake.calls.followup.length, 1, '重复 tick 不得重复唤醒')
})

test('谷时恢复：门闸放行且 inbox 为空时补发一次 followup，记录删除', async () => {
  const fake = createFakeHost()
  const root = fake.addAgent('root', { status: 'running' })
  fake.states.set('root', { running: false, active: true, queue: [] })
  const engine = createEngine(fake.host)

  await engine.mark('root')
  assert.equal(engine.pausedCount(), 1, '运行中的根应有暂停记录')

  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise)

  fake.setNow(OFF_TIME)
  await engine.tick()
  await gate

  // 回归：门闸放行只让「通知回合」继续，通知处理完不会恢复任务。
  // inbox.nextTurn 为空时若不补发 followup，任务会一直停到用户手动发消息。
  assert.equal(fake.calls.followup.length, 1, '门闸放行且 inbox 为空时必须补发一次 followup')
  assert.deepEqual(fake.followupIds(), ['root'], '只唤醒根会话')
  assert.match(fake.calls.followup[0].text, /请从中断处继续/u, '应使用 resumePrompt')
  assert.equal(engine.pausedCount(), 0, '记录仍应被删除')
  assert.equal(fake.store.snapshot().paused.length, 0, '持久化记录也应被删除')

  await engine.tick()
  assert.equal(fake.calls.followup.length, 1, '重复 tick 不得重复唤醒')
})

test('谷时恢复：门闸放行但 inbox 仍有待处理消息时不重复 followup，记录删除', async () => {
  const fake = createFakeHost()
  const root = fake.addAgent('root', { status: 'running' })
  fake.states.set('root', { running: false, active: true, queue: [] })
  const engine = createEngine(fake.host)

  await engine.mark('root')
  assert.equal(engine.pausedCount(), 1)

  // 峰时期间用户/其它 agent 又排了消息：当前回合结束后会自然继续，不能再补唤醒。
  root.inbox.nextTurn.push({ id: 'queued-1', role: 'user', content: '峰时排队的后续工作' })
  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise)

  fake.setNow(OFF_TIME)
  await engine.tick()
  await gate

  assert.equal(fake.calls.followup.length, 0, '仍有待处理消息时不得重复 followup')
  assert.equal(engine.pausedCount(), 0, '记录仍应被删除')
  assert.equal(fake.store.snapshot().paused.length, 0)
})

test('谷时恢复：门闸放行但暂停标记已撤销时不 followup，只删记录', async () => {
  const fake = createFakeHost()
  const root = fake.addAgent('root', { status: 'running' })
  fake.states.set('root', { running: false, active: true, queue: [] })
  const engine = createEngine(fake.host)

  await engine.mark('root')
  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise)
  assert.equal(engine.pauseMarkCount(), 1)

  // 会话在谷时 tick 之前就以 completed 结束：暂停标记与记录被撤销，
  // 门闸放行后不得再给一个已完成的任务补唤醒。
  assert.equal(await engine.onSessionTurnEnd('root', { kind: 'completed' }), true)
  assert.equal(engine.pauseMarkCount(), 0)
  assert.equal(engine.pausedCount(), 0)

  fake.setNow(OFF_TIME)
  await engine.tick()
  await gate

  assert.equal(fake.calls.followup.length, 0, '暂停标记已撤销时不得唤醒')
  assert.equal(engine.pausedCount(), 0)
})

test('谷时恢复：记录还在但没有暂停标记（如只恢复了 goal）时门闸放行不唤醒', async () => {
  const fake = createFakeHost()
  // 空闲、无排队的根：只为 active goal 登记暂停记录，不置暂停标记。
  const root = fake.addAgent('root')
  fake.goals.set('root', { id: 'goal-1', revision: 1, phase: 'active' })
  const engine = createEngine(fake.host)

  await engine.mark('root')
  assert.equal(engine.pausedCount(), 1)
  assert.equal(engine.pauseMarkCount(), 0, '只暂停 goal 的会话不置暂停标记')

  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise)

  fake.setNow(OFF_TIME)
  await engine.tick()
  await gate

  assert.equal(fake.calls.followup.length, 0, '没有暂停标记时不得唤醒')
  assert.equal(engine.pausedCount(), 0, '记录仍应被删除')
  assert.deepEqual(fake.calls.goalResume.map((entry) => entry.id), ['root'], 'goal 仍应恢复')
})

test('取消标记：峰时立即释放门闸并 followup 放行', async () => {
  const fake = createFakeHost()
  const root = fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)

  await engine.mark('root')
  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise)
  assert.equal(engine.gateCount(), 1)

  await engine.unmark('root')
  await gate

  assert.equal(engine.gateCount(), 0, '取消标记应释放门闸')
  assert.equal(engine.pausedCount(), 0, '取消标记应删除暂停记录')
  assert.equal(fake.calls.followup.length, 1, '应恰好放行一次')
  assert.equal(fake.calls.followup[0].id, 'root')
  assert.equal(fake.calls.followup[0].text, UNMARK_RELEASE_PROMPT)
})

test('enabled=false：不 cancel、不唤醒，门闸释放', async () => {
  const fake = createFakeHost()
  const root = fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)

  await engine.mark('root')
  assert.equal(fake.calls.cancel.length, 1)
  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise)

  fake.setConfig({ enabled: false })
  await engine.tick()
  await gate

  const cancelCount = fake.calls.cancel.length
  assert.equal(cancelCount, 1, '停用后不得再中止任何会话')
  assert.equal(fake.calls.followup.length, 0, '停用后不得唤醒任何会话')
  assert.equal(engine.gateCount(), 0, '停用后门闸应释放')
  assert.equal(engine.pausedCount(), 1, '停用不删除暂停记录')

  fake.setConfig({ enabled: true })
  fake.setNow(OFF_TIME)
  await engine.tick()
  assert.equal(fake.calls.followup.length, 1, '重新启用后谷时应照常恢复')
})

test('dryRun=true：不 cancel、不 inject、不 followup、不布门闸、不置暂停标记，但记录与日志存在', async () => {
  const fake = createFakeHost({ config: { dryRun: true } })
  const root = fake.addAgent('root', { status: 'running' })
  fake.goals.set('root', { id: 'goal-1', revision: 1, phase: 'active' })
  const engine = createEngine(fake.host)

  await engine.mark('root')

  assert.equal(fake.calls.cancel.length, 0, '演练模式不得中止会话')
  assert.equal(fake.calls.inject.length, 0, '演练模式不得注入说明')
  assert.equal(fake.calls.goalPause.length, 0, '演练模式不得暂停 goal')
  assert.equal(engine.gateFor(root), null, '演练模式不得布下门闸')
  assert.equal(engine.gateCount(), 0, '演练模式门闸数量必须为 0')
  assert.equal(engine.pauseMarkCount(), 0, '演练模式不得置暂停标记')
  assert.equal(engine.pausedCount(), 1, '演练模式仍应登记暂停记录')
  assert.ok(fake.store.snapshot().paused.length === 1, '演练记录应写入持久化')
  assert.ok(fake.calls.logs.some((entry) => entry.message.includes('[dryRun]')), '演练模式应留下日志')

  fake.setNow(OFF_TIME)
  await engine.tick()
  assert.equal(fake.calls.followup.length, 0, '演练模式不得唤醒会话')
  assert.equal(engine.pausedCount(), 0, '谷时清理演练记录')
})

test('持久化：mark 写入后新实例 init 能读回同样的标记', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.mark('session-3')
  await engine.mark('session-7')
  assert.deepEqual(engine.markedSessions(), ['session-3', 'session-7'])
  assert.deepEqual(fake.store.snapshot().marks.sort(), ['session-3', 'session-7'])

  const second = createEngine(fake.host)
  await second.init()
  assert.deepEqual(second.markedSessions(), ['session-3', 'session-7'], '新实例应读回标记')
  assert.equal(second.managed('session-3'), true)
})

test('幂等：同一峰时区间内重复 tick 不重复 cancel / inject / pause / followup', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'running' })
  fake.goals.set('root', { id: 'goal-1', revision: 1, phase: 'active' })
  const engine = createEngine(fake.host)

  await engine.tick()
  await engine.tick()
  assert.equal(fake.calls.cancel.length, 0, '未标记时任何 tick 都不应中止会话')

  await engine.mark('root')
  await engine.tick()
  await engine.tick()

  assert.equal(fake.calls.cancel.length, 1, '同一峰时区间只中止一次')
  assert.equal(fake.calls.goalPause.length, 1, '同一峰时区间只暂停一次 goal')
  assert.equal(fake.calls.inject.length, 1, '同一峰时区间只注入一次说明')

  fake.setNow(OFF_TIME)
  await engine.tick()
  await engine.tick()
  assert.equal(fake.calls.followup.length, 1, '同一谷时区间只唤醒一次')
  assert.equal(fake.calls.goalResume.length, 1, 'goal 只恢复一次')
  assert.equal(engine.pausedCount(), 0)
})

test('恢复失败兜底：resolveAgent 先抛错后成功，最终恰好一次 followup 且记录被删', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)
  await engine.mark('root')
  assert.equal(engine.pausedCount(), 1)

  // 会话进入「冷」状态：内存里没有 agent，第一次 resolve 抛错、第二次走正常路径。
  fake.agents.delete('root')
  fake.resolvePlan.set('root', ['throw'])

  fake.setNow(OFF_TIME)
  await engine.tick()
  assert.equal(fake.calls.followup.length, 0, '第一次恢复失败不得唤醒')
  assert.equal(engine.pausedCount(), 1, '失败时应保留记录')
  const kept = fake.store.snapshot().paused[0]
  assert.equal(kept.attempts, 1, '失败应累计 attempts')
  assert.ok(fake.calls.logs.some((entry) => entry.level === 'warn' && entry.message.includes('第 1/')), '应记录一次重试告警')

  fake.addAgent('root')
  await engine.tick()
  assert.equal(fake.calls.followup.length, 1, '第二次成功后应恰好唤醒一次')
  assert.equal(fake.calls.followup[0].id, 'root')
  assert.equal(engine.pausedCount(), 0, '成功后应删除记录')
  assert.equal(fake.store.snapshot().paused.length, 0)
})

test('恢复失败降噪：连续失败超过上限后仍保留记录，但只告警一次', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  const store = createMemoryStore({
    marks: ['root'],
    paused: [{ sessionId: 'root', rootId: 'root', pausedAt: PEAK_TIME, hadRunning: true, attempts: RESTORE_WARN_LIMIT }],
    pauseMarks: [{ sessionId: 'root', rootId: 'root', markedAt: PEAK_TIME }],
  })
  const engine = createEngine({ ...fake.host, store })
  fake.agents.delete('root')
  fake.resolvePlan.set('root', Array.from({ length: 5 }, () => 'throw'))

  await engine.init()
  await engine.tick()
  await engine.tick()
  await engine.tick()

  assert.equal(engine.pausedCount(), 1, '超过上限后仍保留记录')
  const noiseWarnings = fake.calls.logs.filter((entry) => entry.message.includes('不再逐次告警'))
  assert.equal(noiseWarnings.length, 1, '降噪告警只应出现一次')
  const noisy = fake.calls.logs.filter((entry) => entry.level === 'warn' && entry.message.includes('第 '))
  assert.equal(noisy.length, 0, '超过上限后不再逐次告警')
  assert.ok(store.snapshot().paused[0].attempts > RESTORE_WARN_LIMIT)
})

test('goal 恢复冲突：丢弃 goal 字段但不是阻断会话唤醒', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'running' })
  fake.goals.set('root', { id: 'goal-1', revision: 1, phase: 'active' })
  const engine = createEngine(fake.host)
  await engine.mark('root')
  assert.equal(engine.pausedCount(), 1)

  // 模拟记录期间 goal 被外部改动 → revision 冲突
  fake.goals.get('root').revision = 99
  fake.setNow(OFF_TIME)
  await engine.tick()

  assert.ok(fake.calls.logs.some((entry) => entry.level === 'warn' && entry.message.includes('goal')), '应告警 goal 恢复失败')
  assert.equal(fake.calls.goalResume.length, 0, 'revision 冲突时 resume 不会被记录为成功')
  assert.equal(fake.calls.followup.length, 1, 'goal 失败不影响会话唤醒')
  assert.equal(engine.pausedCount(), 0, '记录仍应删除')
})

test('agent/created：谷时补做恢复，峰时不恢复', async () => {
  const store = createMemoryStore({
    marks: ['root'],
    paused: [{ sessionId: 'root', rootId: 'root', pausedAt: PEAK_TIME, hadRunning: true, attempts: 0 }],
    pauseMarks: [{ sessionId: 'root', rootId: 'root', markedAt: PEAK_TIME }],
  })
  const fake = createFakeHost({ store })
  const engine = createEngine(fake.host)
  await engine.init()
  assert.equal(engine.pausedCount(), 1, 'init 应读回遗留的暂停记录')

  // 峰时创建：应只记账，不做恢复
  const peakAgent = fake.addAgent('root')
  await engine.onAgentCreated(peakAgent)
  assert.equal(fake.calls.followup.length, 0, '峰时不得恢复')
  assert.equal(engine.pausedCount(), 1)

  // 谷时创建同一会话：应补做一次恢复
  fake.setNow(OFF_TIME)
  const offAgent = fake.addAgent('root')
  await engine.onAgentCreated(offAgent)
  assert.equal(fake.calls.followup.length, 1, '谷时应补做恢复')
  assert.equal(engine.pausedCount(), 0)
})

test('agent/created 记录祖先链；agent/disposed 释放真实门闸；祖先链成环也不会死循环', async () => {
  const fake = createFakeHost({ now: PEAK_TIME })
  const engine = createEngine(fake.host)
  const child = fake.addAgent('child', { parent: 'root' })
  await engine.onAgentCreated(child)
  assert.equal(engine.managed('child'), false, '根未标记时子代理不受影响')

  await engine.mark('root')
  assert.equal(engine.managed('child'), true, '根被标记后子代理进入管理范围')

  // 峰时对子代理造一个真实门闸，再让 agent/disposed 释放它（而不是断言一个从未存在的 0）。
  const gate = engine.gateFor(child)
  assert.ok(gate instanceof Promise, '峰时被管理会话应拿到真实门闸')
  assert.equal(engine.gateCount(), 1, '门闸应真的存在（旧断言断言的是从未建过门闸的 0）')
  let gateSettled = false
  gate.then(() => { gateSettled = true })
  await flush()
  assert.equal(gateSettled, false, '门闸在峰时不应提前释放')
  engine.onAgentDisposed(child)
  await gate
  await flush()
  assert.equal(gateSettled, true, 'agent/disposed 应释放该会话的门闸')
  assert.equal(engine.gateCount(), 0, '门闸数量应从 1 降到 0')

  fake.setNow(OFF_TIME)
  await engine.tick()
  assert.equal(fake.calls.followup.length, 0, 'disposed 之后不得再 followup')

  // 人为构造环：a → b → a
  const a = fake.addAgent('a', { parent: 'b' })
  const b = fake.addAgent('b', { parent: 'a' })
  await engine.onAgentCreated(a)
  await engine.onAgentCreated(b)
  assert.equal(engine.managed('a'), false, '环不应让 managed 死循环或误判')
  assert.equal(engine.managed('b'), false)
})

test('命令入口：status / list / toggle / 非法操作与缺参', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  fake.addAgent('session-3')
  const engine = createEngine(fake.host)
  await engine.init()

  const initial = await engine.command('status', undefined, 'session-3')
  assert.equal(initial.ok, true)
  assert.match(initial.text, /峰谷调度：已启用/u)
  assert.match(initial.text, /当前 谷时/u)
  assert.match(initial.text, /本会话：未标记/u)

  const toggled = await engine.command('toggle', undefined, 'session-3')
  assert.equal(toggled.ok, true)
  assert.equal(toggled.action, 'mark')
  assert.equal(toggled.changed, true)
  assert.match(toggled.text, /已标记会话 session-3/u)
  assert.match(toggled.text, /本会话：已标记/u)

  const listed = await engine.command('list', undefined, 'session-3')
  assert.match(listed.text, /共标记 1 个会话/u)

  const toggledBack = await engine.command('toggle', undefined, 'session-3')
  assert.equal(toggledBack.action, 'unmark')
  assert.equal(toggledBack.changed, true)
  assert.equal(engine.markedSessions().length, 0)

  const bad = await engine.command('nope', undefined, 'session-3')
  assert.equal(bad.ok, false)
  assert.match(bad.text, /未知操作/u)

  const noTarget = await engine.command('mark', undefined, undefined)
  assert.equal(noTarget.ok, false)
  assert.match(noTarget.text, /缺少会话 ID/u)
})

test('dispose：释放门闸且之后不再产生任何副作用', async () => {
  const fake = createFakeHost()
  const root = fake.addAgent('root', { status: 'running' })
  fake.goals.set('root', { id: 'goal-1', revision: 1, phase: 'active' })
  const engine = createEngine(fake.host)
  await engine.mark('root')
  const gate = engine.gateFor(root)
  const cancelCount = fake.calls.cancel.length

  engine.dispose()
  await gate
  assert.equal(engine.gateCount(), 0, 'dispose 应释放门闸')
  assert.equal(engine.pauseMarkCount(), 0, 'dispose 应清空内存中的暂停标记')
  assert.deepEqual(fake.store.snapshot().pauseMarks.map((mark) => mark.sessionId), ['root'], 'dispose 不得删除持久化暂停标记')

  await engine.tick()
  fake.setNow(OFF_TIME)
  await engine.tick()
  assert.equal(fake.calls.cancel.length, cancelCount, 'dispose 后不得再 cancel')
  assert.equal(fake.calls.followup.length, 0, 'dispose 后不得再 followup')
})

test('重启后祖先链断开：仍按记录里的 rootId 恢复 goal，不误删记录', async () => {
  const store = createMemoryStore({
    marks: ['root'],
    paused: [{
      sessionId: 'child-1',
      rootId: 'root',
      pausedAt: PEAK_TIME,
      hadRunning: true,
      attempts: 0,
      goal: { id: 'goal-c', revision: 2 },
    }],
    pauseMarks: [{ sessionId: 'child-1', rootId: 'root', markedAt: PEAK_TIME }],
  })
  const fake = createFakeHost({ now: OFF_TIME, store })
  // 冷恢复回来的子代理没有 parentSession（祖先链断开），但记录里的根仍被标记。
  fake.addAgent('child-1')
  fake.goals.set('child-1', { id: 'goal-c', revision: 2, phase: 'paused' })
  const engine = createEngine({ ...fake.host, store })

  await engine.init()

  assert.equal(engine.managed('child-1'), false, '祖先链确实断开（managed 为 false）')
  assert.deepEqual(fake.calls.goalResume, [{ id: 'child-1', ref: { id: 'goal-c', revision: 2 } }], '应按记录恢复 goal')
  assert.equal(fake.calls.followup.length, 0, '子代理不单独唤醒')
  assert.equal(engine.pausedCount(), 0, '记录应结算删除')
})

test('取消标记时，只清理该根（及其后代）的记录，不动其它根的记录', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  // 两个会话都不可达，恢复失败会保留记录，从而能观察到 unmark 的清理范围。
  const store = createMemoryStore({
    marks: ['root-a', 'root-b'],
    paused: [
      { sessionId: 'root-a', rootId: 'root-a', pausedAt: OFF_TIME, hadRunning: true, attempts: 0 },
      { sessionId: 'root-b', rootId: 'root-b', pausedAt: OFF_TIME, hadRunning: true, attempts: 0 },
    ],
    pauseMarks: [
      { sessionId: 'root-a', rootId: 'root-a', markedAt: OFF_TIME },
      { sessionId: 'root-b', rootId: 'root-b', markedAt: OFF_TIME },
    ],
  })
  const engine = createEngine({ ...fake.host, store })
  await engine.init()
  assert.equal(engine.pausedCount(), 2, '会话不可达时应保留两条记录')

  await engine.unmark('root-a')
  assert.equal(engine.pausedCount(), 1, '只删除被取消标记的根的记录')
  assert.equal(store.snapshot().paused[0].sessionId, 'root-b')
  assert.deepEqual(engine.markedSessions(), ['root-b'])
  assert.equal(engine.pauseMarkCount(), 1, '只删除被取消标记的根的暂停标记')
  assert.deepEqual(store.snapshot().pauseMarks.map((mark) => mark.sessionId), ['root-b'])
})

test('会话状态读取：每次调用都传入生命周期 AbortSignal，正常路径不产生 state: 告警', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'idle' })
  // agent.status 是 idle，只有真实状态显示 running；借此证明 readState 真的工作。
  fake.states.set('root', { running: true, active: true, queue: [] })
  const engine = createEngine(fake.host)

  await engine.mark('root')

  assert.ok(fake.calls.sessionState.length >= 1, '应通过 sessionState 读取真实状态')
  for (const entry of fake.calls.sessionState) {
    assert.ok(entry.signal instanceof AbortSignal, '每次状态读取都必须传入 AbortSignal')
    assert.equal(entry.signal.aborted, false, '生命周期信号在运行期间不应中止')
  }
  assert.equal(engine.signal(), fake.calls.sessionState[0].signal, '引擎应复用自己的生命周期信号')
  assert.equal(fake.store.snapshot().paused[0].hadRunning, true, 'running 应来自真实状态而不是 agent.status')
  const stateWarnings = fake.calls.logs.filter((entry) => entry.level === 'warn' && entry.message.includes('状态失败'))
  assert.equal(stateWarnings.length, 0, '正常路径不应产生 state: 告警日志')

  engine.dispose()
  assert.equal(engine.signal().aborted, true, 'dispose 应中止生命周期信号')
})

test('启动时丢弃陈旧暂停记录（pausedAt 早于 24 小时），近期记录与 marks 保留', async () => {
  const now = OFF_TIME
  const stale = {
    sessionId: 'stale',
    rootId: 'stale',
    pausedAt: now - 25 * 3600 * 1000,
    hadRunning: true,
    attempts: 0,
  }
  const recent = {
    sessionId: 'recent',
    rootId: 'root',
    pausedAt: now - 3600 * 1000,
    hadRunning: true,
    attempts: 0,
  }
  assert.ok(now - stale.pausedAt > STALE_RECORD_MS, '样例必须确实早于 24 小时')
  const store = createMemoryStore({ marks: ['root'], paused: [stale, recent] })
  const fake = createFakeHost({ now, store })
  const engine = createEngine({ ...fake.host, store })

  await engine.init()

  assert.equal(engine.pausedCount(), 1, '只应保留近期记录')
  assert.deepEqual(store.snapshot().paused.map((record) => record.sessionId), ['recent'], 'store 里的陈旧记录也必须删除')
  assert.deepEqual(store.snapshot().marks, ['root'], 'marks 不受影响')
  assert.deepEqual(engine.markedSessions(), ['root'])
  assert.ok(fake.calls.logs.some((entry) => entry.level === 'info' && entry.message.includes('陈旧')), '应记录一条 info 日志')
})

test('status 支持 session_id（按目标会话展示「本会话」）；list 仍忽略 session_id', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  fake.addAgent('session-3')
  fake.addAgent('session-7')
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.mark('session-7')

  const statusOutcome = await engine.command('status', 'session-7', 'session-3')
  assert.equal(statusOutcome.view.current.sessionId, 'session-7', 'status 应以 session_id 为「本会话」')
  assert.match(statusOutcome.text, /本会话：已标记/u, '「本会话」行应指向被标记的 session-7')

  const listOutcome = await engine.command('list', 'session-7', 'session-3')
  assert.equal(listOutcome.view.current.sessionId, 'session-3', 'list 忽略 session_id，仍看当前会话')
  assert.match(listOutcome.text, /本会话：未标记/u)
})

test('resolveAgent 抛 session/not-found：丢弃暂停记录、保留标记、不 followup、不无限重试', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  const store = createMemoryStore({
    marks: ['root'],
    paused: [{ sessionId: 'root', rootId: 'root', pausedAt: OFF_TIME - 60_000, hadRunning: true, attempts: 0 }],
    pauseMarks: [{ sessionId: 'root', rootId: 'root', markedAt: OFF_TIME - 60_000 }],
  })
  const engine = createEngine({ ...fake.host, store })
  fake.resolvePlan.set('root', ['not-found'])

  await engine.init()

  assert.equal(engine.pausedCount(), 0, '会话已不存在时应丢弃记录')
  assert.equal(engine.pauseMarkCount(), 0, '会话已不存在时应同时删除暂停标记')
  assert.equal(store.snapshot().paused.length, 0, 'store 记录也应删除')
  assert.equal(store.snapshot().pauseMarks.length, 0, 'store 中的暂停标记也应删除')
  assert.deepEqual(engine.markedSessions(), ['root'], 'marks 必须保留')
  assert.equal(fake.calls.followup.length, 0, '已不存在的会话不得唤醒')
  assert.ok(
    fake.calls.logs.some((entry) => entry.level === 'info' && /已不存在|归档/u.test(entry.message)),
    '应记录 info 说明',
  )

  await engine.tick()
  assert.equal(engine.pausedCount(), 0, '不得反复重试')
  assert.equal(fake.calls.followup.length, 0)
})

test('队列非空的空闲根：峰时登记 hadQueued，谷时恰好一次 followup', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'idle' })
  // 队列只存在于真实状态里；agent.inbox 仍为空，证明 hasQueued 不再依赖 inbox 回退。
  fake.states.set('root', { running: false, active: true, queue: [{ id: 'm1' }] })
  const engine = createEngine(fake.host)

  await engine.mark('root')

  assert.equal(fake.calls.cancel.length, 0, '未运行的会话不 cancel')
  assert.equal(engine.pausedCount(), 1)
  const record = fake.store.snapshot().paused[0]
  assert.equal(record.hadRunning, false)
  assert.equal(record.hadQueued, true, '队列非空应登记 hadQueued')

  fake.setNow(OFF_TIME)
  await engine.tick()
  assert.deepEqual(fake.followupIds(), ['root'], '谷时应对 hadQueued 的根唤醒一次')
  await engine.tick()
  assert.equal(fake.calls.followup.length, 1, '不得重复唤醒')
  assert.equal(engine.pausedCount(), 0)
})

test('手动 hold：谷时强制峰时，立即 cancel 运行中的根、登记记录并布下门闸；重复 hold 幂等', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.mark('root')
  assert.equal(fake.calls.cancel.length, 0, '真实谷时不暂停')
  assert.equal(engine.pausedCount(), 0)

  const stats = await engine.hold()
  assert.equal(stats.phase, 'peak')
  assert.deepEqual(fake.cancelIds(), ['root'], 'hold 应立即按峰时流程 cancel')
  assert.equal(engine.pausedCount(), 1)
  assert.equal(engine.override(), 'peak')

  const gate = engine.gateFor(fake.agents.get('root'))
  assert.ok(gate instanceof Promise, 'hold 期间被管理会话应拿到门闸')
  let gateSettled = false
  gate.then(() => { gateSettled = true })
  await flush()
  assert.equal(gateSettled, false, 'hold 期间门闸不应提前释放')

  const cancelBefore = fake.calls.cancel.length
  await engine.hold()
  assert.equal(fake.calls.cancel.length, cancelBefore, '重复 hold 不重复 cancel')
  assert.equal(engine.pausedCount(), 1, '重复 hold 不重复登记')

  const view = await engine.status('root')
  assert.equal(view.phase, 'peak', 'hold 后生效阶段为 peak')
  assert.equal(view.override, 'peak')
  assert.equal(view.next.nextPhase, 'peak', 'next 仍是真实时间的下一次阶段切换')
  const text = (await engine.command('status', undefined, 'root')).text
  assert.match(text, /手动 hold/u)
  assert.match(text, /手动覆盖：hold（\/fenggu auto 恢复自动判定）/u)
  assert.match(text, /下次自动切换/u)
})

test('手动 release：释放门闸、根恰好一次 followup 且使用 MANUAL_RELEASE_PROMPT，记录清空', async () => {
  const fake = createFakeHost({ now: PEAK_TIME })
  fake.addAgent('root', { status: 'running' })
  fake.addAgent('child', { status: 'running', parent: 'root' })
  fake.descendants.set('root', [{ kind: 'child', id: 'child', parentId: 'root', depth: 1 }])
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.mark('root')
  assert.equal(engine.pausedCount(), 2)

  const gate = engine.gateFor(fake.agents.get('child'))
  assert.ok(gate instanceof Promise, '被管理的子代理应有门闸')

  const stats = await engine.release()
  await gate

  assert.equal(stats.phase, 'off')
  assert.equal(engine.gateCount(), 0, 'release 应释放门闸')
  assert.deepEqual(fake.followupIds(), ['root'], '只唤醒根一次')
  assert.equal(fake.calls.followup[0].text, MANUAL_RELEASE_PROMPT, '手动释放必须用专用文案')
  assert.notEqual(fake.calls.followup[0].text, fake.getConfig().resumePrompt, '不得复用自动谷时文案')
  assert.equal(engine.pausedCount(), 0, '记录应清空')
  assert.equal(fake.store.snapshot().paused.length, 0)

  const view = await engine.status()
  assert.equal(view.phase, 'off', 'release 后生效阶段为 off')
  assert.equal(view.override, 'off')
  const text = (await engine.command('status', undefined, 'root')).text
  assert.match(text, /手动 release/u)
  assert.match(text, /手动覆盖：release（\/fenggu auto 恢复自动判定）/u)

  await engine.release()
  assert.equal(fake.calls.followup.length, 1, '重复 release 不重复 followup')
})

test('手动 release：根会话在门闸等待中时也用 MANUAL_RELEASE_PROMPT 补发一次唤醒', async () => {
  const fake = createFakeHost({ now: PEAK_TIME })
  const root = fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)
  await engine.mark('root')
  assert.equal(engine.pausedCount(), 1)

  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise)

  const stats = await engine.release()
  await gate

  assert.equal(stats.phase, 'off')
  assert.equal(fake.calls.followup.length, 1, '门闸放行的根应补发一次唤醒')
  assert.equal(fake.calls.followup[0].text, MANUAL_RELEASE_PROMPT, '手动 release 必须用专用文案')
  assert.equal(engine.pausedCount(), 0, '记录应清空')
  assert.equal(engine.gateCount(), 0, 'release 应释放门闸')
})

test('手动 auto：清除覆盖回到真实阶段，不重复 followup', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  fake.addAgent('root', { status: 'idle' })
  fake.states.set('root', { running: false, active: true, queue: ['m1'] })
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.mark('root')

  await engine.hold()
  assert.equal(engine.override(), 'peak')
  assert.equal(engine.pausedCount(), 1)

  await engine.release()
  assert.equal(fake.calls.followup.length, 1)
  assert.equal(fake.calls.followup[0].text, MANUAL_RELEASE_PROMPT)
  assert.equal(engine.override(), 'off')

  const stats = await engine.auto()
  assert.equal(stats.phase, 'off', '真实时间是谷时')
  assert.equal(engine.override(), null)
  const view = await engine.status()
  assert.equal(view.phase, 'off')
  assert.equal(view.override, null)
  assert.equal(fake.calls.followup.length, 1, 'auto 不得重复唤醒')
})

test('手动覆盖不持久化：新引擎实例 init 后没有覆盖，回到自动判定', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.hold()
  assert.equal((await engine.status()).phase, 'peak')
  assert.equal(fake.store.snapshot().paused.length, 0, '没有标记时 hold 不产生暂停记录')
  assert.deepEqual(Object.keys(fake.store.snapshot()).sort(), ['marks', 'pauseMarks', 'paused'], 'store 中不应出现 override 字段')

  const second = createEngine(fake.host)
  await second.init()
  const view = await second.status()
  assert.equal(view.override, null, '新实例没有手动覆盖')
  assert.equal(view.phase, 'off', '新实例按真实时间判定（谷时）')
})

test('enabled=false 时 hold/release 只改覆盖值，不产生任何 cancel / followup', async () => {
  const fake = createFakeHost({ now: OFF_TIME, config: { enabled: false } })
  fake.addAgent('root', { status: 'running' })
  fake.states.set('root', { running: false, active: true, queue: ['m1'] })
  const engine = createEngine(fake.host)
  await engine.mark('root')

  await engine.hold()
  assert.equal(engine.override(), 'peak')
  assert.equal(fake.calls.cancel.length, 0)
  assert.equal(fake.calls.followup.length, 0)
  assert.equal(engine.pausedCount(), 0)

  await engine.release()
  assert.equal(engine.override(), 'off')
  assert.equal(fake.calls.followup.length, 0)
})

test('命令入口：/fenggu hold / release / auto 改变生效阶段并渲染覆盖标记', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  fake.addAgent('session-3', { status: 'running' })
  const engine = createEngine(fake.host)
  await engine.init()

  const held = await engine.command('hold', undefined, 'session-3')
  assert.equal(held.ok, true)
  assert.equal(held.view.phase, 'peak')
  assert.match(held.text, /手动 hold/u)

  const released = await engine.command('release', undefined, 'session-3')
  assert.equal(released.ok, true)
  assert.equal(released.view.phase, 'off')
  assert.match(released.text, /手动 release/u)

  const restored = await engine.command('auto', undefined, 'session-3')
  assert.equal(restored.ok, true)
  assert.equal(restored.view.phase, 'off')
  assert.equal(restored.view.override, null)
  assert.match(restored.text, /已恢复自动判定/u)
})

test('mark 使用生效阶段：release（强制谷时）下标记 running 会话不暂停', async () => {
  const fake = createFakeHost({ now: PEAK_TIME })
  fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.release()
  assert.equal(fake.calls.followup.length, 0)

  const outcome = await engine.command('mark', 'root', 'root')
  assert.equal(fake.calls.cancel.length, 0, 'release 生效时不得 cancel')
  assert.equal(engine.pausedCount(), 0, 'release 生效时不得登记暂停记录')
  assert.equal(engine.pauseMarkCount(), 0, 'release 生效时不得置暂停标记')
  assert.match(outcome.text, /当前是谷时：本次不会暂停任何会话/u, '文案必须与生效阶段一致')
  assert.doesNotMatch(outcome.text, /已被立即中止/u)
})

test('mark 使用生效阶段：hold（强制峰时）下标记 running 会话立即暂停', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.hold()

  const outcome = await engine.command('mark', 'root', 'root')
  assert.equal(fake.calls.cancel.length, 1, 'hold 生效时应立即 cancel')
  assert.equal(engine.pausedCount(), 1, 'hold 生效时应登记暂停记录')
  assert.equal(engine.pauseMarkCount(), 1, 'hold 生效时应置暂停标记')
  assert.match(outcome.text, /已被立即中止，并已登记为谷时恢复/u, '文案必须与生效阶段一致')
  assert.match(outcome.text, /当前 峰时/u)

  await engine.auto()
  assert.equal(engine.override(), null)
  assert.equal((await engine.status()).phase, 'off', 'auto 后回到真实谷时')
})

test('未知动作提示包含 hold / release / auto', async () => {
  const fake = createFakeHost({ now: OFF_TIME })
  const engine = createEngine(fake.host)
  const outcome = await engine.command('nope', undefined, 'session-1')
  assert.equal(outcome.ok, false)
  assert.match(outcome.text, /可用 status \/ mark \/ unmark \/ list \/ hold \/ release \/ auto/u)
})

test('unmark：hadQueued 的根在峰时被取消标记时立即放行一次', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'idle' })
  fake.states.set('root', { running: false, active: true, queue: ['m1'] })
  const engine = createEngine(fake.host)

  await engine.mark('root')
  assert.equal(engine.pausedCount(), 1)
  assert.equal(engine.pauseMarkCount(), 1)

  await engine.unmark('root')
  assert.deepEqual(fake.followupIds(), ['root'], 'hadQueued 的根应被立即放行一次')
  assert.equal(fake.calls.followup[0].text, UNMARK_RELEASE_PROMPT)
  assert.equal(engine.pausedCount(), 0)
  assert.equal(engine.pauseMarkCount(), 0, 'unmark 应同时删除暂停标记')
})

test('暂停标记：峰时冻结 running 与队列非空的会话都会置位（内存 + store，幂等）', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'running' })
  fake.addAgent('child', { status: 'idle', parent: 'root' })
  fake.states.set('child', { running: false, active: true, queue: [{ id: 'm1' }] })
  fake.descendants.set('root', [{ kind: 'child', id: 'child', parentId: 'root', depth: 1 }])
  const engine = createEngine(fake.host)

  await engine.mark('root')

  assert.equal(engine.pauseMarkCount(), 2, 'running 与队列非空的会话都应置位')
  assert.deepEqual(fake.store.snapshot().pauseMarks.map((mark) => mark.sessionId).sort(), ['child', 'root'])
  assert.deepEqual(fake.store.calls.savePauseMark.slice().sort(), ['child', 'root'])
  for (const mark of fake.store.snapshot().pauseMarks) {
    assert.equal(mark.rootId, 'root')
    assert.equal(mark.markedAt, PEAK_TIME)
  }

  const savesBefore = fake.store.calls.savePauseMark.length
  await engine.tick()
  assert.equal(fake.store.calls.savePauseMark.length, savesBefore, '重复 tick 不得重复写暂停标记')

  assert.equal((await engine.status()).pauseMarks.length, 2, 'status 视图应包含暂停标记')
  const statusText = (await engine.command('status', undefined, 'root')).text
  assert.match(statusText, /暂停标记：2 个会话（child、root）/u)
})

test('暂停标记：门闸等待中的会话不登记也不置位', async () => {
  const fake = createFakeHost()
  const root = fake.addAgent('root', { status: 'idle' })
  const engine = createEngine(fake.host)
  await engine.mark('root')
  assert.equal(engine.pausedCount(), 0, '空闲无队列的会话不登记')

  const gate = engine.gateFor(root)
  assert.ok(gate instanceof Promise)
  // 门闸已存在后会话开始运行：pauseRoot 必须跳过它，不登记、不置位、不 cancel。
  root.status = 'running'
  fake.states.set('root', { running: true, active: true, queue: [] })
  await engine.tick()
  assert.equal(engine.pausedCount(), 0)
  assert.equal(engine.pauseMarkCount(), 0)
  assert.equal(fake.calls.cancel.length, 0)
})

test('暂停标记决定是否唤醒：带标记 → 一次 followup 且保留标记；无标记 → 不唤醒', async () => {
  const withMark = createMemoryStore({
    marks: ['root'],
    paused: [{ sessionId: 'root', rootId: 'root', pausedAt: PEAK_TIME, hadRunning: true, attempts: 0 }],
    pauseMarks: [{ sessionId: 'root', rootId: 'root', markedAt: PEAK_TIME }],
  })
  const fakeWith = createFakeHost({ now: OFF_TIME, store: withMark })
  fakeWith.addAgent('root')
  const engineWith = createEngine({ ...fakeWith.host, store: withMark })
  await engineWith.init()

  assert.deepEqual(fakeWith.followupIds(), ['root'], '带暂停标记应唤醒一次')
  assert.match(fakeWith.calls.followup[0].text, /请从中断处继续/u)
  assert.equal(engineWith.pausedCount(), 0, '暂停记录应删除')
  assert.equal(engineWith.pauseMarkCount(), 1, 'followup 后暂停标记应保留')
  assert.deepEqual(fakeWith.store.snapshot().pauseMarks.map((mark) => mark.sessionId), ['root'])
  await engineWith.tick()
  assert.equal(fakeWith.calls.followup.length, 1, '不得重复唤醒')

  await engineWith.unmark('root')
  assert.equal(engineWith.pauseMarkCount(), 0, 'unmark 应清掉 followup 后仍保留的暂停标记')
  assert.deepEqual(fakeWith.store.snapshot().pauseMarks, [], 'store 中的暂停标记也应删除')

  const withoutMark = createMemoryStore({
    marks: ['root'],
    paused: [{ sessionId: 'root', rootId: 'root', pausedAt: PEAK_TIME, hadRunning: true, attempts: 0 }],
  })
  const fakeWithout = createFakeHost({ now: OFF_TIME, store: withoutMark })
  fakeWithout.addAgent('root')
  const engineWithout = createEngine({ ...fakeWithout.host, store: withoutMark })
  await engineWithout.init()

  assert.equal(fakeWithout.calls.followup.length, 0, '无暂停标记（任务已完成）不得唤醒')
  assert.equal(engineWithout.pausedCount(), 0, '记录仍应删除')
  assert.equal(engineWithout.pauseMarkCount(), 0)
})

test('turn/end completed：撤销暂停标记与暂停记录，谷时不再唤醒', async () => {
  const fake = createFakeHost()
  fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)
  await engine.mark('root')
  assert.equal(engine.pauseMarkCount(), 1)
  assert.equal(engine.pausedCount(), 1)

  assert.equal(await engine.onSessionTurnEnd('root', { kind: 'completed' }), true)
  assert.equal(engine.pauseMarkCount(), 0, 'completed 应撤销暂停标记')
  assert.equal(engine.pausedCount(), 0, 'completed 应删除暂停记录')
  assert.deepEqual(fake.store.snapshot().pauseMarks, [])
  assert.deepEqual(fake.store.calls.deletePauseMark, ['root'], '应调用 store.deletePauseMark')
  assert.ok(fake.calls.logs.some((entry) => entry.message.includes('任务已完成')), '应记录 info')

  fake.setNow(OFF_TIME)
  await engine.tick()
  assert.equal(fake.calls.followup.length, 0, '已完成任务谷时不得唤醒')
})

test('turn/end aborted(user)：撤销标记与记录；aborted(hook)/parent/disposed/blocked/error 不撤销', async () => {
  const setup = async () => {
    const fake = createFakeHost()
    fake.addAgent('root', { status: 'running' })
    const engine = createEngine(fake.host)
    await engine.mark('root')
    assert.equal(engine.pauseMarkCount(), 1)
    assert.equal(engine.pausedCount(), 1)
    return { fake, engine }
  }

  const userStopped = await setup()
  assert.equal(await userStopped.engine.onSessionTurnEnd('root', { kind: 'aborted', reason: { kind: 'user' } }), true)
  assert.equal(userStopped.engine.pauseMarkCount(), 0, '用户停止应撤销暂停标记')
  assert.equal(userStopped.engine.pausedCount(), 0, '用户停止应删除暂停记录')
  userStopped.fake.setNow(OFF_TIME)
  await userStopped.engine.tick()
  assert.equal(userStopped.fake.calls.followup.length, 0, '用户停止后谷时不得唤醒')

  const hookPaused = await setup()
  assert.equal(
    await hookPaused.engine.onSessionTurnEnd('root', { kind: 'aborted', reason: { kind: 'hook', reason: 'fenggu:peak' } }),
    false,
    '我们自己的 hook 暂停不得撤销',
  )
  assert.equal(hookPaused.engine.pauseMarkCount(), 1)
  assert.equal(hookPaused.engine.pausedCount(), 1)
  hookPaused.fake.setNow(OFF_TIME)
  await hookPaused.engine.tick()
  assert.equal(hookPaused.fake.calls.followup.length, 1, 'hook 暂停在谷时仍应唤醒一次')
  assert.equal(hookPaused.engine.pauseMarkCount(), 1, '唤醒后暂停标记保留')

  for (const reason of [
    { kind: 'aborted', reason: { kind: 'parent' } },
    { kind: 'aborted', reason: { kind: 'disposed' } },
    { kind: 'blocked' },
    { kind: 'error', error: { message: 'x', code: 'x' } },
  ]) {
    const { engine } = await setup()
    assert.equal(await engine.onSessionTurnEnd('root', reason), false, `${JSON.stringify(reason)} 不得撤销`)
    assert.equal(engine.pauseMarkCount(), 1)
    assert.equal(engine.pausedCount(), 1)
  }

  const noMark = createFakeHost({ now: OFF_TIME })
  const engineNoMark = createEngine(noMark.host)
  assert.equal(await engineNoMark.onSessionTurnEnd('ghost', { kind: 'completed' }), false, '无标记会话完成不得有副作用')
  assert.equal(noMark.store.calls.deletePauseMark.length, 0)
  assert.equal(noMark.store.calls.deletePaused.length, 0)
})

test('暂停标记 stale：init 丢弃 25 小时前的标记，近期标记与调度标记保留', async () => {
  const now = OFF_TIME
  const stale = { sessionId: 'old', rootId: 'root', markedAt: now - 25 * 3600 * 1000 }
  const recent = { sessionId: 'recent', rootId: 'root', markedAt: now - 3600 * 1000 }
  assert.ok(now - stale.markedAt > STALE_RECORD_MS)
  const store = createMemoryStore({ marks: ['root'], pauseMarks: [stale, recent] })
  const fake = createFakeHost({ now, store })
  const engine = createEngine({ ...fake.host, store })

  await engine.init()

  assert.equal(engine.pauseMarkCount(), 1, '只应保留近期暂停标记')
  assert.deepEqual(store.snapshot().pauseMarks.map((mark) => mark.sessionId), ['recent'])
  assert.deepEqual(store.snapshot().marks, ['root'], '调度标记不受影响')
  assert.ok(fake.calls.logs.some((entry) => entry.level === 'info' && entry.message.includes('陈旧暂停标记')))
})

test('release + agent/created：新 Agent 出现时补恢复使用 MANUAL_RELEASE_PROMPT', async () => {
  const fake = createFakeHost({ now: PEAK_TIME })
  fake.addAgent('root', { status: 'running' })
  const engine = createEngine(fake.host)
  await engine.init()
  await engine.mark('root')
  assert.equal(engine.pausedCount(), 1)

  fake.agents.delete('root')
  await engine.release()
  assert.equal(engine.pausedCount(), 1, '不可达时 release 保留记录')
  assert.equal(fake.calls.followup.length, 0)

  const revived = fake.addAgent('root')
  await engine.onAgentCreated(revived)
  assert.equal(fake.calls.followup.length, 1)
  assert.equal(fake.calls.followup[0].text, MANUAL_RELEASE_PROMPT, '手动 release 覆盖下必须用手动释放文案')
  assert.equal(engine.pausedCount(), 0)
})
