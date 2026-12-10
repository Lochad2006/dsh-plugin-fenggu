/**
 * 峰谷计价自动调度（fenggu）—— DeepSeek Harness Host 插件入口。
 *
 * 插件只做三件事：
 * 1. 在 `agent/pre-step` 上装一道**门闸**：被标记的会话在峰时 await 一个未决 promise，
 *    谷时释放。绝不返回 reject 类型的结果——那会让 loop 在 `turn/end` 时丢弃刚认领的
 *    inbox 消息（见 `@deepseek-ai/dsh-agent-loop` 的 `preStep()` 与 `turn()`）。
 * 2. 在峰时对已标记的根会话及其子代理调用 `agent.cancel({kind:'hook'}, {keepInbox:true})`
 *    立即止损，并在谷时用 `followup` 唤醒根会话继续。
 * 3. 把标记与「峰时需要在谷时完成的事项」持久化到 storage 的 KV 单元，重启后按当前
 *    峰谷阶段校正。
 *
 * 本包不声明依赖：DSH 自身提供的包在宿主里按需解析（见 `loadHostHelpers()`），
 * 解析不到时退化为内置实现，插件仍然可用。
 *
 * @module dsh-plugin-fenggu
 */

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { DEFAULT_CONFIG, DEFAULT_HOLIDAYS, DEFAULT_PEAK_WINDOWS, normalizeConfig } from './lib/core.js'
import { createEngine } from './lib/engine.js'
import { buildToolValue } from './lib/render.js'
import { injectToken, registerFengguRoutes } from './lib/web.js'

/** 插件名（诊断与日志前缀）。 */
export const name = 'fenggu'

/** 强依赖：只声明定时器；其余服务用 `ctx.get()` 按需取，缺失时降级而不是让插件装不上。 */
export const inject = ['timer']

/** 命令名与工具名共用的展示名。 */
const DISPLAY_NAME = '峰谷调度'

/** 可作为 `agent.followup` / `agent.inject` 载荷的自定义 source kind。 */
const MESSAGE_SOURCE = Object.freeze({ kind: 'fenggu' })

/** `/fenggu` 支持的动作（hold / release / auto 是仅命令入口提供的手动阶段覆盖）。 */
const MANUAL_ACTIONS = new Set(['status', 'list', 'mark', 'unmark', 'toggle', 'hold', 'release', 'auto'])

/** 工具支持的动作（与命令共用同一份实现）。 */
const TOOL_ACTIONS = ['status', 'mark', 'unmark', 'list']

/**
 * 存储单元描述：marks / paused / pause_marks 三张表，无 global；version 保持 1（缺表视为空，向后兼容）。
 *
 * **表名必须是合法的 KV 表名**：`@deepseek-ai/dsh-storage` 的 `UNIT_NAME_RE`
 * 是 `/^[a-z][a-z0-9_]*$/`，真实 JSON 后端在 `kv.open` 时逐表校验，非法表名会让
 * 整个单元打不开（随后插件退化为内存态）。因此暂停标记表命名为 `pause_marks`
 * （下划线），内存结构 `state.pauseMarks` 与视图字段 `pauseMarked` 不受影响。
 */
export const STORAGE_DESCRIPTOR = Object.freeze({
  name: 'fenggu',
  version: 1,
  tables: ['marks', 'paused', 'pause_marks'],
  hasGlobal: false,
  layout: 'single',
})

/**
 * 判断一个错误是否只是「这个锚点解析不到该模块」，而非模块自身加载失败。
 * @param {unknown} error - 捕获的错误。
 * @returns {boolean} 是否属于解析失败。
 */
function isResolutionError(error) {
  const code = error?.code
  return code === 'MODULE_NOT_FOUND'
    || code === 'ERR_MODULE_NOT_FOUND'
    || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    || code === 'ERR_UNSUPPORTED_DIR_IMPORT'
    || code === 'ERR_UNSUPPORTED_ESM_URL_SCHEME'
}

/**
 * 列出「从哪些位置解析宿主模块」的候选锚点，按可靠性排序：
 * 1. 当前进程的入口脚本（即 DSH 的 `bin.js`，可解析到安装目录的扁平 store）；
 * 2. 当前 profile 目录；
 * 3. 进程工作目录；
 * 4. 插件自身目录。
 * @returns {string[]} 锚点文件路径列表（供 `createRequire` 使用）。
 */
