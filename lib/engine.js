/**
 * 峰谷调度状态机。
 *
 * 本模块**不 import 任何 DSH 包**：所有宿主能力（时钟、会话注册表、会话状态、
 * 冷会话恢复、子代理枚举、goal、持久化、日志、注入与唤醒）都通过 `createEngine(host)`
 * 注入，因此可以用 fake host + 可控时钟完整单测。
 *
 * 三条不变量（与 README 的「行为契约」一致）：
 * 1. **暂停用门闸而不是 reject**：峰时 `gateFor()` 返回一个未决 promise，谷时释放；
 *    `agent/pre-step` 的监听器 await 它，因此会话的 inbox 消息不会被丢弃。
 * 2. **只动被标记的会话**：`managed()` 为 false 的会话不产生任何 cancel / inject / followup。
 * 3. **恢复是幂等的**：`settle()` 可以在 tick 与 `agent/created` 两条路径上重复进入，
 *    只有成功结算才删除记录；失败则保留记录并累计 `attempts` 以便重试。
 *
 * @module dsh-plugin-fenggu/lib/engine
 */

import {
  OFF,
  PEAK,
  describeNextBoundary,
  normalizeConfig,
  phaseAt,
} from './core.js'
import { renderActionText, renderOverrideText, renderQueryText } from './render.js'

/** 取消标记时用于立即放行的提示词（与谷时恢复提示词区分，避免误报「谷时已开始」）。 */
export const UNMARK_RELEASE_PROMPT = '（峰谷调度）该会话已取消峰时标记，峰时暂停已解除，请继续未完成的工作。'

/** 手动 `release` 解除暂停时的提示词：不能复用谷时 `resumePrompt`（否则会误报「谷时已开始」）。 */
export const MANUAL_RELEASE_PROMPT = '（峰谷调度）手动暂停已解除，请从中断处继续完成原任务；已完成的步骤不要重做。'

/**
 * 恢复失败的**逐次告警上限**（不是重试上限）：
 * 前 N 次失败逐次 `warn`，之后静默继续按 tick 重试，暂停记录永不因失败而删除。
 */
export const RESTORE_WARN_LIMIT = 10

/** 陈旧暂停记录的判定阈值：`pausedAt` 早于 `now - 24h` 的记录在启动时丢弃（重启恢复只保留近 24h）。 */
export const STALE_RECORD_MS = 24 * 3600 * 1000

/** 祖先链遍历深度上限，用于防环与防御异常深的后代树。 */
const MAX_ANCESTOR_DEPTH = 64

/** 无操作日志器。 */
const SILENT_LOGGER = Object.freeze({
  info() {},
  warn() {},
  error() {},
})

/**
 * 把宿主给的日志器归一化为 `{info, warn, error}`，任何异常都不影响主流程。
 * @param {unknown} logger - 宿主日志器。
 * @returns {{info: Function, warn: Function, error: Function}} 归一化日志器。
 */
function normalizeLogger(logger) {
  if (logger === undefined || logger === null) return SILENT_LOGGER
  const wrap = (level) => (...args) => {
    try {
      const method = logger[level]
      if (typeof method === 'function') method.apply(logger, args)
    } catch {
      /* 日志失败不能影响调度。 */
    }
  }
  return { info: wrap('info'), warn: wrap('warn'), error: wrap('error') }
}

/**
 * 把任意值归一化为可持久化的暂停记录。
 * @param {object} record - 原始记录。
 * @returns {object | undefined} 归一化记录；缺少 `sessionId` 时返回 `undefined`。
 */
function normalizeRecord(record) {
  if (record === null || typeof record !== 'object') return undefined
  const sessionId = typeof record.sessionId === 'string' && record.sessionId.length > 0 ? record.sessionId : undefined
  if (sessionId === undefined) return undefined
  const goal = record.goal !== null && typeof record.goal === 'object'
    && typeof record.goal.id === 'string' && Number.isFinite(record.goal.revision)
    ? { id: record.goal.id, revision: Number(record.goal.revision) }
    : undefined
  return {
    sessionId,
    rootId: typeof record.rootId === 'string' && record.rootId.length > 0 ? record.rootId : sessionId,
    pausedAt: Number.isFinite(record.pausedAt) ? Number(record.pausedAt) : 0,
    hadRunning: record.hadRunning === true,
    hadQueued: record.hadQueued === true,
    attempts: Number.isFinite(record.attempts) ? Number(record.attempts) : 0,
    ...goal === undefined ? {} : { goal },
  }
}

/**
 * 把任意值归一化为暂停标记（内存结构 `state.pauseMarks`；存储表名为 `pause_marks`）。
 * @param {object} record - 原始记录。
 * @returns {{sessionId: string, rootId: string, markedAt: number} | undefined} 归一化标记。
 */
function normalizePauseMark(record) {
  if (record === null || typeof record !== 'object') return undefined
  const sessionId = typeof record.sessionId === 'string' && record.sessionId.length > 0 ? record.sessionId : undefined
  if (sessionId === undefined) return undefined
  return {
    sessionId,
    rootId: typeof record.rootId === 'string' && record.rootId.length > 0 ? record.rootId : sessionId,
    markedAt: Number.isFinite(record.markedAt) ? Number(record.markedAt) : 0,
  }
}

/**
 * 该 `turn/end` 原因是否应撤销暂停标记。
 *
 * 我们自己的峰时暂停用 `{kind:'hook', reason:'fenggu:peak'}` 取消回合，**不能**撤销；
 * 用户点停止（`aborted` + `user`）与正常完成（`completed`）才代表这次执行不再需要唤醒。
 * @param {object | undefined} reason - `event.data.reason`。
 * @returns {boolean} 是否撤销。
 */
export function shouldRevokePauseMark(reason) {
  if (reason === null || typeof reason !== 'object') return false
  if (reason.kind === 'completed') return true
  return reason.kind === 'aborted' && reason.reason?.kind === 'user'
}

