/**
 * 状态文本渲染：把 `lib/engine.js` 产出的纯数据视图渲染成中文文本。
 *
 * 只依赖 `lib/core.js` 的格式化函数，不 import 任何 DSH 包，也不读时钟——
 * 视图里的时间字段全部由发动机算好，因此渲染结果可被单测逐字断言。
 */

import { phaseLabel } from './core.js'

/**
 * 把 `YYYY-MM-DD HH:MM` 这样的本地时间文本裁成「日期 时分」两段展示用。
 * @param {string | null} local - 本地时间文本。
 * @returns {string} 展示文本。
 */
function localOrUnknown(local) {
  return typeof local === 'string' && local.length > 0 ? local : '（无后续阶段切换）'
}

/**
 * 渲染完整状态文本（多行）。
 *
 * 形态与需求文档一致，例如：
 * ```
 * 峰谷调度：已启用 · 当前 谷时 · 下次自动切换 2026-12-10 09:00（峰时，约 14 小时 11 分钟后）
 * 标记：2 个会话（session-3 运行中；session-7 空闲）
 * 本会话：已标记
 * ```
 * @param {object} view - `engine.status()` 的返回视图。
 * @returns {string} 中文状态文本。
 */
export function renderStatusText(view) {
  const header = []
  header.push(`峰谷调度：${view.enabled ? '已启用' : '已停用'}`)
  if (view.dryRun === true) header.push('演练模式')
  if (view.override === 'peak') header.push('手动 hold')
  else if (view.override === 'off') header.push('手动 release')
  header.push(`当前 ${phaseLabel(view.phase)}`)
  // `next` 永远按**真实时间**计算下一次阶段切换，手动覆盖不会改写它。
  if (view.enabled) header.push(`下次自动切换 ${view.next?.text ?? localOrUnknown(null)}`)
  const lines = [header.join(' · ')]
  if (!view.enabled) lines.push('说明：enabled=false，标记会保留，但不会暂停或唤醒任何会话。')
  if (view.override === 'peak' || view.override === 'off') {
    const label = view.override === 'peak' ? 'hold' : 'release'
    lines.push(`手动覆盖：${label}（/fenggu auto 恢复自动判定）`)
  }

  const marked = Array.isArray(view.marked) ? view.marked : []
  if (marked.length === 0) {
    lines.push('标记：0 个会话')
  } else {
    const detail = marked
      .map((entry) => `${entry.sessionId} ${entry.running ? '运行中' : '空闲'}`)
      .join('；')
    lines.push(`标记：${marked.length} 个会话（${detail}）`)
  }

  const current = view.current
  if (current !== undefined && current !== null) {
    let suffix = '未标记'
    if (current.marked) suffix = '已标记'
    else if (current.managed) suffix = `已标记（通过父会话 ${current.root ?? '未知'} 继承）`
    lines.push(`本会话：${suffix}`)
  }

  const paused = Array.isArray(view.paused) ? view.paused : []
  if (paused.length > 0) {
    const roots = new Set(paused.map((record) => record.rootId ?? record.sessionId))
    const goals = paused.filter((record) => record.hasGoal).length
    const retries = paused.filter((record) => record.attempts > 0).length
    const extra = []
    if (goals > 0) extra.push(`${goals} 个含 goal`)
    if (retries > 0) extra.push(`${retries} 个待重试`)
    lines.push(`暂停记录：${paused.length} 个会话 / ${roots.size} 个根${extra.length > 0 ? `（${extra.join('，')}）` : ''}`)
  }

  const pauseMarks = Array.isArray(view.pauseMarks) ? view.pauseMarks : []
  const pauseDetail = pauseMarks.length > 0 ? `（${pauseMarks.map((mark) => mark.sessionId).join('、')}）` : ''
  lines.push(`暂停标记：${pauseMarks.length} 个会话${pauseDetail}`)

  const waiting = Array.isArray(view.waiting) ? view.waiting : []
  if (waiting.length > 0) {
    lines.push(`门闸：${waiting.length} 个会话正在等待谷时（${waiting.join('、')}）`)
  }

  const warnings = Array.isArray(view.configWarnings) ? view.configWarnings : []
  if (warnings.length > 0) {
    const head = warnings.slice(0, 3).join('；')
    const rest = warnings.length > 3 ? `；另有 ${warnings.length - 3} 条` : ''
    lines.push(`配置告警：${head}${rest}`)
  }

  return lines.join('\n')
}