function resolutionAnchors() {
  const anchors = []
  const fromProcess = typeof process !== 'undefined' ? process : undefined
  const argv1 = fromProcess?.argv?.[1]
  if (typeof argv1 === 'string' && argv1.length > 0) anchors.push(argv1)
  for (const key of ['DSH_PROFILE_DIR', 'DSH_HOME']) {
    const dir = fromProcess?.env?.[key]
    if (typeof dir === 'string' && dir.length > 0) anchors.push(path.join(dir, '.fenggu-anchor.cjs'))
  }
  try {
    if (typeof fromProcess?.cwd === 'function') anchors.push(path.join(fromProcess.cwd(), '.fenggu-anchor.cjs'))
  } catch {
    /* 某些宿主没有 cwd，忽略。 */
  }
  try {
    anchors.push(path.join(path.dirname(new URL(import.meta.url).pathname), '.fenggu-anchor.cjs'))
  } catch {
    /* 非 file: URL 时忽略。 */
  }
  return anchors
}

/** 解析锚点（模块求值时算一次）。 */
const ANCHORS = resolutionAnchors()

/**
 * 从候选锚点同步加载一个 CommonJS 可解析的包。
 * @param {string} specifier - 包名。
 * @returns {object | undefined} 模块导出；全部锚点失败时返回 `undefined`。
 */
function requireHostPackage(specifier) {
  for (const anchor of ANCHORS) {
    try {
      return createRequire(anchor)(specifier)
    } catch (error) {
      if (!isResolutionError(error)) return undefined
    }
  }
  return undefined
}

/**
 * 从候选锚点异步加载一个 ESM 包。
 * @param {string} specifier - 包名。
 * @returns {Promise<object | undefined>} 模块命名空间；加载失败时返回 `undefined`。
 */
async function importHostPackage(specifier) {
  for (const anchor of ANCHORS) {
    let resolved
    try {
      resolved = createRequire(anchor).resolve(specifier)
    } catch (error) {
      if (!isResolutionError(error)) return undefined
      continue
    }
    try {
      return await import(pathToFileURL(resolved).href)
    } catch {
      return undefined
    }
  }
  try {
    return await import(specifier)
  } catch {
    return undefined
  }
}

/**
 * 取 schemastery 的默认导出（兼容 CJS 与 ESM 两种形态）。
 * @returns {Function | undefined} Schema 构造器。
 */
function loadSchema() {
  const loaded = requireHostPackage('@deepseek-ai/schemastery')
  const candidate = loaded?.default ?? loaded
  return typeof candidate === 'function' && typeof candidate.object === 'function' ? candidate : undefined
}

/** schemastery 构造器（解析不到时为 `undefined`，此时插件不导出 Config）。 */
const Schema = loadSchema()

/** 单个峰时窗口的配置 schema。 */
const WINDOW_SCHEMA = Schema === undefined ? undefined : Schema.object({
  weekdays: Schema.array(Schema.number().min(1).max(7))
    .default([1, 2, 3, 4, 5])
    .description('生效的 ISO 星期编号数组：1 = 周一 … 7 = 周日。'),
  start: Schema.string().default('09:00').description('窗口起点（当日本地时间 HH:MM，含）。'),
  end: Schema.string().default('12:00').description('窗口终点（当日本地时间 HH:MM，不含）；小于 start 表示跨午夜并归属起始日。'),
})

/**
 * 插件配置 schema。
 *
 * 所有字段都是 `.volatile()`：用户改配置后不需要重启插件，插件每轮 tick 与每次
 * `pre-step` 都会重新读取当前值（`config.enabled` 因此是实时的）。
 */
export const Config = Schema === undefined ? undefined : Schema.object({
  enabled: Schema.boolean().default(true)
    .description('总开关。停用时立即释放所有门闸、不再暂停或唤醒任何会话，但保留标记。')
    .volatile(),
  dryRun: Schema.boolean().default(false)
    .description('演练模式：只记录「本应暂停/恢复什么」并写日志，不真正 cancel / goal.pause / inject / followup，也不布门闸、不置暂停标记。')
    .volatile(),
  timeZone: Schema.string().default('Asia/Shanghai')
    .description('峰谷窗口与节假日的 IANA 时区，例如 Asia/Shanghai。非法值回退为 Asia/Shanghai。')
    .volatile(),
  peakWindows: Schema.array(WINDOW_SCHEMA)
    .default(DEFAULT_PEAK_WINDOWS)
    .description('峰时窗口列表，默认严格等于 DeepSeek 官方峰时（Asia/Shanghai 周一至周五 09:00–12:00、14:00–18:00）。窗口 [start, end) 用当日本地时间；end < start 表示跨午夜；重叠窗口自动合并；end == start 视为非法并被丢弃。')
    .volatile(),
  holidays: Schema.array(Schema.string())
    .default(DEFAULT_HOLIDAYS)
    .description('节假日（本地日期 YYYY-MM-DD）整天没有峰时；默认值为 2027 年国务院办公厅放假安排逐日展开的 29 天。非法项被忽略。')
    .volatile(),
  pauseSubagents: Schema.boolean().default(true)
    .description('是否连子代理一起暂停：开启时，被标记会话的后代（沿 parentSession 链）也进入管理范围。')
    .volatile(),
  pauseGoals: Schema.boolean().default(true)
    .description('峰时是否暂停会话上处于 active 的 goal，并在谷时用记录的 revision 恢复。')
    .volatile(),
  resumePrompt: Schema.string().default(DEFAULT_CONFIG.resumePrompt)
    .description('谷时唤醒根会话时发送的提示词。')
    .volatile(),
  tickMs: Schema.number().min(1000).max(3_600_000).default(DEFAULT_CONFIG.tickMs)
    .description('峰谷对账间隔（毫秒），默认 20000。每轮都会重新读取，改小可让切换更及时。')
    .volatile(),
})