/**
 * 创建峰谷调度发动机。
 * @param {object} host - 宿主适配器。
 * @param {() => number} host.now - 当前毫秒时间戳（测试可注入可控时钟）。
 * @param {() => object} host.readConfig - 读取实时原始配置（上限每 tick 一次）。
 * @param {(sessionId: string) => object | undefined} [host.getAgent] - 取存活 Agent。
 * @param {() => object[]} [host.listAgents] - 列出存活 Agent。
 * @param {(sessionId: string, signal: AbortSignal) => Promise<{running?: boolean, active?: boolean, queue?: unknown[]} | undefined>} [host.sessionState] - 读被动会话状态。
 * @param {(sessionId: string) => Promise<object | undefined>} [host.resolveAgent] - 冷会话恢复。
 * @param {(sessionId: string) => Promise<object[]>} [host.listDescendants] - 子代理后代枚举。
 * @param {{get: Function, pause: Function, resume: Function}} [host.goals] - goal 服务。
 * @param {{load?: Function, loadPauseMarks?: Function, saveMark?: Function, deleteMark?: Function, savePaused?: Function, deletePaused?: Function, savePauseMark?: Function, deletePauseMark?: Function}} [host.store] - 持久化。
 * @param {{info?: Function, warn?: Function, error?: Function}} [host.logger] - 日志器。
 * @param {(agent: object, text: string) => void} [host.followup] - 唤醒会话（入队并唤醒）。
 * @param {(agent: object, text: string) => void} [host.inject] - 只入 next-step 不唤醒。
 * @returns {object} 发动机实例。
 */