/**
 * 渲染一次标记/取消标记动作的结果文本，并在其后附上完整状态。
 * @param {object} action - 动作结果。
 * @param {string} action.action - `mark` 或 `unmark`。
 * @param {string} action.target - 目标会话 ID。
 * @param {boolean} action.changed - 本次是否真的改变了标记状态。
 * @param {object} view - 动作之后的 `engine.status()` 视图。
 * @returns {string} 中文结果文本。
 */
export function renderActionText({ action, target, changed, view }) {
  const peak = view.phase === 'peak'
  const lines = []
  if (action === 'mark') {
    lines.push(changed ? `已标记会话 ${target}。` : `会话 ${target} 本就是已标记状态。`)
    if (view.dryRun === true) lines.push('演练模式：本次不会真正中止运行中的回合。')
    else if (peak) lines.push('当前是峰时：若该会话正在运行，其当前回合已被立即中止，并已登记为谷时恢复。')
    else lines.push('当前是谷时：本次不会暂停任何会话，进入峰时后生效。')
  } else {
    lines.push(changed ? `已取消会话 ${target} 的标记。` : `会话 ${target} 本就没有标记。`)
    if (peak) lines.push('当前是峰时：该会话的峰时暂停已立即解除。')
    else lines.push('当前是谷时：没有需要解除的暂停。')
  }
  lines.push(renderStatusText(view))
  return lines.join('\n')
}

/**
 * 渲染纯查询类动作（`status` / `list`）的结果文本。
 * @param {object} view - `engine.status()` 视图。
 * @param {'status' | 'list'} action - 动作名。
 * @returns {string} 中文结果文本。
 */
export function renderQueryText(view, action) {
  if (action === 'list') {
    const marked = Array.isArray(view.marked) ? view.marked : []
    if (marked.length === 0) return `峰谷调度：当前没有标记任何会话。\n${renderStatusText(view)}`
    return `峰谷调度：共标记 ${marked.length} 个会话。\n${renderStatusText(view)}`
  }
  return renderStatusText(view)
}

/**
 * 渲染一次手动阶段覆盖动作（hold / release / auto）的结果文本，并附上完整状态。
 * @param {object} action - 动作结果。
 * @param {'hold' | 'release' | 'auto'} action.action - 动作名。
 * @param {object} action.view - 动作之后的 `engine.status()` 视图。
 * @returns {string} 中文结果文本。
 */
export function renderOverrideText({ action, view }) {
  const lines = []
  if (action === 'hold') lines.push('已手动 hold：生效阶段强制为峰时（仅进程内生效，不持久化，重启后恢复自动判定）。')
  else if (action === 'release') lines.push('已手动 release：生效阶段强制为谷时（仅进程内生效，不持久化，重启后恢复自动判定）。')
  else lines.push('已恢复自动判定（auto）：生效阶段重新按真实时间计算。')
  lines.push(renderStatusText(view))
  return lines.join('\n')
}

/**
 * 把一次动作结果压成工具返回的 JSON（字段与 `index.js` 的 output schema 一一对应）。
 *
 * 缺失的可选字段直接省略，不写 `null`，因此每个出现的字段都满足声明类型。
 * @param {object} result - `engine.command()` 的返回结果。
 * @returns {object} JSON 安全的工具返回值。
 */
export function buildToolValue(result) {
  const view = result?.view ?? {}
  const next = view.next ?? {}
  const current = view.current
  const value = {
    ok: result?.ok === true,
    action: String(result?.action ?? ''),
    phase: String(view.phase ?? 'off'),
    enabled: view.enabled === true,
    dryRun: view.dryRun === true,
    marked: (Array.isArray(view.marked) ? view.marked : []).map((entry) => ({
      sessionId: String(entry.sessionId),
      running: entry.running === true,
    })),
    currentMarked: current?.marked === true,
    text: String(result?.text ?? ''),
  }
  if (typeof view.timeZone === 'string') value.timeZone = view.timeZone
  if (Number.isFinite(next.at)) value.nextBoundary = new Date(next.at).toISOString()
  if (typeof next.local === 'string') value.nextBoundaryLocal = next.local
  if (typeof next.nextPhase === 'string') value.nextPhase = next.nextPhase
  if (typeof current?.sessionId === 'string') {
    value.currentSession = current.sessionId
    value.currentManaged = current.managed === true
  }
  if (Array.isArray(view.paused)) value.paused = view.paused.length
  if (Array.isArray(view.pauseMarks)) value.pauseMarked = view.pauseMarks.length
  if (Array.isArray(view.waiting)) value.waiting = view.waiting.length
  if (typeof result?.changed === 'boolean') value.changed = result.changed
  if (typeof result?.target === 'string') value.target = result.target
  return value
}