/** 配置里按需读取的字段名（volatile 需要逐个 `.get()`）。 */
const CONFIG_KEYS = ['enabled', 'dryRun', 'timeZone', 'peakWindows', 'holidays', 'pauseSubagents', 'pauseGoals', 'resumePrompt', 'tickMs']

/** 工具描述（模型可见）。 */
const TOOL_DESCRIPTION = `${DISPLAY_NAME}：查看、标记或取消标记会话。被标记的会话在 DeepSeek API 峰时会被自动暂停（含其子代理），谷时自动恢复；未标记的会话完全不受影响。注意：在峰时对正在运行的会话执行 mark 会立即中止它当前的回合，包括发起本次调用的回合（这是预期行为）；若想让它马上继续，请改用 unmark 或等谷时。`

/** 工具参数（defineTool 的 spec 形态）。 */
const TOOL_PARAMETERS_SPEC = {
  action: {
    type: 'string',
    enum: TOOL_ACTIONS,
    required: true,
    description: 'status=查看峰谷状态与标记；mark=标记会话；unmark=取消标记；list=列出已标记会话。',
  },
  session_id: {
    type: 'string',
    description: 'mark/unmark/status 的目标会话 ID；list 忽略；省略表示当前会话。',
  },
}

/** 工具参数（原生 JSON Schema 形态，defineTool 不可用时使用）。 */
const TOOL_PARAMETERS_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: TOOL_ACTIONS,
      description: 'status=查看峰谷状态与标记；mark=标记会话；unmark=取消标记；list=列出已标记会话。',
    },
    session_id: { type: 'string', description: 'mark/unmark/status 的目标会话 ID；list 忽略；省略表示当前会话。' },
  },
  required: ['action'],
  additionalProperties: false,
}

/** 工具返回值（defineTool 的 spec 形态）。 */
const TOOL_OUTPUT_SPEC = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true, description: '动作是否成功。' },
    action: { type: 'string', required: true, description: '实际执行的动作。' },
    phase: { type: 'string', required: true, description: '当前阶段：peak（峰时）或 off（谷时）。' },
    enabled: { type: 'boolean', required: true, description: '插件总开关当前值。' },
    dryRun: { type: 'boolean', required: true, description: '是否处于演练模式。' },
    timeZone: { type: 'string', description: '当前生效的 IANA 时区。' },
    nextBoundary: { type: 'string', description: '下一次阶段切换的 ISO 时间戳。' },
    nextBoundaryLocal: { type: 'string', description: '下一次阶段切换的本地时间 YYYY-MM-DD HH:MM。' },
    nextPhase: { type: 'string', description: '切换到的阶段：peak 或 off。' },
    marked: {
      type: 'array',
      required: true,
      description: '已标记会话及其运行状态。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          running: { type: 'boolean', required: true },
        },
      },
    },
    currentSession: { type: 'string', description: '发起本次调用的会话 ID。' },
    currentMarked: { type: 'boolean', required: true, description: '当前会话是否被标记。' },
    currentManaged: { type: 'boolean', description: '当前会话是否处于管理范围（含通过父会话继承）。' },
    paused: { type: 'integer', description: '当前登记的暂停记录数量。' },
    pauseMarked: { type: 'integer', description: '当前带暂停标记的会话数量（任务完成/用户停止时自动撤销）。' },
    waiting: { type: 'integer', description: '当前正在等待谷时的门闸数量。' },
    changed: { type: 'boolean', description: '本次是否真的改变了标记状态。' },
    target: { type: 'string', description: '本次动作的目标会话 ID。' },
    text: { type: 'string', required: true, description: '给人看的中文结果文本。' },
  },
}