export function createEngine(host) {
  if (host === null || typeof host !== 'object' || typeof host.now !== 'function') {
    throw new TypeError('createEngine(host) 需要 host.now()')
  }
  const log = normalizeLogger(host.logger)
  const state = {
    /** @type {Set<string>} */
    marks: new Set(),
    /** @type {Map<string, object>} */
    paused: new Map(),
    /** @type {Map<string, {sessionId: string, rootId: string, markedAt: number}>} 暂停标记（与调度标记 marks 分离）。 */
    pauseMarks: new Map(),
    /** @type {Map<string, string>} */
    ancestors: new Map(),
    /** @type {Map<string, Set<string>>} */
    children: new Map(),
    /** @type {Map<string, {promise: Promise<void>, resolve: () => void, createdAt: number}>} */
    gates: new Map(),
    /** @type {Set<string>} */
    restoring: new Set(),
    /** @type {Set<string>} */
    warned: new Set(),
    disposed: false,
    /** @type {'peak' | 'off' | null} 手动阶段覆盖（仅内存，不持久化）。 */
    override: null,
    /** @type {'peak' | 'off' | null} */
    lastPhase: null,
  }

  /**
   * 生命周期信号：用于取消被动的会话状态读取；`dispose()` 时中止。
   * 真实 `sessionController.state(request, signal)` 会无条件 `signal.throwIfAborted()`，
   * 因此这里必须提供一个永不缺失的 AbortSignal。
   */
  const lifecycle = new AbortController()

  /** @type {ReturnType<typeof normalizeConfig>} */
  let cfg = normalizeConfig({})

  /**
   * 读取宿主配置；任何异常都退化为默认配置。
   * @returns {object} 原始配置。
   */
  function rawConfig() {
    try {
      const value = typeof host.readConfig === 'function' ? host.readConfig() : {}
      return value !== null && typeof value === 'object' ? value : {}
    } catch (error) {
      log.warn('读取配置失败，本次使用默认配置', error)
      return {}
    }
  }

  /**
   * 重新读取并归一化配置。
   * @returns {ReturnType<typeof normalizeConfig>} 归一化配置。
   */
  function refresh() {
    cfg = normalizeConfig(rawConfig())
    return cfg
  }

  /**
   * 当前**生效阶段**：手动覆盖优先，否则按真实时间判定。
   * `tick()` / `gateFor()` / `onAgentCreated()` / `status()` 全部走这里。
   * @param {number} now - 当前毫秒时间戳。
   * @returns {'peak' | 'off'} 生效阶段。
   */
  function effectivePhase(now) {
    return state.override === null ? phaseAt(now, cfg) : state.override
  }

  /**
   * 记录一次告警（同一个 key 只告警一次）。
   * @param {string} key - 去重键。
   * @param {string} message - 告警文本。
   * @param {unknown} [error] - 附带错误。
   */
  function warnOnce(key, message, error) {
    if (state.warned.has(key)) return
    state.warned.add(key)
    if (error === undefined) log.warn(message)
    else log.warn(message, error)
  }

  /**
   * 安全取存活 Agent。
   * @param {string} sessionId - 会话 ID。
   * @returns {object | undefined} Agent。
   */
  function getAgent(sessionId) {
    if (typeof host.getAgent !== 'function') return undefined
    try {
      return host.getAgent(sessionId) ?? undefined
    } catch (error) {
      warnOnce(`getAgent:${sessionId}`, `读取会话 ${sessionId} 的 Agent 失败`, error)
      return undefined
    }
  }

  /**
   * 安全列出存活 Agent。
   * @returns {object[]} Agent 列表。
   */
  function listAgents() {
    if (typeof host.listAgents !== 'function') return []
    try {
      const value = host.listAgents()
      return Array.isArray(value) ? value : []
    } catch (error) {
      warnOnce('listAgents', '列出存活 Agent 失败', error)
      return []
    }
  }

  /**
   * 记住「子 → 父」关系（幂等）。
   * @param {string} childId - 子会话 ID。
   * @param {string} parentId - 父会话 ID。
   */
  function rememberParent(childId, parentId) {
    if (typeof childId !== 'string' || typeof parentId !== 'string') return
    if (childId === parentId || childId.length === 0 || parentId.length === 0) return
    state.ancestors.set(childId, parentId)
    let siblings = state.children.get(parentId)
    if (siblings === undefined) {
      siblings = new Set()
      state.children.set(parentId, siblings)
    }
    siblings.add(childId)
  }

  /**
   * 取父会话 ID：先查内存表，再回落到存活 Agent 的 `session.header.parentSession`。
   * @param {string} sessionId - 会话 ID。
   * @returns {string | undefined} 父会话 ID。
   */
  function parentOf(sessionId) {
    const known = state.ancestors.get(sessionId)
    if (typeof known === 'string' && known.length > 0) return known
    const agent = getAgent(sessionId)
    const parent = agent?.session?.header?.parentSession
    if (typeof parent === 'string' && parent.length > 0) {
      rememberParent(sessionId, parent)
      return parent
    }
    return undefined
  }

  /**
   * 沿父链求根会话 ID（防环）。
   * @param {string} sessionId - 会话 ID。
   * @returns {string} 根会话 ID。
   */
  function rootOf(sessionId) {
    let cursor = sessionId
    const seen = new Set([sessionId])
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
      const parent = parentOf(cursor)
      if (parent === undefined) return cursor
      if (seen.has(parent)) return cursor
      seen.add(parent)
      cursor = parent
    }
    return cursor
  }

  /**
   * 判定会话是否处于管理范围：自身被标记，或（允许时）祖先链上有被标记的会话。
   * @param {string} sessionId - 会话 ID。
   * @returns {boolean} 是否管理。
   */
  function managed(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    if (state.disposed) return false
    if (state.marks.has(sessionId)) return true
    if (cfg.pauseSubagents === false) return false
    let cursor = sessionId
    const seen = new Set([sessionId])
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
      const parent = parentOf(cursor)
      if (parent === undefined || seen.has(parent)) return false
      if (state.marks.has(parent)) return true
      seen.add(parent)
      cursor = parent
    }
    return false
  }

  /**
   * 读被动会话状态；失败时退化为 `undefined`。
   * @param {string} sessionId - 会话 ID。
   * @returns {Promise<{running: boolean, active: boolean, queued: number} | undefined>} 归一化状态。
   */
  async function readState(sessionId) {
    if (typeof host.sessionState !== 'function') return undefined
    try {
      const raw = await host.sessionState(sessionId, lifecycle.signal)
      if (raw === null || typeof raw !== 'object') return undefined
      const queue = Array.isArray(raw.queue) ? raw.queue.length : 0
      return { running: raw.running === true, active: raw.active === true, queued: queue }
    } catch (error) {
      warnOnce(`state:${sessionId}`, `读取会话 ${sessionId} 的状态失败`, error)
      return undefined
    }
  }

  /**
   * 判断会话当前是否在跑。
   * @param {object | undefined} agent - 存活 Agent。
   * @param {string} sessionId - 会话 ID。
   * @returns {Promise<boolean>} 是否运行中。
   */
  async function isRunning(agent, sessionId) {
    if (agent !== undefined && agent.status === 'running') return true
    const snapshot = await readState(sessionId)
    return snapshot?.running === true
  }

  /**
   * 判断会话是否有排队待处理输入。
   * @param {string} sessionId - 会话 ID。
   * @param {object | undefined} agent - 存活 Agent。
   * @returns {Promise<boolean>} 是否有排队输入。
   */
  async function hasQueued(sessionId, agent) {
    const snapshot = await readState(sessionId)
    if (snapshot !== undefined) return snapshot.queued > 0
    const inbox = agent?.inbox
    if (inbox === undefined) return false
    const nextTurn = Array.isArray(inbox.nextTurn) ? inbox.nextTurn.length : 0
    const nextStep = Array.isArray(inbox.nextStep) ? inbox.nextStep.length : 0
    return nextTurn + nextStep > 0
  }

  /**
   * 取（或创建）某会话的门闸。
   * @param {string} sessionId - 会话 ID。
   * @returns {{promise: Promise<void>, resolve: () => void, createdAt: number}} 门闸条目。
   */
  function ensureGate(sessionId) {
    const existing = state.gates.get(sessionId)
    if (existing !== undefined) return existing
    let resolve = () => {}
    const promise = new Promise((settle) => {
      resolve = () => { settle() }
    })
    const entry = { promise, resolve, createdAt: host.now() }
    state.gates.set(sessionId, entry)
    return entry
  }

  /**
   * 释放单个门闸。
   * @param {string} sessionId - 会话 ID。
   * @returns {boolean} 是否真的释放了一个门闸。
   */
  function releaseGate(sessionId) {
    const entry = state.gates.get(sessionId)
    if (entry === undefined) return false
    state.gates.delete(sessionId)
    try {
      entry.resolve()
    } catch (error) {
      log.warn(`释放 ${sessionId} 的门闸失败`, error)
    }
    return true
  }

  /**
   * 释放全部门闸，并返回本次释放的会话集合（即谷时到达时仍在等待的会话）。
   * @returns {Set<string>} 本次释放的会话 ID 集合。
   */
  function releaseAllGates() {
    const released = new Set()
    for (const sessionId of [...state.gates.keys()]) {
      if (releaseGate(sessionId)) released.add(sessionId)
    }
    return released
  }

  /**
   * 中止一个会话正在跑的回合（保留 inbox）。
   * @param {object | undefined} agent - 存活 Agent。
   * @param {string} sessionId - 会话 ID。
   * @returns {boolean} 是否发出了取消。
   */
  function cancelAgent(agent, sessionId) {
    if (agent === undefined || typeof agent.cancel !== 'function') {
      warnOnce(`cancel:${sessionId}`, `无法中止 ${sessionId}：没有可用的存活 Agent（记录保留，谷时再恢复）`)
      return false
    }
    try {
      agent.cancel({ kind: 'hook', reason: 'fenggu:peak' }, { keepInbox: true })
      return true
    } catch (error) {
      log.warn(`中止 ${sessionId} 失败`, error)
      return false
    }
  }

  /**
   * 安全读取 goal。
   * @param {object} agent - 存活 Agent。
   * @param {string} sessionId - 会话 ID。
   * @returns {object | undefined} GoalView。
   */
  function readGoal(agent, sessionId) {
    if (host.goals === undefined || host.goals === null) return undefined
    try {
      return host.goals.get(agent) ?? undefined
    } catch (error) {
      warnOnce(`goal:${sessionId}`, `读取会话 ${sessionId} 的 goal 失败（可能不是注册表中的存活实例）`, error)
      return undefined
    }
  }

  /**
   * 保存暂停记录（失败只告警）。
   * @param {object} record - 暂停记录。
   * @returns {Promise<void>} 完成。
   */
  async function saveRecord(record) {
    const plain = {
      sessionId: record.sessionId,
      rootId: record.rootId,
      pausedAt: record.pausedAt,
      hadRunning: record.hadRunning === true,
      hadQueued: record.hadQueued === true,
      attempts: record.attempts ?? 0,
      ...record.goal === undefined ? {} : { goal: { id: record.goal.id, revision: record.goal.revision } },
    }
    try {
      await host.store?.savePaused?.(plain)
    } catch (error) {
      log.warn(`保存会话 ${record.sessionId} 的暂停记录失败`, error)
    }
  }

  /**
   * 删除暂停记录（先删内存，再删持久化）。
   * @param {string} sessionId - 会话 ID。
   * @param {string} reason - 删除原因（写入日志）。
   * @returns {Promise<void>} 完成。
   */
  async function dropRecord(sessionId, reason) {
    const existed = state.paused.delete(sessionId)
    if (!existed) return
    try {
      await host.store?.deletePaused?.(sessionId)
    } catch (error) {
      log.warn(`删除会话 ${sessionId} 的暂停记录失败`, error)
    }
    log.info(`清除会话 ${sessionId} 的暂停记录：${reason}`)
  }

  /**
   * 置位暂停标记（只在峰时真正冻结了一个需要恢复的会话时调用）。
   *
   * 幂等：已存在时保留原 `markedAt`；`dryRun` 下不置位。仅写内存 + store，不写调度标记。
   * @param {string} sessionId - 会话 ID。
   * @param {string} rootId - 所属根会话 ID。
   * @returns {Promise<boolean>} 是否新置位。
   */
  async function markPause(sessionId, rootId) {
    if (state.paused.get(sessionId) === undefined) return false
    if (state.pauseMarks.has(sessionId)) return false
    const record = { sessionId, rootId: typeof rootId === 'string' && rootId.length > 0 ? rootId : sessionId, markedAt: host.now() }
    state.pauseMarks.set(sessionId, record)
    try {
      await host.store?.savePauseMark?.(record)
    } catch (error) {
      log.warn(`保存会话 ${sessionId} 的暂停标记失败`, error)
    }
    log.info(`已置位会话 ${sessionId} 的暂停标记（谷时将据此决定是否唤醒）`)
    return true
  }

  /**
   * 删除暂停标记（先删内存，再删持久化）。
   * @param {string} sessionId - 会话 ID。
   * @returns {Promise<boolean>} 是否真的删除了一个标记。
   */
  async function unmarkPause(sessionId) {
    const existed = state.pauseMarks.delete(sessionId)
    if (!existed) return false
    try {
      await host.store?.deletePauseMark?.(sessionId)
    } catch (error) {
      log.warn(`删除会话 ${sessionId} 的暂停标记失败`, error)
    }
    return true
  }

  /**
   * 解析（必要时冷恢复）一个会话的 Agent。
   *
   * 失败**不吞错**：返回 `{error}` 让 `settle()` 能按错误码区分
   * `session/not-found`（会话已不存在/归档，应丢弃记录）与其它可重试错误。
   * @param {string} sessionId - 会话 ID。
   * @returns {Promise<{agent?: object, error?: object}>} 解析结果。
   */
  async function resolve(sessionId) {
    const live = getAgent(sessionId)
    if (live !== undefined) return { agent: live }
    if (typeof host.resolveAgent !== 'function') {
      return { error: { code: 'session/unresolvable', message: '宿主未提供 resolveAgent' } }
    }
    try {
      const result = await host.resolveAgent(sessionId)
      if (result === null || typeof result !== 'object') {
        return { error: { code: 'session/unresolvable', message: 'resolveAgent 未返回对象' } }
      }
      if (result.agent !== undefined && result.agent !== null) return { agent: result.agent }
      if (result.error !== undefined && result.error !== null) return { error: result.error }
      if (typeof result.id === 'string') return { agent: result }
      return { error: { code: 'session/unresolvable', message: 'resolveAgent 返回了无法识别的结果' } }
    } catch (error) {
      return { error: error !== null && typeof error === 'object' ? error : { code: 'session/resolve-failed', message: String(error) } }
    }
  }

  /**
   * 枚举一个根会话及其全部后代（子代理服务 + 祖先表 + 存活 Agent 交叉验证）。
   * @param {string} rootId - 根会话 ID。
   * @returns {Promise<Set<string>>} 会话 ID 集合（含根）。
   */
  async function collectSessions(rootId) {
    const collected = new Set([rootId])
    if (typeof host.listDescendants === 'function') {
      try {
        const entries = await host.listDescendants(rootId)
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (entry?.kind === 'child' && typeof entry.id === 'string' && entry.id.length > 0) collected.add(entry.id)
        }
      } catch (error) {
        log.warn(`枚举根会话 ${rootId} 的子代理失败，改用祖先表与存活 Agent 兜底`, error)
      }
    }
    const stack = [rootId]
    while (stack.length > 0) {
      const current = stack.pop()
      for (const child of state.children.get(current) ?? []) {
        if (collected.has(child)) continue
        collected.add(child)
        stack.push(child)
      }
    }
    for (const agent of listAgents()) {
      const id = agent?.id ?? agent?.session?.id
      if (typeof id !== 'string' || collected.has(id)) continue
      if (rootOf(id) === rootId) collected.add(id)
    }
    return collected
  }

  /**
   * 生成峰时暂停说明。
   * @param {object} current - 归一化配置。
   * @returns {string} 中文说明。
   */
  function peakNotice(current) {
    if (state.override === PEAK) {
      return '（峰谷调度）已手动进入峰时（hold），本会话及子代理已被暂停；执行 /fenggu auto 恢复自动判定，或 /fenggu release 立即恢复。'
    }
    const described = describeNextBoundary(host.now(), current)
    const when = described.local ?? '谷时'
    return `（峰谷调度）峰时已开始，本会话及子代理已被暂停，将在 ${when} 自动恢复。恢复前不必继续派发工作；如要立即继续，请执行 /fenggu unmark 取消标记。`
  }

  /**
   * 对一个根会话执行峰时暂停流程（幂等）。
   * @param {string} rootId - 根会话 ID。
   * @param {object} current - 归一化配置。
   * @param {{announce?: boolean}} [options] - `announce` 为真时向根注入说明。
   * @returns {Promise<{cancelled: number, pausedGoals: number, created: number}>} 本次统计。
   */
  async function pauseRoot(rootId, current, options = {}) {
    const stats = { cancelled: 0, pausedGoals: 0, created: 0 }
    if (state.disposed) return stats
    const sessions = await collectSessions(rootId)
    const stamp = host.now()
    for (const sessionId of sessions) {
      if (state.disposed) return stats
      if (state.gates.has(sessionId)) continue
      if (!managed(sessionId)) continue
      const agent = getAgent(sessionId)
      const running = await isRunning(agent, sessionId)
      const queued = running ? false : await hasQueued(sessionId, agent)
      if (!running && !queued) continue
      let record = state.paused.get(sessionId)
      if (record === undefined) {
        record = { sessionId, rootId, pausedAt: stamp, hadRunning: running, hadQueued: queued, attempts: 0 }
        state.paused.set(sessionId, record)
        stats.created += 1
      } else {
        if (typeof record.rootId !== 'string') record.rootId = rootId
        if (running && record.hadRunning !== true) record.hadRunning = true
        if (queued && record.hadQueued !== true) record.hadQueued = true
      }
      await saveRecord(record)
      // 只有真正冻结（或确实有排队待唤醒）的会话才置暂停标记；演练模式不置位。
      if (current.dryRun !== true) await markPause(sessionId, rootId)
      if (!running) continue
      if (current.dryRun === true) {
        log.info(`[dryRun] 将中止会话 ${sessionId} 的进行中回合`)
        continue
      }
      if (cancelAgent(agent, sessionId)) stats.cancelled += 1
    }

    if (current.pauseGoals !== false) {
      for (const sessionId of sessions) {
        if (state.disposed) return stats
        if (state.gates.has(sessionId)) continue
        if (!managed(sessionId)) continue
        const agent = getAgent(sessionId)
        if (agent === undefined) continue
        const goal = readGoal(agent, sessionId)
        if (goal === undefined || goal.phase !== 'active') continue
        let record = state.paused.get(sessionId)
        if (record === undefined) {
          record = { sessionId, rootId, pausedAt: stamp, hadRunning: false, hadQueued: false, attempts: 0 }
          state.paused.set(sessionId, record)
          stats.created += 1
          await saveRecord(record)
        }
        if (current.dryRun === true) {
          log.info(`[dryRun] 将暂停会话 ${sessionId} 的 goal ${goal.id}`)
          continue
        }
        try {
          const paused = host.goals.pause(agent, { id: goal.id, revision: goal.revision })
          record.goal = { id: paused?.id ?? goal.id, revision: Number(paused?.revision ?? goal.revision) }
          await saveRecord(record)
          stats.pausedGoals += 1
        } catch (error) {
          log.warn(`暂停会话 ${sessionId} 的 goal 失败（revision 冲突或状态已变）`, error)
        }
      }
    }

    const announce = options.announce === true || stats.created > 0
    if (announce) {
      const rootAgent = getAgent(rootId)
      if (rootAgent !== undefined) {
        const text = peakNotice(current)
        if (current.dryRun === true) log.info(`[dryRun] 将向 ${rootId} 注入暂停说明：${text}`)
        else {
          try {
            host.inject?.(rootAgent, text)
          } catch (error) {
            log.warn(`向 ${rootId} 注入暂停说明失败`, error)
          }
        }
      }
    }
    return stats
  }

  /**
   * 结算一条暂停记录（幂等）：恢复 goal、必要时唤醒根会话、随后删除记录。
   *
   * 失败（会话不可达、唤醒抛错）时保留记录并累计 `attempts`，由后续 tick 或
   * `agent/created` 再次调用。
   * @param {string} sessionId - 会话 ID。
   * @param {object} current - 归一化配置。
   * @param {Set<string>} waiting - 本次谷时释放门闸时仍在等待的会话集合。
   * @param {{manualRelease?: boolean}} [options] - `manualRelease` 为真时使用手动释放提示词。
   * @returns {Promise<boolean>} 是否已结算（`true` 表示记录已删除）。
   */
  async function settle(sessionId, current, waiting, options = {}) {
    const record = state.paused.get(sessionId)
    if (record === undefined) return true
    if (state.disposed) return false
    if (state.restoring.has(sessionId)) return false
    state.restoring.add(sessionId)
    try {
      const rootId = record.rootId ?? sessionId
      // 管理范围要同时看「祖先链」与「记录里记的根是否仍被标记」：
      // 重启后冷子代理没有存活 Agent，祖先链可能暂时断了，但根仍被标记时
      // 这条记录依然有效，不能当作「已不在标记」直接丢弃。
      if (!managed(sessionId) && !state.marks.has(rootId)) {
        await unmarkPause(sessionId)
        await dropRecord(sessionId, '会话已不在标记范围')
        return true
      }
      const { agent, error } = await resolve(sessionId)
      if (agent === undefined) {
        if (error?.code === 'session/not-found') {
          // 会话已删除/归档：重试永远不会成功，直接丢弃记录与暂停标记（保留调度 marks）。
          await unmarkPause(sessionId)
          await dropRecord(sessionId, '会话已不存在或已归档，丢弃暂停记录')
          return true
        }
        record.attempts = (record.attempts ?? 0) + 1
        await saveRecord(record)
        if (record.attempts <= RESTORE_WARN_LIMIT) {
          log.warn(`恢复会话 ${sessionId} 失败：当前不可达（第 ${record.attempts}/${RESTORE_WARN_LIMIT} 次），保留记录稍后重试`, error)
        } else {
          warnOnce(`noise:${sessionId}`,
            `恢复会话 ${sessionId} 已连续失败超过 ${RESTORE_WARN_LIMIT} 次，保留记录并继续按 tick 重试（后续不再逐次告警）`)
        }
        return false
      }

      if (record.goal !== undefined) {
        if (current.pauseGoals === false || host.goals === undefined || host.goals === null) {
          record.goal = undefined
        } else {
          try {
            host.goals.resume(agent, { id: record.goal.id, revision: record.goal.revision })
            log.info(`已恢复会话 ${sessionId} 的 goal ${record.goal.id}`)
            record.goal = undefined
          } catch (error) {
            log.warn(`恢复会话 ${sessionId} 的 goal 失败（revision 冲突或状态已变），丢弃 goal 字段并继续会话唤醒`, error)
            record.goal = undefined
            await saveRecord(record)
          }
        }
      }

      if (current.dryRun === true) {
        log.info(`[dryRun] 将恢复会话 ${sessionId}（不发送 followup）`)
        await dropRecord(sessionId, '演练模式')
        return true
      }

      const isRoot = rootId === sessionId
      if (waiting.has(sessionId)) {
        // 门闸放行只保证「被挡在 pre-step 的那个回合」继续，不保证任务还能走下去：
        // 峰时注入的暂停说明、子代理结算等通知会各自凑成一个「通知回合」，它处理完
        // 通知就 end（completed），既不会重做被中止的工作，也不会再自己唤醒。
        // 因此放行后要看 inbox：仍有 next-turn 待处理消息时，当前回合结束后会自然
        // 继续，再发 followup 只会多造一个重复回合；没有待处理消息且仍带暂停标记时，
        // 说明放行的只是一个通知回合，必须补一次续跑提示词把任务接回去。
        const pending = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn.length : 0
        if (pending > 0) {
          log.info(`会话 ${sessionId} 门闸已放行，但 inbox 仍有 ${pending} 条待处理消息，交由回合自行继续`)
        } else if (isRoot && state.pauseMarks.has(sessionId)) {
          try {
            const prompt = options.manualRelease === true ? MANUAL_RELEASE_PROMPT : current.resumePrompt
            host.followup?.(agent, prompt)
            log.info(`已唤醒会话 ${sessionId}：门闸放行后 inbox 无待处理消息，补发一次续跑提示词`)
          } catch (error) {
            log.warn(`唤醒会话 ${sessionId} 失败，保留记录稍后重试`, error)
            record.attempts = (record.attempts ?? 0) + 1
            await saveRecord(record)
            return false
          }
        } else {
          log.info(`会话 ${sessionId} 门闸已放行，但${isRoot ? '已无暂停标记（任务已完成或已撤销）' : '不是根会话'}，不补发唤醒`)
        }
        await dropRecord(sessionId, '门闸已放行')
        return true
      }

      if (isRoot && (record.hadRunning === true || record.hadQueued === true)) {
        const running = await isRunning(agent, sessionId)
        if (!running) {
          if (!state.pauseMarks.has(sessionId)) {
            // 暂停标记已被任务完成/用户停止/取消标记撤销：这条记录只剩清理价值，不再唤醒。
            log.info(`会话 ${sessionId} 已无暂停标记（任务已完成或已撤销），不再唤醒`)
          } else {
            try {
              const prompt = options.manualRelease === true ? MANUAL_RELEASE_PROMPT : current.resumePrompt
              host.followup?.(agent, prompt)
              log.info(`已唤醒会话 ${sessionId} 从峰时中断处继续`)
            } catch (error) {
              log.warn(`唤醒会话 ${sessionId} 失败，保留记录稍后重试`, error)
              record.attempts = (record.attempts ?? 0) + 1
              await saveRecord(record)
              return false
            }
          }
        }
      }
      // 记录删除；暂停标记**保留**，等 `turn/end` 完成/用户停止时再撤销。
      await dropRecord(sessionId, '谷时恢复完成')
      return true
    } finally {
      state.restoring.delete(sessionId)
    }
  }

  /**
   * 执行一轮峰谷对账（定时器与启动校正共用）。
   * @param {{manualRelease?: boolean}} [options] - `manualRelease` 为真时，本轮唤醒使用手动释放提示词。
   * @returns {Promise<object>} 本轮统计。
   */
  async function tick(options = {}) {
    if (state.disposed) return { phase: 'disposed' }
    const current = refresh()
    const phase = effectivePhase(host.now())
    const entering = state.lastPhase !== phase
    state.lastPhase = phase

    if (!current.enabled) {
      const released = releaseAllGates()
      if (released.size > 0) log.info(`插件已停用：释放 ${released.size} 个门闸`)
      return { phase, enabled: false, released: released.size }
    }

    if (phase === PEAK) {
      const stats = { cancelled: 0, pausedGoals: 0, created: 0 }
      const roots = [...state.marks]
      for (const rootId of roots) {
        if (state.disposed) break
        const one = await pauseRoot(rootId, current, { announce: entering })
        stats.cancelled += one.cancelled
        stats.pausedGoals += one.pausedGoals
        stats.created += one.created
      }
      return { phase, roots: roots.length, ...stats }
    }

    const waiting = releaseAllGates()
    let settled = 0
    let retried = 0
    for (const sessionId of [...state.paused.keys()]) {
      if (state.disposed) break
      if (await settle(sessionId, current, waiting, { manualRelease: options.manualRelease === true })) settled += 1
      else retried += 1
    }
    return { phase, released: waiting.size, settled, retried }
  }

  /**
   * 丢弃内存与 store 里的陈旧暂停记录与暂停标记（时间戳早于 24 小时前）。
   *
   * 卸载/重装后遗留的旧记录不应在重启时被错误恢复，但近期记录必须保留
   * （否则会破坏正常的重启恢复）。marks 不受影响。
   * @param {number} now - 当前毫秒时间戳。
   * @returns {Promise<number>} 丢弃的条目数量（paused 记录 + pauseMarks）。
   */
  async function discardStaleRecords(now) {
    const cutoff = now - STALE_RECORD_MS
    let dropped = 0
    for (const [sessionId, record] of [...state.paused.entries()]) {
      if (!(record.pausedAt < cutoff)) continue
      state.paused.delete(sessionId)
      try {
        await host.store?.deletePaused?.(sessionId)
      } catch (error) {
        log.warn(`删除会话 ${sessionId} 的陈旧暂停记录失败`, error)
      }
      log.info(`丢弃会话 ${sessionId} 的陈旧暂停记录（pausedAt=${new Date(record.pausedAt).toISOString()}，早于 24 小时前）`)
      dropped += 1
    }
    for (const [sessionId, record] of [...state.pauseMarks.entries()]) {
      if (!(record.markedAt < cutoff)) continue
      state.pauseMarks.delete(sessionId)
      try {
        await host.store?.deletePauseMark?.(sessionId)
      } catch (error) {
        log.warn(`删除会话 ${sessionId} 的陈旧暂停标记失败`, error)
      }
      log.info(`丢弃会话 ${sessionId} 的陈旧暂停标记（markedAt=${new Date(record.markedAt).toISOString()}，早于 24 小时前）`)
      dropped += 1
    }
    return dropped
  }

  /**
   * 初始化：加载持久化状态，丢弃陈旧暂停记录，并按当前阶段做一次启动校正。
   * @returns {Promise<object>} 首轮 tick 统计。
   */
  async function init() {
    try {
      const snapshot = await host.store?.load?.() ?? { marks: [], paused: [] }
      for (const sessionId of Array.isArray(snapshot.marks) ? snapshot.marks : []) {
        if (typeof sessionId === 'string' && sessionId.length > 0) state.marks.add(sessionId)
      }
      for (const raw of Array.isArray(snapshot.paused) ? snapshot.paused : []) {
        const record = normalizeRecord(raw)
        if (record !== undefined) state.paused.set(record.sessionId, record)
      }
      const loadedPauseMarks = await host.store?.loadPauseMarks?.() ?? []
      for (const raw of Array.isArray(loadedPauseMarks) ? loadedPauseMarks : []) {
        const pauseMark = normalizePauseMark(raw)
        if (pauseMark !== undefined) state.pauseMarks.set(pauseMark.sessionId, pauseMark)
      }
      await discardStaleRecords(host.now())
    } catch (error) {
      log.warn('加载持久化状态失败，按空状态启动（不影响本次运行）', error)
    }
    return tick()
  }

  /**
   * 峰时门闸：被管理的会话在峰时得到一个未决 promise，谷时释放。
   * @param {object | undefined} agent - 触发 pre-step 的 Agent。
   * @returns {Promise<void> | null} 门闸 promise；无需等待时返回 `null`。
   */
  function gateFor(agent) {
    if (state.disposed) return null
    const sessionId = agent?.id ?? agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    const current = refresh()
    if (!current.enabled) return null
    if (current.dryRun === true) return null
    if (effectivePhase(host.now()) !== PEAK) return null
    if (!managed(sessionId)) return null
    return ensureGate(sessionId).promise
  }

  /**
   * `agent/created` 钩子：同步记账后，谷时尝试补做未完成的恢复。
   * @param {object} agent - 新建的 Agent。
   * @returns {Promise<void>} 后台恢复完成（调用方不应 await 它来阻塞创建）。
   */
  async function onAgentCreated(agent) {
    const sessionId = agent?.id ?? agent?.session?.id
    const parentId = agent?.session?.header?.parentSession
    if (typeof sessionId === 'string' && typeof parentId === 'string') rememberParent(sessionId, parentId)
    if (state.disposed || typeof sessionId !== 'string') return
    const current = refresh()
    if (!current.enabled) return
    if (effectivePhase(host.now()) !== OFF) return
    if (!state.paused.has(sessionId)) return
    await settle(sessionId, current, new Set(), { manualRelease: state.override === OFF })
  }

  /**
   * `agent/disposed` 钩子：清理祖先表与门闸，不动持久化的暂停记录。
   * @param {object} agent - 被销毁的 Agent。
   * @returns {void}
   */
  function onAgentDisposed(agent) {
    const sessionId = agent?.id ?? agent?.session?.id
    if (typeof sessionId !== 'string') return
    const parentId = state.ancestors.get(sessionId)
    if (parentId !== undefined) {
      const siblings = state.children.get(parentId)
      if (siblings !== undefined) {
        siblings.delete(sessionId)
        if (siblings.size === 0) state.children.delete(parentId)
      }
    }
    releaseGate(sessionId)
  }

  /**
   * `session/event` 的 `turn/end` 钩子：任务完成或用户主动停止时撤销暂停标记。
   *
   * 判定在 `shouldRevokePauseMark()`：`completed` 与 `aborted(user)` 撤销；
   * 我们自己的峰时暂停（`aborted(hook)`）、`parent`、`disposed`、`blocked`、`error` 不撤销。
   * 调用方应 fire-and-forget；本函数内部不抛错。
   * @param {string} sessionId - 会话 ID。
   * @param {object | undefined} reason - `event.data.reason`。
   * @returns {Promise<boolean>} 是否真的撤销了暂停标记。
   */
  async function onSessionTurnEnd(sessionId, reason) {
    if (state.disposed) return false
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    if (!shouldRevokePauseMark(reason)) return false
    if (!state.pauseMarks.has(sessionId)) return false
    const userStopped = reason.kind === 'aborted'
    await unmarkPause(sessionId)
    if (state.paused.has(sessionId)) {
      await dropRecord(sessionId, userStopped ? '用户已停止执行，自动撤销暂停标记' : '任务已完成，自动撤销暂停标记')
    } else {
      log.info(`会话 ${sessionId} 的暂停标记已撤销（${userStopped ? '用户停止' : '任务完成'}）`)
    }
    return true
  }

  /**
   * 标记一个会话；峰时立即对该根执行暂停流程。
   * @param {string} sessionId - 会话 ID。
   * @returns {Promise<{ok: boolean, changed: boolean, error?: string}>} 结果。
   */
  async function mark(sessionId) {
    const current = refresh()
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id.length === 0) return { ok: false, changed: false, error: '缺少会话 ID' }
    const changed = !state.marks.has(id)
    if (changed) {
      state.marks.add(id)
      try {
        await host.store?.saveMark?.(id)
      } catch (error) {
        log.warn(`保存会话 ${id} 的标记失败`, error)
      }
      log.info(`已标记会话 ${id}`)
    }
    if (current.enabled && effectivePhase(host.now()) === PEAK) {
      await pauseRoot(id, current, { announce: changed })
    }
    return { ok: true, changed }
  }

  /**
   * 取消标记；释放该会话（及其已不再被管理的后代）的门闸，峰时立即放行根会话。
   * @param {string} sessionId - 会话 ID。
   * @returns {Promise<{ok: boolean, changed: boolean, released: string[], error?: string}>} 结果。
   */
  async function unmark(sessionId) {
    const current = refresh()
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id.length === 0) return { ok: false, changed: false, released: [], error: '缺少会话 ID' }
    const changed = state.marks.delete(id)
    if (changed) {
      try {
        await host.store?.deleteMark?.(id)
      } catch (error) {
        log.warn(`删除会话 ${id} 的标记失败`, error)
      }
      log.info(`已取消会话 ${id} 的标记`)
    }
    const released = []
    for (const gateId of [...state.gates.keys()]) {
      if (managed(gateId)) continue
      if (releaseGate(gateId)) released.push(gateId)
    }
    const peak = current.enabled && effectivePhase(host.now()) === PEAK
    for (const record of [...state.paused.values()]) {
      const recordRootId = record.rootId ?? record.sessionId
      if (managed(record.sessionId) || state.marks.has(recordRootId)) continue
      if (peak && record.sessionId === id && (record.hadRunning === true || record.hadQueued === true) && current.dryRun !== true) {
        const { agent } = await resolve(id)
        if (agent !== undefined) {
          const running = await isRunning(agent, id)
          if (!running) {
            try {
              host.followup?.(agent, UNMARK_RELEASE_PROMPT)
              log.info(`标记已取消：立即放行会话 ${id}`)
            } catch (error) {
              log.warn(`标记已取消但放行会话 ${id} 失败`, error)
            }
          }
        }
      }
      await dropRecord(record.sessionId, '标记已取消')
      await unmarkPause(record.sessionId)
    }
    // 已跟随 followup 的暂停标记可能没有对应的 paused 记录，也要随取消标记一起清掉。
    for (const [pauseSessionId, pauseMark] of [...state.pauseMarks.entries()]) {
      if (managed(pauseSessionId) || state.marks.has(pauseMark.rootId)) continue
      await unmarkPause(pauseSessionId)
    }
    return { ok: true, changed, released }
  }

  /**
   * 组装状态视图。
   * @param {string | undefined} currentSessionId - 当前会话 ID。
   * @returns {Promise<object>} 视图。
   */
  async function status(currentSessionId) {
    const current = refresh()
    const now = host.now()
    const phase = effectivePhase(now)
    const next = describeNextBoundary(now, current)
    const marked = [...state.marks].sort().map((sessionId) => {
      const agent = getAgent(sessionId)
      return { sessionId, running: agent !== undefined && agent.status === 'running', present: agent !== undefined }
    })
    const paused = [...state.paused.values()]
      .map((record) => ({
        sessionId: record.sessionId,
        rootId: record.rootId ?? record.sessionId,
        hadRunning: record.hadRunning === true,
        attempts: record.attempts ?? 0,
        hasGoal: record.goal !== undefined,
      }))
      .sort((left, right) => left.sessionId.localeCompare(right.sessionId))
    const pauseMarks = [...state.pauseMarks.values()]
      .map((mark) => ({ sessionId: mark.sessionId, rootId: mark.rootId, markedAt: mark.markedAt }))
      .sort((left, right) => left.sessionId.localeCompare(right.sessionId))
    const waiting = [...state.gates.keys()].sort()
    const currentView = typeof currentSessionId === 'string' && currentSessionId.length > 0
      ? {
        sessionId: currentSessionId,
        marked: state.marks.has(currentSessionId),
        managed: managed(currentSessionId),
        root: rootOf(currentSessionId),
      }
      : undefined
    return {
      enabled: current.enabled,
      dryRun: current.dryRun,
      timeZone: current.timeZone,
      phase,
      now,
      next,
      marked,
      paused,
      pauseMarks,
      waiting,
      current: currentView,
      configWarnings: current.warnings,
      tickMs: current.tickMs,
      override: state.override,
    }
  }

  /**
   * 设置手动阶段覆盖并立即对账一次（进程内生效，不写 store）。
   * @param {'peak' | 'off' | null} value - `peak`/`off` 为强制阶段，`null` 表示恢复自动判定。
   * @param {{manualRelease?: boolean}} [options] - `manualRelease` 为真时本轮唤醒用手动释放提示词。
   * @returns {Promise<object>} 本轮 tick 统计。
   */
  async function setOverride(value, options = {}) {
    state.override = value
    const label = value === null ? 'auto' : (value === PEAK ? 'hold' : 'release')
    log.info(`手动阶段覆盖已设置为 ${label}（仅进程内生效，不持久化）`)
    return tick({ manualRelease: options.manualRelease === true })
  }

  /**
   * 手动强制峰时（hold），并立即按峰时流程对账。
   * @returns {Promise<object>} 本轮 tick 统计。
   */
  async function hold() {
    return setOverride(PEAK)
  }

  /**
   * 手动强制谷时（release），并立即按谷时流程对账；唤醒用专用提示词。
   * @returns {Promise<object>} 本轮 tick 统计。
   */
  async function release() {
    return setOverride(OFF, { manualRelease: true })
  }

  /**
   * 清除手动覆盖（auto），回到真实时间判定并立即对账。
   * @returns {Promise<object>} 本轮 tick 统计。
   */
  async function auto() {
    return setOverride(null)
  }

  /**
   * 命令与工具共用的动作入口（同一份实现，命令只负责渲染文本）。
   * @param {'status' | 'list' | 'mark' | 'unmark' | 'toggle' | 'hold' | 'release' | 'auto'} action - 动作。
   * @param {string | undefined} sessionId - 目标会话 ID（省略表示当前会话）。
   * @param {string | undefined} currentSessionId - 当前会话 ID。
   * @returns {Promise<{ok: boolean, action: string, target?: string, changed?: boolean, view: object, text: string}>} 结果。
   */
  async function command(action, sessionId, currentSessionId) {
    const target = typeof sessionId === 'string' && sessionId.trim().length > 0
      ? sessionId.trim()
      : (typeof currentSessionId === 'string' ? currentSessionId : '')
    if (action === 'hold' || action === 'release' || action === 'auto') {
      if (action === 'hold') await hold()
      else if (action === 'release') await release()
      else await auto()
      const view = await status(currentSessionId)
      return { ok: true, action, view, text: renderOverrideText({ action, view }) }
    }
    if (action === 'status' || action === 'list') {
      // status 支持 session_id（按目标会话展示「本会话」）；list 忽略它，只看当前会话。
      const view = await status(action === 'status' ? (target.length > 0 ? target : undefined) : currentSessionId)
      return { ok: true, action, view, text: renderQueryText(view, action) }
    }
    if (action !== 'mark' && action !== 'unmark' && action !== 'toggle') {
      const view = await status(currentSessionId)
      return { ok: false, action: String(action), view, text: `未知操作 ${String(action)}；可用 status / mark / unmark / list / hold / release / auto。\n${renderQueryText(view, 'status')}` }
    }
    if (target.length === 0) {
      const view = await status(currentSessionId)
      return { ok: false, action, view, text: `缺少会话 ID：当前上下文没有会话，请显式提供，例如 /fenggu ${action} session-1。` }
    }
    let effective = action
    if (action === 'toggle') effective = state.marks.has(target) ? 'unmark' : 'mark'
    const result = effective === 'mark' ? await mark(target) : await unmark(target)
    const view = await status(currentSessionId)
    if (result.ok !== true) {
      return { ok: false, action: effective, target, changed: false, view, text: result.error ?? '操作失败' }
    }
    return {
      ok: true,
      action: effective,
      target,
      changed: result.changed === true,
      view,
      text: renderActionText({ action: effective, target, changed: result.changed === true, view }),
    }
  }

  /**
   * 卸载：释放全部门闸并停止后续副作用。之后不会再有 cancel / inject / followup。
   * @returns {void}
   */
  function dispose() {
    if (state.disposed) return
    state.disposed = true
    releaseAllGates()
    state.paused.clear()
    state.pauseMarks.clear()
    state.restoring.clear()
    try {
      lifecycle.abort()
    } catch {
      /* 忽略。 */
    }
  }

  return {
    /** 当前归一化配置（可能滞后于最近一次 refresh，仅供定时器读 tickMs）。 */
    config: () => cfg,
    /** 立即刷新配置并返回。 */
    refresh,
    init,
    tick,
    hold,
    release,
    auto,
    managed,
    gateFor,
    mark,
    unmark,
    command,
    status,
    onAgentCreated,
    onAgentDisposed,
    onSessionTurnEnd,
    dispose,
    /** 调试/测试用：当前门闸数量。 */
    gateCount: () => state.gates.size,
    /** 调试/测试用：当前暂停记录数量。 */
    pausedCount: () => state.paused.size,
    /** 调试/测试用：当前暂停标记数量。 */
    pauseMarkCount: () => state.pauseMarks.size,
    /** 生命周期信号：传给宿主的 `sessionController.state(request, signal)`。 */
    signal: () => lifecycle.signal,
    /** 调试/测试用：当前手动阶段覆盖（`peak` / `off` / `null`）。 */
    override: () => state.override,
    /** 调试/测试用：已被标记的会话（排序副本）。 */
    markedSessions: () => [...state.marks].sort(),
  }
}