/** 工具返回值（原生 JSON Schema 形态）。 */
const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    phase: { type: 'string' },
    enabled: { type: 'boolean' },
    dryRun: { type: 'boolean' },
    timeZone: { type: 'string' },
    nextBoundary: { type: 'string' },
    nextBoundaryLocal: { type: 'string' },
    nextPhase: { type: 'string' },
    marked: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          running: { type: 'boolean' },
        },
        required: ['sessionId', 'running'],
        additionalProperties: false,
      },
    },
    currentSession: { type: 'string' },
    currentMarked: { type: 'boolean' },
    currentManaged: { type: 'boolean' },
    paused: { type: 'integer' },
    pauseMarked: { type: 'integer' },
    waiting: { type: 'integer' },
    changed: { type: 'boolean' },
    target: { type: 'string' },
    text: { type: 'string' },
  },
  required: ['ok', 'action', 'phase', 'enabled', 'dryRun', 'marked', 'currentMarked', 'text'],
  additionalProperties: false,
}

/**
 * 判断一个配置字段是不是 schemastery 的 volatile 引用。
 * @param {unknown} value - 配置字段值。
 * @returns {boolean} 是否可用 `.get()` 取实时值。
 */
function isVolatileField(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.get === 'function'
}

/**
 * 从（可能是 volatile 的）配置对象里读出当前原始值。
 * @param {object} config - `apply` 收到的配置。
 * @returns {object} 原始配置快照。
 */
function readRawConfig(config) {
  const raw = {}
  for (const key of CONFIG_KEYS) {
    const field = config?.[key]
    raw[key] = isVolatileField(field) ? field.get() : field
  }
  return raw
}

/**
 * 构造带前缀的日志器；日志失败绝不影响主流程。
 * @param {object} ctx - 插件上下文。
 * @returns {{info: Function, warn: Function, error: Function}} 日志器。
 */
function createLogger(ctx) {
  let base
  try {
    base = typeof ctx?.logger === 'function' ? ctx.logger(name) : ctx?.logger
  } catch {
    base = undefined
  }
  const emit = (level, args) => {
    try {
      base?.[level]?.(...args)
    } catch {
      /* 忽略。 */
    }
  }
  return {
    info: (...args) => { emit('info', args) },
    warn: (...args) => { emit('warn', args) },
    error: (...args) => { emit('error', args) },
  }
}

/**
 * 读取可选服务；服务缺失或不是服务时不抛错。
 * @param {object} ctx - 插件上下文。
 * @param {string} serviceName - 服务名。
 * @returns {any} 服务实例或 `undefined`。
 */
function getService(ctx, serviceName) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined
  } catch {
    return undefined
  }
}

/**
 * 加载可选宿主模块。解析不到时返回内置退化实现所需的 `undefined`。
 * @param {object} log - 日志器。
 * @returns {Promise<{defineTool?: Function, createUserMessage?: Function}>} 可用的宿主工具。
 */
async function loadHostHelpers(log) {
  const tools = await importHostPackage('@deepseek-ai/dsh-tools')
  const llm = await importHostPackage('@deepseek-ai/dsh-llm')
  const helpers = {}
  if (typeof tools?.defineTool === 'function') helpers.defineTool = tools.defineTool
  else log.warn('未能从 DSH 安装目录解析 @deepseek-ai/dsh-tools，fenggu 工具将使用内置 JSON Schema 定义')
  if (typeof llm?.createUserMessage === 'function') helpers.createUserMessage = llm.createUserMessage
  else log.warn('未能从 DSH 安装目录解析 @deepseek-ai/dsh-llm，将使用内置 user 消息构造器')
  return helpers
}

/**
 * 用宿主给的工具或内置实现构造一条 user 消息。
 * @param {object} helpers - `loadHostHelpers()` 的结果。
 * @param {string} text - 消息正文。
 * @returns {object} user 消息。
 */
function createUserMessage(helpers, text) {
  const content = [{ type: 'text', text }]
  if (helpers.createUserMessage !== undefined) {
    return helpers.createUserMessage({ content, source: MESSAGE_SOURCE })
  }
  // 内置退化实现与 dsh-llm 的 createMessage 等价：冻结深拷贝 + 随机 id + role。
  const message = structuredClone({ id: randomUUID(), role: 'user', content, source: MESSAGE_SOURCE })
  const deepFreeze = (value) => {
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) deepFreeze(child)
      Object.freeze(value)
    }
    return value
  }
  return deepFreeze(message)
}

/**
 * 打开 KV 存储单元。
 * @param {object} ctx - 插件上下文。
 * @param {object} log - 日志器。
 * @returns {Promise<object | undefined>} KV 单元，或不可用时的 `undefined`。
 */
async function openStorageUnit(ctx, log) {
  const storage = getService(ctx, 'storage')
  if (storage?.backend === undefined || typeof storage.backend.get !== 'function') {
    log.warn('storage 服务不可用：标记与暂停记录只保存在内存中（重启后丢失）')
    return undefined
  }
  let names = []
  try {
    names = typeof storage.backend.names === 'function' ? storage.backend.names() : []
  } catch (error) {
    log.warn('枚举 storage 后端失败', error)
    return undefined
  }
  for (const backendName of Array.isArray(names) ? names : []) {
    try {
      const backend = storage.backend.get(backendName)
      if (backend?.kv === undefined || typeof backend.kv.open !== 'function') continue
      const unit = await backend.kv.open({ ...STORAGE_DESCRIPTOR, tables: [...STORAGE_DESCRIPTOR.tables] })
      log.info(`已打开存储后端 ${backendName}（fenggu v1）`)
      return unit
    } catch (error) {
      log.warn(`打开存储后端 ${backendName} 失败`, error)
    }
  }
  log.warn('没有可用的 KV 存储后端：标记与暂停记录只保存在内存中（重启后丢失）')
  return undefined
}

/**
 * 把 KV 单元包装成发动机需要的 store 接口。
 * @param {object | undefined} unit - KV 单元。
 * @param {object} log - 日志器。
 * @returns {object} store。
 */
function createStore(unit, log) {
  return {
    async load() {
      if (unit === undefined) return { marks: [], paused: [] }
      const loaded = await unit.loadAll()
      const tables = loaded?.tables ?? {}
      return {
        marks: Object.keys(tables.marks ?? {}),
        paused: Object.values(tables.paused ?? {}).filter((record) => record !== null && typeof record === 'object'),
      }
    },
    async loadPauseMarks() {
      if (unit === undefined) return []
      const loaded = await unit.loadAll()
      const tables = loaded?.tables ?? {}
      return Object.values(tables.pause_marks ?? {}).filter((record) => record !== null && typeof record === 'object')
    },
    async saveMark(sessionId) {
      await unit?.putRecord('marks', sessionId, { sessionId, markedAt: Date.now() })
    },
    async deleteMark(sessionId) {
      await unit?.deleteRecord('marks', sessionId)
    },
    async savePaused(record) {
      await unit?.putRecord('paused', record.sessionId, record)
    },
    async deletePaused(sessionId) {
      await unit?.deleteRecord('paused', sessionId)
    },
    async savePauseMark(record) {
      await unit?.putRecord('pause_marks', record.sessionId, record)
    },
    async deletePauseMark(sessionId) {
      await unit?.deleteRecord('pause_marks', sessionId)
    },
    async close() {
      try {
        await unit?.close()
      } catch (error) {
        log.warn('关闭 storage 单元失败', error)
      }
    },
  }
}

/**
 * 解析 `/fenggu` 的原始输入。
 * @param {unknown} rawInput - 命令后的原始文本。
 * @returns {{action?: string, sessionId?: string, error?: string}} 解析结果。
 */
export function parseCommandInput(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text.length === 0) return { action: 'toggle' }
  const tokens = text.split(/\s+/u)
  const head = tokens[0].toLowerCase()
  if (!MANUAL_ACTIONS.has(head)) {
    return { error: `无法识别的参数「${tokens[0]}」；用法：/fenggu [status|mark|unmark|list|hold|release|auto] [会话ID]（不带参数表示切换当前会话的标记）` }
  }
  return { action: head, sessionId: tokens[1] }
}

/**
 * 构造 `agent/pre-step` 监听器。
 *
 * **fail-open**：插件自身任何异常（配置解析、存储读取、祖先表异常）都会被捕获并
 * `return next()`，绝不因为插件 bug 卡死或中断用户的 agent。
 * 门闸等待期间若 `signal` 中止，则把 `signal.reason` 抛出——loop 的 abort 路径会
 * `returnClaims()` 把已认领的消息还回队列，消息不丢。
 * @param {object} engine - 发动机。
 * @param {object} log - 日志器。
 * @returns {Function} waterfall 监听器。
 */
function makePreStepListener(engine, log) {
  let warned = false
  return async function onPreStep(payload, next) {
    let gate
    try {
      gate = engine.gateFor(payload?.agent)
    } catch (error) {
      if (!warned) {
        warned = true
        log.warn('峰时门闸判定异常，已放行本次步骤（fail-open）', error)
      }
      return next()
    }
    if (gate === null || gate === undefined) return next()
    const signal = payload?.signal
    try {
      await waitForGate(gate, signal)
    } catch (error) {
      // 中止优先：把原因抛回 loop，由 abort 路径归还 claim，用户消息不丢。
      throw signal?.reason ?? error
    }
    return next()
  }
}

/**
 * 等待门闸，同时与信号中止竞速；结束后清理中止监听。
 * @param {Promise<void>} gate - 门闸 promise（只会 resolve）。
 * @param {AbortSignal | undefined} signal - 当前回合的中止信号。
 * @returns {Promise<void>} 门闸释放时 resolve。
 */
export async function waitForGate(gate, signal) {
  if (signal?.aborted === true) throw signal.reason ?? new Error('aborted')
  let remove = () => {}
  try {
    await new Promise((resolve, reject) => {
      const onAbort = () => { reject(signal.reason ?? new Error('aborted')) }
      if (typeof signal?.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
        remove = () => {
          try {
            signal.removeEventListener('abort', onAbort)
          } catch {
            /* 忽略。 */
          }
        }
        // 竞态兜底：初次检查与监听注册之间信号可能已经中止，注册后再查一次。
        if (signal.aborted === true) {
          reject(signal.reason ?? new Error('aborted'))
          return
        }
      }
      gate.then(resolve, reject)
    })
  } finally {
    remove()
  }
}

/**
 * 组装 fake-free 的宿主适配器并创建发动机。
 * @param {object} ctx - 插件上下文。
 * @param {object} config - `apply` 收到的配置。
 * @param {object} helpers - 宿主工具。
 * @param {object} store - 持久化。
 * @param {object} log - 日志器。
 * @returns {object} 发动机。
 */
function createHostEngine(ctx, config, helpers, store, log) {
  return createEngine({
    now: () => Date.now(),
    readConfig: () => readRawConfig(config),
    getAgent(sessionId) {
      const agents = getService(ctx, 'agents')
      try {
        return agents?.get?.(sessionId) ?? undefined
      } catch (error) {
        log.warn(`读取会话 ${sessionId} 的 Agent 失败`, error)
        return undefined
      }
    },
    listAgents() {
      const agents = getService(ctx, 'agents')
      try {
        const value = agents?.list?.()
        return Array.isArray(value) ? value : []
      } catch (error) {
        log.warn('列出存活 Agent 失败', error)
        return []
      }
    },
    async sessionState(sessionId, signal) {
      const controller = getService(ctx, 'sessionController')
      if (typeof controller?.state !== 'function') return undefined
      // 真实 controller 的签名是 state(request, signal)，内部会无条件 signal.throwIfAborted()。
      return await controller.state({ sessionId }, signal)
    },
    async resolveAgent(sessionId) {
      const controller = getService(ctx, 'sessionController')
      if (typeof controller?.resolveAgent !== 'function') return undefined
      return await controller.resolveAgent(sessionId)
    },
    async listDescendants(rootSessionId) {
      const subagents = getService(ctx, 'subagents')
      if (typeof subagents?.listDescendants !== 'function') return []
      return await subagents.listDescendants(rootSessionId)
    },
    goals: (() => {
      const goals = getService(ctx, 'goals')
      return goals === undefined || goals === null ? undefined : goals
    })(),
    store,
    logger: log,
    followup(agent, text) {
      agent.followup(createUserMessage(helpers, text))
    },
    inject(agent, text) {
      agent.inject(createUserMessage(helpers, text))
    },
  })
}

/**
 * 注册 `/fenggu` 命令。
 * @param {object} ctx - 插件上下文。
 * @param {object} engine - 发动机。
 * @param {object} log - 日志器。
 * @returns {void}
 */
function registerCommand(ctx, engine, log) {
  const commands = getService(ctx, 'commands')
  if (typeof commands?.register !== 'function') {
    log.info('commands 服务不可用，/fenggu 命令未注册')
    return
  }
  ctx.effect(() => commands.register({
    name: 'fenggu',
    description: `${DISPLAY_NAME}：标记会话后，在 DeepSeek API 峰时自动暂停（含子代理），谷时自动恢复；未标记会话不受影响。hold/release/auto 可手动覆盖生效阶段（仅进程内生效、不持久化）。`,
    input: { hint: '[status|mark|unmark|list|hold|release|auto] [会话ID]' },
    handler: async (invocation) => {
      try {
        const parsed = parseCommandInput(invocation?.rawInput)
        if (typeof parsed.error === 'string') return { kind: 'error', text: parsed.error }
        const currentSessionId = invocation?.agent?.session?.id ?? invocation?.agent?.id
        const outcome = await engine.command(parsed.action, parsed.sessionId, currentSessionId)
        return outcome.ok === true
          ? { kind: 'success', text: outcome.text }
          : { kind: 'error', text: outcome.text }
      } catch (error) {
        log.warn('处理 /fenggu 命令失败', error)
        return { kind: 'error', text: `处理 /fenggu 失败：${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }))
}

/**
 * 注册 `fenggu` 工具。
 * @param {object} ctx - 插件上下文。
 * @param {object} engine - 发动机。
 * @param {object} helpers - 宿主工具。
 * @param {object} log - 日志器。
 * @returns {void}
 */
function registerTool(ctx, engine, helpers, log) {
  const tools = getService(ctx, 'tools')
  if (typeof tools?.register !== 'function') {
    log.info('tools 服务不可用，fenggu 工具未注册')
    return
  }
  const execute = async (args, exec) => {
    const input = args !== null && typeof args === 'object' ? args : {}
    const action = typeof input.action === 'string' ? input.action.toLowerCase() : ''
    if (!TOOL_ACTIONS.includes(action)) {
      throw new Error(`action 必须是 ${TOOL_ACTIONS.join(' / ')} 之一，收到 ${JSON.stringify(input.action)}`)
    }
    const target = typeof input.session_id === 'string' && input.session_id.trim().length > 0
      ? input.session_id.trim()
      : undefined
    const currentSessionId = exec?.agent?.session?.id ?? exec?.agent?.id
    const outcome = await engine.command(action, target, currentSessionId)
    return buildToolValue(outcome)
  }
  const render = (args, value) => [{ type: 'text', text: String(value?.text ?? '') }]
  const definition = helpers.defineTool === undefined
    ? {
      name: 'fenggu',
      description: TOOL_DESCRIPTION,
      parameters: TOOL_PARAMETERS_SCHEMA,
      output: { schema: TOOL_OUTPUT_SCHEMA, render },
      execute,
    }
    : helpers.defineTool({
      name: 'fenggu',
      description: TOOL_DESCRIPTION,
      parameters: TOOL_PARAMETERS_SPEC,
      output: { schema: TOOL_OUTPUT_SPEC, render },
      execute,
    })
  ctx.effect(() => tools.register(definition))
}

/**
 * 向 Host 的 `settings` 服务登记本插件的设置页策略。
 *
 * `auto: false` 只关闭 schema 自动页（当前没有 client 消费它），不会隐藏插件自己
 * 注册的设置页；登记本身让设置基础设施知道本插件实例的展示策略。`settings` 是
 * 可选服务：服务缺失、`ctx.inject` 不可用、或该实例已经配置过（`configure` 会抛
 * “Settings presentation is already configured for this plugin instance”）时都
 * 静默忽略，绝不影响插件其余功能。
 * @param {object} ctx - 插件上下文。
 * @returns {object | undefined} `ctx.inject` 的返回值（子上下文 / 帧）；不可用时 `undefined`。
 */
export function registerSettingsPolicy(ctx) {
  try {
    if (typeof ctx?.inject !== 'function') return undefined
    return ctx.inject(['settings'], (child) => {
      child.effect(() => {
        try {
          // 把 `configure` 返回的 disposer 交给 effect 作为 cleanup：插件卸载时撤销
          // 本实例的设置页策略（重复配置会抛错，所以只登记一次）。
          return child.settings.configure({ auto: false }, ctx.fiber)
        } catch {
          /* 已配置过或无设置服务：忽略，不影响插件。 */
          return undefined
        }
      })
    })
  } catch {
    return undefined
  }
}

/**
 * 插件入口。
 * @param {object} ctx - Cordis 上下文。
 * @param {object} config - 本插件的配置（volatile 字段为实时引用）。
 * @returns {Promise<void>} 装配完成。
 */
export async function apply(ctx, config) {
  const log = createLogger(ctx)
  // 进程内一次性访问令牌：只注入首页 HTML，不落盘、不写日志、不进配置。
  // 插件重载或进程重启后令牌轮换，未刷新的旧页面会拿到 403（菜单显示不可用）。
  const accessToken = randomUUID()
  const helpers = await loadHostHelpers(log)
  const unit = await openStorageUnit(ctx, log)
  const store = createStore(unit, log)
  const engine = createHostEngine(ctx, config, helpers, store, log)

  let stopped = false
  /** @type {(() => void) | undefined} */
  let timerDispose

  // 事件监听：全部注册在插件上下文上，卸载时随之撤销。
  ctx.on('agent/pre-step', makePreStepListener(engine, log))
  ctx.on('agent/created', (payload) => {
    // serial 事件：只做同步记账，恢复动作丢到后台，避免拖慢 agent 创建。
    try {
      void engine.onAgentCreated(payload?.agent).catch((error) => {
        log.warn('agent/created 后的谷时补恢复失败', error)
      })
    } catch (error) {
      log.warn('agent/created 记账失败', error)
    }
  })
  ctx.on('agent/disposed', (payload) => {
    try {
      engine.onAgentDisposed(payload?.agent)
    } catch (error) {
      log.warn('agent/disposed 清理失败', error)
    }
  })
  // 任务完成 / 用户停止：撤销暂停标记（fire-and-forget，绝不影响会话）。
  ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'turn/end') return
      const sessionId = session?.id ?? session?.session?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      void engine.onSessionTurnEnd(sessionId, event?.data?.reason).catch((error) => {
        log.warn('撤销暂停标记失败（turn/end）', error)
      })
    } catch (error) {
      log.warn('采集 turn/end 事件失败', error)
    }
  })

  registerCommand(ctx, engine, log)
  registerTool(ctx, engine, helpers, log)
  // 设置页策略：只在 Host 有 settings 服务时登记，缺服务时静默跳过。
  registerSettingsPolicy(ctx)

  // Web 侧栏菜单的唯一通道：两个 JSON 路由由浏览器 bundle 同源调用。
  // 授权凭据是进程内一次性令牌，只通过 tapIndex 注入首页 HTML 的
  // `window.__DSH_FENGGU__`；没有令牌的调用方（含任何非页面客户端）一律 403。
  // 非 Web profile（CLI / Electron 无 webserver）时跳过，不影响其余功能。
  const webServer = getService(ctx, 'webServer')
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    log.info('webServer 服务不可用（非 Web profile），侧栏菜单路由未注册')
  } else {
    if (typeof webServer.tapIndex === 'function') {
      try {
        ctx.effect(() => webServer.tapIndex((html) => injectToken(html, accessToken)))
      } catch (error) {
        log.warn('注入首页访问令牌失败，菜单项将保持隐藏', error)
      }
    } else {
      log.warn('webServer.tapIndex 不可用：浏览器无法取得访问令牌，菜单项将保持隐藏')
    }
    try {
      ctx.effect(() => registerFengguRoutes(webServer, engine, log, accessToken))
      log.info('已注册侧栏菜单路由：GET /fenggu/state、POST /fenggu/mark（令牌鉴权）')
    } catch (error) {
      log.warn('注册侧栏菜单路由失败，菜单项将显示为不可用', error)
    }
  }

  // 定时器链：每轮重新读取 tickMs，改配置即时生效；只保留一个待触发的定时器。
  const scheduleNextTick = () => {
    if (stopped) return
    let delay = DEFAULT_CONFIG.tickMs
    try {
      delay = Math.min(3_600_000, Math.max(1_000, Math.round(Number(engine.config().tickMs) || DEFAULT_CONFIG.tickMs)))
    } catch {
      delay = DEFAULT_CONFIG.tickMs
    }
    try {
      timerDispose = ctx.timeout(() => {
        timerDispose = undefined
        if (stopped) return
        scheduleNextTick()
        void runTick('timer')
      }, delay)
    } catch (error) {
      log.warn('注册峰谷对账定时器失败', error)
    }
  }
  const runTick = async (source) => {
    try {
      const stats = await engine.tick()
      if (stats?.created > 0 || stats?.cancelled > 0 || stats?.settled > 0 || stats?.released > 0) {
        log.info(`第 ${source} 轮对账：${JSON.stringify(stats)}`)
      }
    } catch (error) {
      log.warn(`第 ${source} 轮峰谷对账失败（下轮继续）`, error)
    }
  }

  // 卸载：先停定时器与后续副作用，再释放门闸；之后不会再有 cancel / inject / followup。
  ctx.effect(() => () => {
    stopped = true
    try {
      timerDispose?.()
    } catch {
      /* 忽略。 */
    }
    timerDispose = undefined
    engine.dispose()
    return store.close()
  })

  try {
    await engine.init()
  } catch (error) {
    log.warn('峰谷调度启动校正失败，将以空状态继续（下轮 tick 重试）', error)
  }
  scheduleNextTick()
  const normalized = normalizeConfig(readRawConfig(config))
  log.info(`已启用（时区 ${normalized.timeZone}，对账间隔 ${normalized.tickMs}ms，标记 ${normalized.warnings.length === 0 ? '配置正常' : `配置告警 ${normalized.warnings.length} 条`}）`)
}
