/**
 * 峰谷计价自动调度（fenggu）—— Web 左栏会话「…」菜单与 Settings 设置页的 Client 半体。
 *
 * 只做四件事：
 * 1. 注册中文 / 英文字典（`fenggu` 命名空间）与半月图标（`fenggu.moon`）；
 * 2. 向 `ctx.contextMenus` 注册 `session` 目标菜单项（order 500，排在归档之前）；
 * 3. 打开菜单时向 Host 的 `GET /fenggu/state` 读状态，点击时向 `POST /fenggu/mark`
 *    切换标记。Host 侧不激活 Agent，只读状态与写标记；
 * 4. 向 Settings 面板注册「峰谷调度」页（`settings.section`，id `fenggu`，order 65）：
 *    查看并编辑本插件的 9 个 volatile 配置字段，保存经 `ctx.configForms` 写入当前
 *    profile 的用户层，下一轮 tick 立即生效、无需重启插件。
 *
 * 约束（照 `dsh-doc` 的 UI 插件规范）：
 * - 不 import 任何 Harness Client 包，只用浏览器模块表里的 `react`；
 * - 不用 JSX，全部 `React.createElement`；
 * - 不直接写 DOM、不把节点追加到文档根；所有副作用都注册在 `apply` 里并交给
 *   `ctx.effect` / `ctx.inject` 管理的子上下文。
 *
 * 该文件由 `@deepseek-ai/dsh-client-modules` 按 package.json 的 `dsh.client` 声明
 * 直接作为浏览器 bundle 提供（`exports["./client"]`），无需构建步骤。
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-fenggu',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Client locale 命名空间。 */
    const NS = 'fenggu'
    /** Host 状态路由。 */
    const STATE_PATH = '/fenggu/state'
    /** Host 标记路由。 */
    const MARK_PATH = '/fenggu/mark'
    /** Host 与浏览器 bundle 约定的客户端标识头（诊断用，不是凭据）。 */
    const CLIENT_HEADER = 'x-fenggu-client'
    /** 该头唯一接受的取值。 */
    const CLIENT_HEADER_VALUE = '1'
    /** 首页注入的进程内访问令牌头。 */
    const TOKEN_HEADER = 'x-fenggu-token'
    /** 首页注入令牌的全局变量名（Host 用 tapIndex 写入）。 */
    const TOKEN_GLOBAL = '__DSH_FENGGU__'
    /** 图标 key（与 `contextMenu.icon` 的注册一致）。 */
    const ICON_KEY = 'fenggu.moon'
    /** 菜单项在 `session` 目标里的排序：内置项 pin=100、rename=200、fork=300、archive=600。 */
    const MENU_ORDER = 500
    /** 菜单贡献 id（每个目标族内唯一）。 */
    const MENU_ID = 'fenggu.schedule'
    /** Settings 页在导航里的排序（现有 occupants：account=-10、general=0、models=10、plugins=15、agent-presets=20、remote-connection=25、token-stats=36、dsh-approval-gate=60）。 */
    const SETTINGS_ORDER = 65

    /** 中英文字典；`ctx.locale.register` 要求 `zh` / `en` 两个基线语言完整。 */
    const DICT = {
      zh: {
        'menu.add': '加入谷时调度',
        'menu.remove': '移出谷时调度',
        'menu.pausedSuffix': '（峰时暂停中）',
        'menu.unavailable': '谷时调度不可用（Host 未响应）',
        'toast.added': '已加入谷时调度：峰时自动暂停，谷时自动恢复',
        'toast.removed': '已移出谷时调度',
        'failure': '操作失败：请确认峰谷调度插件已启用',
        'settings.title': '峰谷调度',
        'settings.description': '查看并修改峰谷调度的全部配置：保存写入当前 profile 的用户层，下一轮对账（默认 20 秒内）立即生效，无需重启插件。',
        'settings.groupSchedule': '调度',
        'settings.groupTime': '时间',
        'settings.groupWindows': '峰时窗口',
        'settings.groupHolidays': '节假日',
        'settings.groupResume': '谷时恢复',
        'settings.enabled': '总开关',
        'settings.enabledHint': '停用时立即释放所有门闸、不再暂停或唤醒任何会话，但保留标记。',
        'settings.dryRun': '演练模式',
        'settings.dryRunHint': '只记录本应暂停或恢复什么并写日志，不真正执行 cancel / goal.pause / inject / followup，也不布门闸。',
        'settings.pauseSubagents': '连子代理一起暂停',
        'settings.pauseSubagentsHint': '开启时，被标记会话的后代（沿 parentSession 链）也进入管理范围。',
        'settings.pauseGoals': '暂停进行中的 goal',
        'settings.pauseGoalsHint': '峰时暂停会话上处于 active 的 goal，并在谷时用记录的 revision 恢复。',
        'settings.timeZone': '时区',
        'settings.timeZoneHint': '峰谷窗口与节假日使用的 IANA 时区，例如 Asia/Shanghai。非法值会回退为 Asia/Shanghai。',
        'settings.tickMs': '对账间隔（毫秒）',
        'settings.tickMsHint': '峰谷对账间隔，1000–3600000 毫秒，默认 20000。改小可让阶段切换更及时。',
        'settings.peakWindows': '峰时窗口',
        'settings.peakWindowsHint': '每个窗口用当日本地时间表示区间 [start, end)；同一天内重叠的窗口自动合并，end 等于 start 视为非法。',
        'settings.weekdays': '星期（1 = 周一 … 7 = 周日）',
        'settings.start': '开始',
        'settings.end': '结束',
        'settings.addWindow': '添加窗口',
        'settings.removeWindow': '删除窗口',
        'settings.crossMidnightHint': 'end 小于 start 表示跨午夜，窗口归属起始日。',
        'settings.holidays': '节假日（YYYY-MM-DD）',
        'settings.holidaysHint': '命中的本地日期整天没有峰时；跨午夜窗口按起始日判断。保存时会自动去重并排序。',
        'settings.addHoliday': '添加日期',
        'settings.removeHoliday': '删除日期',
        'settings.resumePrompt': '谷时恢复提示词',
        'settings.resumePromptHint': '谷时唤醒根会话时发送的提示词；不能为空。',
        'settings.overridden': '已覆盖',
        'settings.resetField': '恢复默认',
        'settings.resetAll': '恢复全部默认',
        'settings.save': '保存',
        'settings.saving': '保存中…',
        'settings.saved': '已保存，下一轮对账立即生效。',
        'settings.saveFailed': '保存失败，请检查后重试。',
        'settings.discard': '放弃修改',
        'settings.dirtyHint': '有未保存的修改',
        'settings.loading': '正在加载配置…',
        'settings.readOnly': '当前 profile 的设置为只读，无法修改。',
        'settings.unavailable': '该配置当前不可用（Host 未提供峰谷调度设置）。',
        'settings.invalidTimeZone': '时区无效，请填写合法的 IANA 时区（例如 Asia/Shanghai）。',
        'settings.invalidTickMs': '对账间隔必须是 1000–3600000 之间的整数毫秒。',
        'settings.invalidTime': '时间格式应为 HH:MM（00:00–23:59）。',
        'settings.invalidWeekdays': '每个窗口至少要选一个星期，且只能是 1–7。',
        'settings.invalidWindowRange': '开始与结束时间不能相同；跨午夜请让结束时间早于开始时间。',
        'settings.invalidDate': '日期格式应为 YYYY-MM-DD，且必须是真实存在的日期。',
        'settings.emptyResumePrompt': '谷时恢复提示词不能为空。',
        'settings.noChanges': '没有需要保存的修改。',
        'settings.on': '开',
        'settings.off': '关',
      },
      en: {
        'menu.add': 'Add to off-peak scheduling',
        'menu.remove': 'Remove from off-peak scheduling',
        'menu.pausedSuffix': ' (paused at peak)',
        'menu.unavailable': 'Off-peak scheduling unavailable (host not responding)',
        'toast.added': 'Added to off-peak scheduling: the session pauses at peak and resumes off-peak',
        'toast.removed': 'Removed from off-peak scheduling',
        'failure': 'Action failed: check that the peak/off-peak scheduler plugin is enabled',
        'settings.title': 'Peak/off-peak scheduling',
        'settings.description': 'View and edit every peak/off-peak scheduling setting. Saves go to the current profile user layer and take effect on the next reconciliation tick (within 20 seconds by default), without restarting the plugin.',
        'settings.groupSchedule': 'Schedule',
        'settings.groupTime': 'Time',
        'settings.groupWindows': 'Peak windows',
        'settings.groupHolidays': 'Holidays',
        'settings.groupResume': 'Off-peak resume',
        'settings.enabled': 'Master switch',
        'settings.enabledHint': 'When disabled, every gate is released and no session is paused or woken; marks are kept.',
        'settings.dryRun': 'Rehearsal mode',
        'settings.dryRunHint': 'Logs what would be paused or resumed without cancelling, pausing goals, injecting, or sending followups, and installs no gate.',
        'settings.pauseSubagents': 'Pause subagents too',
        'settings.pauseSubagentsHint': 'When enabled, descendants of a marked session (following the parentSession chain) are managed as well.',
        'settings.pauseGoals': 'Pause active goals',
        'settings.pauseGoalsHint': 'Pauses active goals on the session at peak and resumes them off-peak from the recorded revision.',
        'settings.timeZone': 'Time zone',
        'settings.timeZoneHint': 'IANA time zone used by peak windows and holidays, for example Asia/Shanghai. An invalid value falls back to Asia/Shanghai.',
        'settings.tickMs': 'Reconciliation interval (ms)',
        'settings.tickMsHint': 'Peak/off-peak reconciliation interval from 1000 to 3600000 milliseconds; default 20000. A smaller value switches phases sooner.',
        'settings.peakWindows': 'Peak windows',
        'settings.peakWindowsHint': 'Each window is the local-time interval [start, end). Overlapping windows on the same day are merged; end equal to start is invalid.',
        'settings.weekdays': 'Weekday (1 = Monday … 7 = Sunday)',
        'settings.start': 'Start',
        'settings.end': 'End',
        'settings.addWindow': 'Add window',
        'settings.removeWindow': 'Remove window',
        'settings.crossMidnightHint': 'An end earlier than start crosses midnight and belongs to the start day.',
        'settings.holidays': 'Holidays (YYYY-MM-DD)',
        'settings.holidaysHint': 'A matched local date has no peak for the whole day; cross-midnight windows are judged by their start day. Duplicates are removed and the list is sorted on save.',
        'settings.addHoliday': 'Add date',
        'settings.removeHoliday': 'Remove date',
        'settings.resumePrompt': 'Off-peak resume prompt',
        'settings.resumePromptHint': 'Prompt sent when a root session is woken off-peak; it cannot be empty.',
        'settings.overridden': 'Overridden',
        'settings.resetField': 'Reset to default',
        'settings.resetAll': 'Reset all to defaults',
        'settings.save': 'Save',
        'settings.saving': 'Saving…',
        'settings.saved': 'Saved; the next reconciliation tick picks it up.',
        'settings.saveFailed': 'Save failed. Check the values and try again.',
        'settings.discard': 'Discard changes',
        'settings.dirtyHint': 'Unsaved changes',
        'settings.loading': 'Loading settings…',
        'settings.readOnly': 'Settings are read-only in this profile.',
        'settings.unavailable': 'These settings are unavailable because the host does not serve them.',
        'settings.invalidTimeZone': 'Enter a valid IANA time zone, for example Asia/Shanghai.',
        'settings.invalidTickMs': 'Enter an integer number of milliseconds from 1000 to 3600000.',
        'settings.invalidTime': 'Enter a time as HH:MM (00:00–23:59).',
        'settings.invalidWeekdays': 'Each window needs at least one weekday from 1 to 7.',
        'settings.invalidWindowRange': 'Start and end cannot be equal; for a cross-midnight window, make end earlier than start.',
        'settings.invalidDate': 'Enter a real date as YYYY-MM-DD.',
        'settings.emptyResumePrompt': 'The off-peak resume prompt cannot be empty.',
        'settings.noChanges': 'There is nothing to save.',
        'settings.on': 'On',
        'settings.off': 'Off',
      },
    }

    /**
     * 半月图标：16×16（可传 `size`），`currentColor`，装饰性（`aria-hidden`）。
     * @param {{size?: number}} [props] - 图标槽位传入的尺寸。
     * @returns {object} React 元素。
     */
    function MoonIcon(props) {
      const size = Number.isFinite(props?.size) ? props.size : 16
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'currentColor',
        focusable: false,
        'aria-hidden': true,
        style: { display: 'block' },
      }, h('path', {
        d: 'M13 9.4A5.4 5.4 0 0 1 6.6 3a5.6 5.6 0 1 0 6.4 6.4Z',
      }))
    }

    /**
     * 请求 Host 的 JSON 路由；非 2xx、非 JSON、`ok !== true` 都抛错。
     * @param {string} url - 同源路径（含 query）。
     * @param {RequestInit} init - fetch 选项。
     * @param {AbortSignal | undefined} signal - 取消信号。
     * @returns {Promise<object>} 解析后的 JSON 对象。
     */
    async function fetchJson(url, init, signal) {
      const response = await fetch(url, {
        ...init,
        signal,
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (response.ok !== true) throw new Error(`fenggu: HTTP ${response.status}`)
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error('fenggu: response is not valid JSON')
      }
      if (data === null || typeof data !== 'object' || data.ok !== true) {
        throw new Error('fenggu: unexpected response payload')
      }
      return data
    }

    /**
     * 读取 Host 注入到首页的进程内令牌。
     *
     * 读不到（Desktop 的 `file://` 页面没有 Host 注入、插件未提供 tapIndex、
     * 或注入失败）时返回 `undefined`，调用方应隐藏菜单项而不是显示一个永远失败的项。
     * @returns {string | undefined} 令牌；不可用时 `undefined`。
     */
    function readToken() {
      try {
        if (typeof window === 'undefined') return undefined
        const token = window[TOKEN_GLOBAL]?.token
        return typeof token === 'string' && token.length > 0 ? token : undefined
      } catch {
        return undefined
      }
    }

    /**
     * 不可用占位项：不静默隐藏，让用户知道「插件在、但会话侧没响应」。
     * @param {(key: string) => string} t - 翻译函数。
     * @returns {object} 禁用的菜单动作。
     */
    function unavailableAction(t) {
      return { id: 'fenggu.unavailable', label: t('menu.unavailable'), disabled: true }
    }

    // ------------------------------------------------------------------
    // 设置页：字段、草稿与校验（纯函数）
    // ------------------------------------------------------------------

    /** 设置页字段（顺序即表单顺序，与 Host Config schema 的 9 个 volatile 字段一一对应）。 */
    const SETTINGS_FIELDS = ['enabled', 'dryRun', 'timeZone', 'peakWindows', 'holidays', 'pauseSubagents', 'pauseGoals', 'resumePrompt', 'tickMs']

    /** 布尔开关字段。 */
    const SWITCH_FIELDS = ['enabled', 'dryRun', 'pauseSubagents', 'pauseGoals']

    /** 合法的 `HH:MM` 时间。 */
    const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/u

    /** 合法的日期文本。 */
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u

    /** 整数毫秒文本。 */
    const INTEGER_RE = /^\d+$/u

    /**
     * 复制窗口数组（去掉非法星期，保留原始文本，交给保存前校验）。
     * @param {unknown} windows - 配置里的窗口数组。
     * @returns {Array<{weekdays: number[], start: string, end: string}>} 草稿副本。
     */
    function cloneWindows(windows) {
      if (!Array.isArray(windows)) return []
      return windows.map((win) => ({
        weekdays: Array.isArray(win?.weekdays)
          ? win.weekdays.map(Number).filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
          : [],
        start: typeof win?.start === 'string' ? win.start : '',
        end: typeof win?.end === 'string' ? win.end : '',
      }))
    }

    /**
     * 复制节假日数组。
     * @param {unknown} holidays - 配置里的节假日数组。
     * @returns {string[]} 草稿副本。
     */
    function cloneHolidays(holidays) {
      return Array.isArray(holidays) ? holidays.filter((item) => typeof item === 'string') : []
    }

    /**
     * 把某个字段的配置值转换成草稿值（tickMs 用文本输入，布尔用布尔，数组深拷贝）。
     * @param {string} field - 字段名。
     * @param {unknown} raw - 配置值或 base 值。
     * @returns {unknown} 草稿值。
     */
    function draftValueFor(field, raw) {
      if (field === 'peakWindows') return cloneWindows(raw)
      if (field === 'holidays') return cloneHolidays(raw)
      if (field === 'tickMs') return raw === undefined || raw === null ? '' : String(raw)
      if (SWITCH_FIELDS.includes(field)) return raw === true
      return typeof raw === 'string' ? raw : ''
    }

    /**
     * 用配置快照构造一份完整草稿。
     * @param {object | undefined} value - `ConfigForm.getSnapshot().value`。
     * @returns {object} 9 字段草稿。
     */
    function draftFromValue(value) {
      const draft = {}
      for (const field of SETTINGS_FIELDS) draft[field] = draftValueFor(field, value?.[field])
      return draft
    }

    /**
     * 排序并去重星期编号（只保留 1–7 的整数）。
     * @param {unknown} days - 星期数组。
     * @returns {number[]} 升序去重数组。
     */
    function sortedWeekdays(days) {
      const out = []
      for (const raw of Array.isArray(days) ? days : []) {
        const day = Number(raw)
        if (Number.isInteger(day) && day >= 1 && day <= 7 && !out.includes(day)) out.push(day)
      }
      return out.sort((left, right) => left - right)
    }

    /**
     * 把窗口数组规范化为可比较 / 可保存的形态（星期排序去重）。
     * @param {unknown} windows - 窗口数组。
     * @returns {Array<{weekdays: number[], start: string, end: string}>} 规范化窗口数组。
     */
    function normalizeWindows(windows) {
      return (Array.isArray(windows) ? windows : []).map((win) => ({
        weekdays: sortedWeekdays(win?.weekdays),
        start: String(win?.start ?? ''),
        end: String(win?.end ?? ''),
      }))
    }

    /**
     * 把节假日数组规范化为去重排序后的形态。
     * @param {unknown} holidays - 节假日数组。
     * @returns {string[]} 去重排序后的日期数组。
     */
    function normalizeHolidays(holidays) {
      const out = []
      for (const raw of Array.isArray(holidays) ? holidays : []) {
        const text = String(raw ?? '').trim()
        if (!out.includes(text)) out.push(text)
      }
      return out.sort()
    }

    /**
     * 判断时区是否可用。
     * @param {string} timeZone - IANA 时区。
     * @returns {boolean} 合法时 `true`。
     */
    function isValidTimeZone(timeZone) {
      if (typeof timeZone !== 'string' || timeZone.length === 0) return false
      try {
        new Intl.DateTimeFormat('en', { timeZone })
        return true
      } catch {
        return false
      }
    }

    /**
     * 判断日期文本是否是真实存在的 `YYYY-MM-DD`。
     * @param {string} text - 日期文本。
     * @returns {boolean} 合法时 `true`。
     */
    function isValidDate(text) {
      if (!DATE_RE.test(text)) return false
      const [year, month, day] = text.split('-').map(Number)
      if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
      const date = new Date(Date.UTC(year, month - 1, day))
      return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    }

    /**
     * 比较草稿字段与配置值是否一致（用于 dirty 判定）。
     * @param {string} field - 字段名。
     * @param {unknown} left - 草稿值。
     * @param {unknown} right - 配置值。
     * @returns {boolean} 一致时 `true`。
     */
    function fieldEquals(field, left, right) {
      if (field === 'tickMs') {
        const leftNumber = Number(String(left ?? '').trim())
        const rightNumber = Number(right)
        if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber === rightNumber
        return String(left ?? '') === String(right ?? '')
      }
      if (field === 'peakWindows') return JSON.stringify(normalizeWindows(left)) === JSON.stringify(normalizeWindows(right))
      if (field === 'holidays') return JSON.stringify(normalizeHolidays(left)) === JSON.stringify(normalizeHolidays(right))
      if (SWITCH_FIELDS.includes(field)) return (left === true) === (right === true)
      return String(left ?? '') === String(right ?? '')
    }

    /**
     * 把草稿规范化为提交给 Host 的字段值。
     * @param {object} draft - 当前草稿。
     * @returns {object} 规范化后的 9 字段值。
     */
    function normalizeDraftForSave(draft) {
      const normalized = {}
      for (const field of SETTINGS_FIELDS) {
        if (field === 'peakWindows') {
          normalized[field] = normalizeWindows(draft[field]).map((win) => ({
            weekdays: win.weekdays,
            start: win.start.trim(),
            end: win.end.trim(),
          }))
        } else if (field === 'holidays') {
          normalized[field] = normalizeHolidays(draft[field])
        } else if (field === 'tickMs') {
          normalized[field] = Number(String(draft[field] ?? '').trim())
        } else if (SWITCH_FIELDS.includes(field)) {
          normalized[field] = draft[field] === true
        } else if (field === 'timeZone') {
          normalized[field] = String(draft[field] ?? '').trim()
        } else {
          normalized[field] = String(draft[field] ?? '')
        }
      }
      return normalized
    }

    /**
     * 校验草稿；返回「字段 → 文案键」的错误表。
     * @param {object} draft - 当前草稿。
     * @returns {Record<string, string>} 错误表；无错误时为空对象。
     */
    function validateDraft(draft) {
      const errors = {}

      const timeZone = String(draft.timeZone ?? '').trim()
      if (!isValidTimeZone(timeZone)) errors.timeZone = 'settings.invalidTimeZone'

      const tickText = String(draft.tickMs ?? '').trim()
      const tickMs = Number(tickText)
      if (!INTEGER_RE.test(tickText) || !Number.isInteger(tickMs) || tickMs < 1000 || tickMs > 3600000) {
        errors.tickMs = 'settings.invalidTickMs'
      }

      const windows = Array.isArray(draft.peakWindows) ? draft.peakWindows : []
      for (const win of windows) {
        const days = Array.isArray(win?.weekdays) ? win.weekdays : []
        if (days.length === 0 || !days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)) {
          errors.peakWindows = 'settings.invalidWeekdays'
          break
        }
        const start = typeof win?.start === 'string' ? win.start : ''
        const end = typeof win?.end === 'string' ? win.end : ''
        if (!TIME_RE.test(start) || !TIME_RE.test(end)) {
          errors.peakWindows = 'settings.invalidTime'
          break
        }
        if (start === end) {
          errors.peakWindows = 'settings.invalidWindowRange'
          break
        }
      }

      const holidays = Array.isArray(draft.holidays) ? draft.holidays : []
      if (!holidays.every((item) => isValidDate(String(item ?? '').trim()))) errors.holidays = 'settings.invalidDate'

      if (String(draft.resumePrompt ?? '').trim().length === 0) errors.resumePrompt = 'settings.emptyResumePrompt'

      return errors
    }

    /**
     * 构造设置页控制器：持有草稿、脏字段、校验错误与保存状态，并订阅 `ConfigForm`。
     *
     * 快照对象缓存，`getSnapshot()` 在状态不变时返回同一引用，供 `useSyncExternalStore` 使用。
     * @param {object} form - `ctx.configForms.get('fenggu')` 返回的共享表单。
     * @param {(key: string) => string} t - 翻译函数。
     * @returns {object} 控制器。
     */
    function createSettingsController(form, t) {
      const listeners = new Set()
      let disposed = false
      let status = 'loading'
      let value
      let base
      let user
      let writable = true
      let draft = draftFromValue(undefined)
      let dirtyFields = new Set()
      let resetFields = new Set()
      let errors = {}
      let saving = false
      let message
      let snapshot = null

      /** 生成新快照并通知订阅者。 */
      function publish() {
        snapshot = {
          status,
          value,
          base,
          user,
          writable,
          draft,
          dirty: dirtyFields.size > 0,
          dirtyFields: Array.from(dirtyFields),
          resetFields: Array.from(resetFields),
          errors,
          saving,
          message,
        }
        for (const listener of Array.from(listeners)) {
          try {
            listener()
          } catch {
            /* 单个订阅者异常不影响其余订阅者。 */
          }
        }
      }

      /** 读取表单快照（读取失败按不可用处理，绝不抛出到页面）。 */
      function readFormSnapshot() {
        try {
          const next = form.getSnapshot()
          return next !== null && typeof next === 'object' ? next : { status: 'unavailable' }
        } catch {
          return { status: 'unavailable' }
        }
      }

      /** 表单快照变化：无脏字段时用最新值重建草稿，并同步 base / user / writable。 */
      function applySnapshot() {
        if (disposed) return
        const next = readFormSnapshot()
        status = next.status === 'ready' || next.status === 'loading' || next.status === 'unavailable'
          ? next.status
          : 'unavailable'
        value = next.value
        base = next.base
        user = next.user
        writable = next.writable !== false
        if (status === 'ready' && dirtyFields.size === 0) {
          draft = draftFromValue(value)
          errors = {}
        }
        publish()
      }

      /** 重新计算脏字段：resetFields 中的字段恒为脏，其余按草稿与快照值比较。 */
      function recomputeDirty() {
        const next = new Set()
        for (const field of SETTINGS_FIELDS) {
          if (resetFields.has(field)) {
            next.add(field)
            continue
          }
          if (!fieldEquals(field, draft[field], value?.[field])) next.add(field)
        }
        dirtyFields = next
      }

      /**
       * 编辑一个字段（编辑后该字段不再是「恢复默认」状态）。
       * @param {string} field - 字段名。
       * @param {unknown} nextValue - 新草稿值。
       * @returns {void}
       */
      function setField(field, nextValue) {
        if (disposed || saving || !SETTINGS_FIELDS.includes(field)) return
        draft = { ...draft, [field]: nextValue }
        resetFields.delete(field)
        if (errors[field] !== undefined) {
          const nextErrors = { ...errors }
          delete nextErrors[field]
          errors = nextErrors
        }
        message = undefined
        recomputeDirty()
        publish()
      }

      /**
       * 切换一个布尔字段。
       * @param {string} field - 布尔字段名。
       * @returns {void}
       */
      function toggle(field) {
        setField(field, draft[field] !== true)
      }

      /**
       * 修改某个窗口的部分字段。
       * @param {number} index - 窗口下标。
       * @param {object} patch - `{weekdays?, start?, end?}`。
       * @returns {void}
       */
      function setWindow(index, patch) {
        if (!Array.isArray(draft.peakWindows) || index < 0 || index >= draft.peakWindows.length) return
        const windows = draft.peakWindows.map((win, at) => (at === index ? { ...win, ...patch } : win))
        setField('peakWindows', windows)
      }

      /**
       * 切换某个窗口里的一个星期。
       * @param {number} index - 窗口下标。
       * @param {number} day - ISO 星期编号 1–7。
       * @returns {void}
       */
      function toggleWeekday(index, day) {
        if (!Array.isArray(draft.peakWindows) || index < 0 || index >= draft.peakWindows.length) return
        const windows = draft.peakWindows.map((win, at) => {
          if (at !== index) return win
          const days = Array.isArray(win.weekdays) ? win.weekdays : []
          return { ...win, weekdays: sortedWeekdays(days.includes(day) ? days.filter((item) => item !== day) : [...days, day]) }
        })
        setField('peakWindows', windows)
      }

      /** 追加一个默认窗口。 */
      function addWindow() {
        const windows = Array.isArray(draft.peakWindows) ? draft.peakWindows : []
        setField('peakWindows', [...windows, { weekdays: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' }])
      }

      /**
       * 删除一个窗口。
       * @param {number} index - 窗口下标。
       * @returns {void}
       */
      function removeWindow(index) {
        if (!Array.isArray(draft.peakWindows)) return
        setField('peakWindows', draft.peakWindows.filter((_win, at) => at !== index))
      }

      /**
       * 修改某个节假日。
       * @param {number} index - 节假日下标。
       * @param {string} text - 日期文本。
       * @returns {void}
       */
      function setHoliday(index, text) {
        if (!Array.isArray(draft.holidays)) return
        setField('holidays', draft.holidays.map((item, at) => (at === index ? text : item)))
      }

      /** 追加一个空日期（保存前会被校验拦下）。 */
      function addHoliday() {
        const holidays = Array.isArray(draft.holidays) ? draft.holidays : []
        setField('holidays', [...holidays, ''])
      }

      /**
       * 删除一个节假日。
       * @param {number} index - 节假日下标。
       * @returns {void}
       */
      function removeHoliday(index) {
        if (!Array.isArray(draft.holidays)) return
        setField('holidays', draft.holidays.filter((_item, at) => at !== index))
      }

      /**
       * 把某个字段恢复为继承值（保存时发 `unset`）。
       * @param {string} field - 字段名。
       * @param {boolean} [onlyState] - 为 true 时只改状态、不发布（供 resetAll 复用）。
       * @returns {void}
       */
      function resetFieldState(field, onlyState) {
        const fallback = base !== null && typeof base === 'object' && Object.prototype.hasOwnProperty.call(base, field)
          ? base[field]
          : value?.[field]
        draft = { ...draft, [field]: draftValueFor(field, fallback) }
        resetFields.add(field)
        if (errors[field] !== undefined) {
          const nextErrors = { ...errors }
          delete nextErrors[field]
          errors = nextErrors
        }
        message = undefined
        if (onlyState !== true) {
          recomputeDirty()
          publish()
        }
      }

      /**
       * 把某个字段恢复为继承值。
       * @param {string} field - 字段名。
       * @returns {void}
       */
      function resetField(field) {
        if (disposed || saving || !SETTINGS_FIELDS.includes(field)) return
        resetFieldState(field, false)
      }

      /** 把所有字段恢复为继承值（保存时全部发 `unset`）。 */
      function resetAll() {
        if (disposed || saving) return
        for (const field of SETTINGS_FIELDS) resetFieldState(field, true)
        recomputeDirty()
        publish()
      }

      /** 放弃全部未保存修改，回到最新快照值。 */
      function discard() {
        if (disposed || saving) return
        draft = draftFromValue(value)
        dirtyFields = new Set()
        resetFields = new Set()
        errors = {}
        message = undefined
        publish()
      }

      /**
       * 校验并提交草稿：只对变化的字段或「恢复默认」字段发原子操作。
       * @returns {Promise<void>} 提交结束。
       */
      async function save() {
        if (disposed || saving || !writable || status !== 'ready') return
        const nextErrors = validateDraft(draft)
        errors = nextErrors
        if (Object.keys(nextErrors).length > 0) {
          message = undefined
          publish()
          return
        }
        const normalized = normalizeDraftForSave(draft)
        const ops = []
        for (const field of SETTINGS_FIELDS) {
          if (resetFields.has(field)) {
            ops.push({ op: 'unset', path: [field] })
            continue
          }
          if (!fieldEquals(field, normalized[field], value?.[field])) {
            ops.push({ op: 'set', path: [field], value: normalized[field] })
          }
        }
        if (ops.length === 0) {
          message = { kind: 'success', text: t('settings.noChanges') }
          dirtyFields = new Set()
          resetFields = new Set()
          publish()
          return
        }
        saving = true
        message = undefined
        publish()
        try {
          const accepted = await form.mutate(ops)
          if (disposed) return
          saving = false
          if (accepted === true) {
            dirtyFields = new Set()
            resetFields = new Set()
            errors = {}
            const next = readFormSnapshot()
            status = next.status
            value = next.value
            base = next.base
            user = next.user
            writable = next.writable !== false
            // Host 可能在 mutate resolve 前就把规范化后的值折回镜像；重建草稿，
            // 避免继续显示未规范化的输入（如重复日期、带空格的数字）。
            if (status === 'ready') draft = draftFromValue(next.value)
            message = { kind: 'success', text: t('settings.saved') }
          } else {
            message = { kind: 'error', text: t('settings.saveFailed') }
          }
          publish()
        } catch (error) {
          if (disposed) return
          saving = false
          const detail = error instanceof Error ? error.message : String(error)
          message = { kind: 'error', text: `${t('settings.saveFailed')} ${detail}` }
          publish()
        }
      }

      /**
       * 订阅快照变化。
       * @param {() => void} listener - 监听器。
       * @returns {() => void} 取消订阅。
       */
      function subscribe(listener) {
        if (typeof listener !== 'function') return () => {}
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }

      /** @returns {object} 当前快照引用。 */
      function getSnapshot() {
        return snapshot
      }

      /** 释放：取消表单订阅并停止发布。 */
      function dispose() {
        if (disposed) return
        disposed = true
        listeners.clear()
        try {
          unsubscribe()
        } catch {
          /* 忽略。 */
        }
      }

      let unsubscribe = () => {}
      if (typeof form?.subscribe === 'function') {
        try {
          unsubscribe = form.subscribe(applySnapshot)
        } catch {
          unsubscribe = () => {}
        }
      }
      applySnapshot()

      return {
        getSnapshot,
        subscribe,
        setField,
        toggle,
        setWindow,
        toggleWeekday,
        addWindow,
        removeWindow,
        setHoliday,
        addHoliday,
        removeHoliday,
        resetField,
        resetAll,
        discard,
        save,
        dispose,
      }
    }

    /** 设置页样式：只使用 `--dsw-*` 主题 token 与带回退的圆角变量，字体继承。 */
    const SETTINGS_CSS = `
.fg-settings { display:flex; flex-direction:column; gap:18px; min-width:0; padding:2px 0 8px; color:var(--dsw-alias-label-primary); font-size:14px; line-height:22px; }
.fg-settings-header { display:flex; flex-direction:column; gap:6px; min-width:0; }
.fg-settings-title { margin:0; font-size:18px; font-weight:500; line-height:28px; }
.fg-settings-description { margin:0; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:20px; }
.fg-settings-status { min-height:18px; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; }
.fg-settings-status.is-error { color:var(--dsw-alias-state-error-primary); }
.fg-settings-status.is-success { color:var(--dsw-alias-state-success-primary); }
.fg-settings-group { display:flex; flex-direction:column; gap:8px; min-width:0; }
.fg-settings-group-head { display:flex; align-items:center; justify-content:space-between; gap:8px; min-width:0; flex-wrap:wrap; }
.fg-settings-group-title { margin:0; color:var(--dsw-alias-label-secondary); font-size:13px; font-weight:500; line-height:22px; }
.fg-settings-group-tools { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.fg-settings-card { display:flex; flex-direction:column; min-width:0; padding:2px 14px; border:1px solid var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-bg-layer-1); }
.fg-settings-row { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; padding:12px 0; flex-wrap:wrap; }
.fg-settings-row + .fg-settings-row { border-top:1px solid var(--dsw-alias-border-l2); }
.fg-settings-row-text { display:flex; flex-direction:column; gap:2px; flex:1 1 220px; min-width:0; }
.fg-settings-row-control { display:flex; align-items:center; gap:8px; flex:0 0 auto; }
.fg-settings-label-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0; }
.fg-settings-label { color:var(--dsw-alias-label-primary); font-size:14px; font-weight:400; }
.fg-settings-hint { margin:0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; }
.fg-settings-error { margin:2px 0 0; color:var(--dsw-alias-state-error-primary); font-size:12px; line-height:18px; }
.fg-settings-badge { display:inline-flex; align-items:center; height:18px; padding:0 6px; border-radius:var(--dsw-radius-sm, 4px); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-state-warn-primary); font-size:11px; font-weight:400; line-height:18px; }
.fg-settings-link { padding:0; border:0; background:0 0; color:var(--dsw-alias-brand-primary); font:inherit; font-size:12px; cursor:pointer; }
.fg-settings-link:disabled { color:var(--dsw-alias-label-secondary); cursor:default; }
.fg-settings-field { display:flex; flex-direction:column; gap:4px; min-width:0; padding:12px 0; }
.fg-settings-field + .fg-settings-field { border-top:1px solid var(--dsw-alias-border-l2); }
.fg-settings-input { box-sizing:border-box; width:100%; height:32px; padding:0 10px; border:1px solid var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; }
.fg-settings-input:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.fg-settings-input:disabled { opacity:.6; cursor:not-allowed; }
.fg-settings-input-short { max-width:220px; }
.fg-settings-textarea { height:auto; min-height:96px; padding:8px 10px; resize:vertical; line-height:20px; }
.fg-settings-switch { display:inline-flex; align-items:center; gap:8px; padding:0; border:0; background:0 0; color:inherit; font:inherit; cursor:pointer; }
.fg-settings-switch:disabled { opacity:.6; cursor:not-allowed; }
.fg-settings-switch-track { position:relative; display:inline-block; width:34px; height:20px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-2); transition:background-color .15s ease, border-color .15s ease; }
.fg-settings-switch-thumb { position:absolute; top:2px; left:2px; width:14px; height:14px; border-radius:50%; background:var(--dsw-alias-label-secondary); transition:transform .15s ease, background-color .15s ease; }
.fg-settings-switch.is-on .fg-settings-switch-track { border-color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-brand-primary); }
.fg-settings-switch.is-on .fg-settings-switch-thumb { transform:translateX(14px); background:var(--dsw-alias-bg-base); }
.fg-settings-switch:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; border-radius:var(--dsw-radius-md, 8px); }
.fg-settings-switch-state { color:var(--dsw-alias-label-secondary); font-size:12px; }
.fg-settings-window { display:flex; flex-direction:column; gap:8px; padding:12px 0; }
.fg-settings-window + .fg-settings-window { border-top:1px solid var(--dsw-alias-border-l2); }
.fg-settings-window-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.fg-settings-weekdays { display:flex; gap:6px; flex-wrap:wrap; }
.fg-settings-weekday { position:relative; display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; border:1px solid var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-sm, 4px); color:var(--dsw-alias-label-secondary); font-size:12px; cursor:pointer; }
.fg-settings-weekday input { position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; cursor:inherit; }
.fg-settings-weekday.is-on { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.fg-settings-weekday:has(input:focus-visible) { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.fg-settings-time-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.fg-settings-time-input { width:88px; }
.fg-settings-sublabel { color:var(--dsw-alias-label-secondary); font-size:12px; }
.fg-settings-holiday { display:flex; align-items:center; gap:8px; padding:6px 0; }
.fg-settings-holiday + .fg-settings-holiday { border-top:1px solid var(--dsw-alias-border-l2); }
.fg-settings-holiday-input { flex:1 1 160px; min-width:0; }
.fg-settings-inline-actions { display:flex; gap:8px; flex-wrap:wrap; }
.fg-settings-empty { margin:0; padding:8px 0; color:var(--dsw-alias-label-secondary); font-size:12px; }
.fg-settings-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding-top:4px; }
.fg-settings-primary { height:32px; padding:0 14px; border:0; border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-brand-primary); color:var(--dsw-alias-bg-base); font:inherit; font-size:13px; cursor:pointer; }
.fg-settings-primary:disabled { opacity:.5; cursor:not-allowed; }
.fg-settings-primary:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
.fg-settings-button { height:32px; padding:0 14px; border:1px solid var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-md, 8px); background:0 0; color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; cursor:pointer; }
.fg-settings-button:disabled { opacity:.5; cursor:not-allowed; }
.fg-settings-button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
.fg-settings-button-sm { height:26px; padding:0 10px; font-size:12px; }
.fg-settings-dirty { color:var(--dsw-alias-state-warn-primary); font-size:12px; }
@media (max-width:560px) { .fg-settings-row { flex-direction:column; align-items:stretch; } }
@media (prefers-reduced-motion:reduce) { .fg-settings-switch-track, .fg-settings-switch-thumb { transition:none; } }
`

    /**
     * 渲染设置页。由 `settings.section` 槽位调用；每次渲染都从控制器快照取值。
     * @param {{close?: () => void, t?: (key: string) => string}} props - 槽位注入的 props。
     * @param {object} controller - `createSettingsController()` 的返回值。
     * @returns {object} React 元素。
     */
    function createSettingsPage(props, controller) {
      const tr = typeof props?.t === 'function' ? props.t : t
      const state = typeof React.useSyncExternalStore === 'function'
        ? React.useSyncExternalStore(controller.subscribe, controller.getSnapshot)
        : controller.getSnapshot()

      const formDisabled = !state.writable || state.saving || state.status !== 'ready'

      /**
       * 判断字段是否被用户覆盖（`user` 层里存在该键）。
       * @param {string} field - 字段名。
       * @returns {boolean} 是否已覆盖。
       */
      function isOverridden(field) {
        return state.user !== null && typeof state.user === 'object' && Object.prototype.hasOwnProperty.call(state.user, field)
      }

      /**
       * 字段的「已覆盖」徽标。
       * @param {string} field - 字段名。
       * @returns {object | null} React 元素。
       */
      function overriddenBadge(field) {
        if (!isOverridden(field)) return null
        return h('span', { className: 'fg-settings-badge' }, tr('settings.overridden'))
      }

      /**
       * 字段的「恢复默认」按钮。
       * @param {string} field - 字段名。
       * @returns {object | null} React 元素。
       */
      function resetButton(field) {
        if (!isOverridden(field)) return null
        return h('button', {
          type: 'button',
          className: 'fg-settings-link',
          'data-action': 'reset',
          'data-field': field,
          disabled: formDisabled,
          onClick: () => controller.resetField(field),
        }, tr('settings.resetField'))
      }

      /**
       * 字段标签行（标签 + 已覆盖徽标 + 恢复默认按钮）。
       * @param {string} field - 字段名。
       * @param {string} labelId - 标签元素 id。
       * @param {boolean} asLabel - 是否为 `<label>`（输入类字段）。
       * @returns {object} React 元素。
       */
      function labelRow(field, labelId, asLabel) {
        const text = tr(`settings.${field}`)
        const label = asLabel === true
          ? h('label', { id: labelId, htmlFor: `fg-settings-${field}`, className: 'fg-settings-label' }, text, overriddenBadge(field))
          : h('span', { id: labelId, className: 'fg-settings-label' }, text, overriddenBadge(field))
        return h('div', { className: 'fg-settings-label-row' }, label, resetButton(field))
      }

      /**
       * 字段错误（`role="alert"`，由控件的 `aria-describedby` 引用）。
       * @param {string} field - 字段名。
       * @returns {object | null} React 元素。
       */
      function errorBlock(field) {
        const key = state.errors?.[field]
        if (typeof key !== 'string') return null
        return h('p', {
          id: `fg-settings-${field}-error`,
          className: 'fg-settings-error',
          role: 'alert',
        }, tr(key))
      }

      /**
       * 控件应引用的说明 id 列表。
       * @param {string} field - 字段名。
       * @param {string} [hintId] - 该字段说明节点的 id；窗口 / 节假日组没有独立说明节点时省略。
       * @returns {string | undefined} 空格分隔的 id；没有任何可引用节点时返回 undefined（React 会省略该属性）。
       */
      function describedBy(field, hintId) {
        const ids = []
        if (typeof hintId === 'string' && hintId.length > 0) ids.push(hintId)
        if (typeof state.errors?.[field] === 'string') ids.push(`fg-settings-${field}-error`)
        return ids.length > 0 ? ids.join(' ') : undefined
      }

      /**
       * 布尔开关行。
       * @param {string} field - 布尔字段名。
       * @returns {object} React 元素。
       */
      function renderSwitch(field) {
        const checked = state.draft[field] === true
        const labelId = `fg-settings-${field}-label`
        return h('div', { className: 'fg-settings-row', key: field, 'data-field': field },
          h('div', { className: 'fg-settings-row-text' },
            labelRow(field, labelId, false),
            h('span', { id: `fg-settings-${field}-hint`, className: 'fg-settings-hint' }, tr(`settings.${field}Hint`)),
            errorBlock(field),
          ),
          h('div', { className: 'fg-settings-row-control' },
            h('button', {
              id: `fg-settings-${field}`,
              type: 'button',
              role: 'switch',
              'aria-checked': checked,
              'aria-labelledby': labelId,
              'aria-describedby': describedBy(field, `fg-settings-${field}-hint`),
              className: `fg-settings-switch${checked ? ' is-on' : ''}`,
              disabled: formDisabled,
              'data-field': field,
              onClick: () => controller.toggle(field),
            },
            h('span', { className: 'fg-settings-switch-track', 'aria-hidden': true },
              h('span', { className: 'fg-settings-switch-thumb' })),
            h('span', { className: 'fg-settings-switch-state', 'aria-hidden': true }, tr(checked ? 'settings.on' : 'settings.off')),
            ),
          ),
        )
      }

      /**
       * 文本 / 数字输入字段。
       * @param {string} field - 字段名。
       * @param {{numeric?: boolean, placeholder?: string, short?: boolean}} [options] - 输入选项。
       * @returns {object} React 元素。
       */
      function renderTextField(field, options) {
        const id = `fg-settings-${field}`
        return h('div', { className: 'fg-settings-field', key: field, 'data-field': field },
          labelRow(field, `${id}-label`, true),
          h('span', { id: `${id}-hint`, className: 'fg-settings-hint' }, tr(`settings.${field}Hint`)),
          h('input', {
            id,
            type: 'text',
            className: `fg-settings-input${options?.short === true ? ' fg-settings-input-short' : ''}`,
            value: state.draft[field],
            disabled: formDisabled,
            inputMode: options?.numeric === true ? 'numeric' : undefined,
            placeholder: options?.placeholder,
            'aria-describedby': describedBy(field, `${id}-hint`),
            onChange: (event) => controller.setField(field, event?.target?.value ?? ''),
          }),
          errorBlock(field),
        )
      }

      /**
       * 渲染峰时窗口组。
       * @returns {object} React 元素。
       */
      function renderWindows() {
        const windows = Array.isArray(state.draft.peakWindows) ? state.draft.peakWindows : []
        return h('section', { className: 'fg-settings-group', 'aria-labelledby': 'fg-settings-group-windows' },
          h('div', { className: 'fg-settings-group-head' },
            h('h3', { id: 'fg-settings-group-windows', className: 'fg-settings-group-title' }, tr('settings.groupWindows')),
            h('div', { className: 'fg-settings-group-tools' }, overriddenBadge('peakWindows'), resetButton('peakWindows')),
          ),
          h('p', { className: 'fg-settings-hint' }, tr('settings.peakWindowsHint')),
          h('div', { className: 'fg-settings-card' },
            windows.length === 0
              ? h('p', { className: 'fg-settings-empty' }, '—')
              : null,
            windows.map((win, index) => h('div', {
              className: 'fg-settings-window',
              key: `window-${index}`,
              'data-field': 'peakWindows',
              'data-index': index,
            },
            h('div', { className: 'fg-settings-window-head' },
              h('span', { className: 'fg-settings-label' }, `${tr('settings.peakWindows')} ${index + 1}`),
              h('button', {
                type: 'button',
                className: 'fg-settings-button fg-settings-button-sm',
                'data-action': 'remove-window',
                'data-index': index,
                disabled: formDisabled,
                onClick: () => controller.removeWindow(index),
              }, tr('settings.removeWindow')),
            ),
            h('div', { className: 'fg-settings-weekdays', role: 'group', 'aria-label': tr('settings.weekdays') },
              [1, 2, 3, 4, 5, 6, 7].map((day) => {
                const checked = Array.isArray(win.weekdays) && win.weekdays.includes(day)
                const id = `fg-settings-window-${index}-day-${day}`
                return h('label', { key: day, htmlFor: id, className: `fg-settings-weekday${checked ? ' is-on' : ''}` },
                  h('input', {
                    id,
                    type: 'checkbox',
                    checked,
                    disabled: formDisabled,
                    onChange: () => controller.toggleWeekday(index, day),
                  }),
                  h('span', { 'aria-hidden': true }, String(day)),
                )
              }),
            ),
            h('div', { className: 'fg-settings-time-row' },
              h('label', { className: 'fg-settings-sublabel', htmlFor: `fg-settings-window-${index}-start` }, tr('settings.start')),
              h('input', {
                id: `fg-settings-window-${index}-start`,
                type: 'text',
                className: 'fg-settings-input fg-settings-time-input',
                value: win.start,
                placeholder: 'HH:MM',
                disabled: formDisabled,
                'aria-describedby': describedBy('peakWindows'),
                onChange: (event) => controller.setWindow(index, { start: event?.target?.value ?? '' }),
              }),
              h('label', { className: 'fg-settings-sublabel', htmlFor: `fg-settings-window-${index}-end` }, tr('settings.end')),
              h('input', {
                id: `fg-settings-window-${index}-end`,
                type: 'text',
                className: 'fg-settings-input fg-settings-time-input',
                value: win.end,
                placeholder: 'HH:MM',
                disabled: formDisabled,
                'aria-describedby': describedBy('peakWindows'),
                onChange: (event) => controller.setWindow(index, { end: event?.target?.value ?? '' }),
              }),
            ),
            )),
          ),
          h('div', { className: 'fg-settings-inline-actions' },
            h('button', {
              type: 'button',
              className: 'fg-settings-button',
              'data-action': 'add-window',
              disabled: formDisabled,
              onClick: () => controller.addWindow(),
            }, tr('settings.addWindow')),
          ),
          h('p', { className: 'fg-settings-hint' }, tr('settings.crossMidnightHint')),
          errorBlock('peakWindows'),
        )
      }

      /**
       * 渲染节假日组。
       * @returns {object} React 元素。
       */
      function renderHolidays() {
        const holidays = Array.isArray(state.draft.holidays) ? state.draft.holidays : []
        return h('section', { className: 'fg-settings-group', 'aria-labelledby': 'fg-settings-group-holidays' },
          h('div', { className: 'fg-settings-group-head' },
            h('h3', { id: 'fg-settings-group-holidays', className: 'fg-settings-group-title' }, tr('settings.groupHolidays')),
            h('div', { className: 'fg-settings-group-tools' }, overriddenBadge('holidays'), resetButton('holidays')),
          ),
          h('span', { className: 'fg-settings-label' }, tr('settings.holidays')),
          h('p', { className: 'fg-settings-hint' }, tr('settings.holidaysHint')),
          h('div', { className: 'fg-settings-card' },
            holidays.length === 0
              ? h('p', { className: 'fg-settings-empty' }, '—')
              : null,
            holidays.map((item, index) => h('div', {
              className: 'fg-settings-holiday',
              key: `holiday-${index}`,
              'data-field': 'holidays',
              'data-index': index,
            },
            h('input', {
              id: `fg-settings-holiday-${index}`,
              type: 'text',
              className: 'fg-settings-input fg-settings-holiday-input',
              value: item,
              placeholder: 'YYYY-MM-DD',
              disabled: formDisabled,
              'aria-describedby': describedBy('holidays'),
              'aria-label': tr('settings.holidays'),
              onChange: (event) => controller.setHoliday(index, event?.target?.value ?? ''),
            }),
            h('button', {
              type: 'button',
              className: 'fg-settings-button fg-settings-button-sm',
              'data-action': 'remove-holiday',
              'data-index': index,
              disabled: formDisabled,
              onClick: () => controller.removeHoliday(index),
            }, tr('settings.removeHoliday')),
            )),
          ),
          h('div', { className: 'fg-settings-inline-actions' },
            h('button', {
              type: 'button',
              className: 'fg-settings-button',
              'data-action': 'add-holiday',
              disabled: formDisabled,
              onClick: () => controller.addHoliday(),
            }, tr('settings.addHoliday')),
          ),
          errorBlock('holidays'),
        )
      }

      /**
       * 渲染谷时恢复提示词组。
       * @returns {object} React 元素。
       */
      function renderResume() {
        return h('section', { className: 'fg-settings-group', 'aria-labelledby': 'fg-settings-group-resume' },
          h('h3', { id: 'fg-settings-group-resume', className: 'fg-settings-group-title' }, tr('settings.groupResume')),
          h('div', { className: 'fg-settings-card' },
            h('div', { className: 'fg-settings-field', 'data-field': 'resumePrompt' },
              labelRow('resumePrompt', 'fg-settings-resumePrompt-label', true),
              h('span', { id: 'fg-settings-resumePrompt-hint', className: 'fg-settings-hint' }, tr('settings.resumePromptHint')),
              h('textarea', {
                id: 'fg-settings-resumePrompt',
                className: 'fg-settings-input fg-settings-textarea',
                rows: 4,
                value: state.draft.resumePrompt,
                disabled: formDisabled,
                'aria-describedby': describedBy('resumePrompt', 'fg-settings-resumePrompt-hint'),
                onChange: (event) => controller.setField('resumePrompt', event?.target?.value ?? ''),
              }),
              errorBlock('resumePrompt'),
            ),
          ),
        )
      }

      /**
       * 渲染底部动作区。
       * @returns {object} React 元素。
       */
      function renderActions() {
        const hasErrors = Object.keys(state.errors ?? {}).length > 0
        return h('footer', { className: 'fg-settings-actions' },
          h('button', {
            type: 'button',
            className: 'fg-settings-primary',
            'data-action': 'save',
            disabled: !state.dirty || state.saving || !state.writable || hasErrors || state.status !== 'ready',
            onClick: () => controller.save(),
          }, state.saving ? tr('settings.saving') : tr('settings.save')),
          h('button', {
            type: 'button',
            className: 'fg-settings-button',
            'data-action': 'discard',
            disabled: !state.dirty || state.saving,
            onClick: () => controller.discard(),
          }, tr('settings.discard')),
          h('button', {
            type: 'button',
            className: 'fg-settings-button',
            'data-action': 'reset-all',
            disabled: !state.writable || state.saving || state.status !== 'ready',
            onClick: () => controller.resetAll(),
          }, tr('settings.resetAll')),
          state.dirty ? h('span', { className: 'fg-settings-dirty' }, tr('settings.dirtyHint')) : null,
        )
      }

      const statusText = state.status === 'loading'
        ? tr('settings.loading')
        : state.status === 'unavailable'
          ? tr('settings.unavailable')
          : typeof state.message?.text === 'string'
            ? state.message.text
            : state.saving
              ? tr('settings.saving')
              : !state.writable
                ? tr('settings.readOnly')
                : ''
      const statusClass = `fg-settings-status${state.message?.kind === 'error' ? ' is-error' : ''}${state.message?.kind === 'success' ? ' is-success' : ''}`

      return h('div', { className: 'fg-settings' },
        h('style', { key: 'fg-settings-style' }, SETTINGS_CSS),
        h('header', { className: 'fg-settings-header' },
          h('h2', { className: 'fg-settings-title' }, tr('settings.title')),
          h('p', { className: 'fg-settings-description' }, tr('settings.description')),
        ),
        h('div', { className: statusClass, role: 'status', 'aria-live': 'polite' }, statusText),
        h('section', { className: 'fg-settings-group', 'aria-labelledby': 'fg-settings-group-schedule' },
          h('h3', { id: 'fg-settings-group-schedule', className: 'fg-settings-group-title' }, tr('settings.groupSchedule')),
          h('div', { className: 'fg-settings-card' },
            renderSwitch('enabled'),
            renderSwitch('dryRun'),
            renderSwitch('pauseSubagents'),
            renderSwitch('pauseGoals'),
          ),
        ),
        h('section', { className: 'fg-settings-group', 'aria-labelledby': 'fg-settings-group-time' },
          h('h3', { id: 'fg-settings-group-time', className: 'fg-settings-group-title' }, tr('settings.groupTime')),
          h('div', { className: 'fg-settings-card' },
            renderTextField('timeZone', { placeholder: 'Asia/Shanghai' }),
            renderTextField('tickMs', { numeric: true, placeholder: '20000', short: true }),
          ),
        ),
        renderWindows(),
        renderHolidays(),
        renderResume(),
        renderActions(),
      )
    }

    return {
      inject: ['contextMenus', 'slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT))
        const t = ctx.locale.bind(NS)

        ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: ICON_KEY,
        }, MoonIcon)))

        ctx.effect(() => ctx.contextMenus.register({
          id: MENU_ID,
          target: 'session',
          order: MENU_ORDER,
          async resolve(target, signal) {
            const sessionId = typeof target?.sessionId === 'string' ? target.sessionId : ''
            if (sessionId.length === 0) return []
            // 没有进程内令牌（Desktop / 未注入 / 注入失败）时隐藏菜单项：
            // 显示一个注定 403 的项只会误导用户。
            const token = readToken()
            if (token === undefined) return []
            let data
            try {
              data = await fetchJson(
                `${STATE_PATH}?sessionId=${encodeURIComponent(sessionId)}`,
                {
                  method: 'GET',
                  headers: { [CLIENT_HEADER]: CLIENT_HEADER_VALUE, [TOKEN_HEADER]: token },
                },
                signal,
              )
            } catch {
              // 菜单打开期间被取消时也走这里：返回占位项，registry 会自行丢弃过期结果。
              return [unavailableAction(t)]
            }
            if (data.sessionId !== sessionId) return [unavailableAction(t)]
            const wasMarked = data.marked === true
            const label = wasMarked
              ? t('menu.remove') + (data.pauseMarked === true ? t('menu.pausedSuffix') : '')
              : t('menu.add')
            const run = async () => {
              const result = await fetchJson(MARK_PATH, {
                method: 'POST',
                headers: {
                  [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
                  [TOKEN_HEADER]: token,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ sessionId, marked: !wasMarked }),
              })
              if (result.marked !== !wasMarked) {
                throw new Error('fenggu: unexpected mark state in response')
              }
              ctx.contextMenus.notify(result.marked === true ? t('toast.added') : t('toast.removed'), true)
            }
            return [{
              id: wasMarked ? 'fenggu.unmark' : 'fenggu.mark',
              label,
              icon: { key: ICON_KEY },
              run,
              failureLabel: t('failure'),
            }]
          },
        }))

        // Settings 页：`configForms` 是可选依赖，绝不放进顶层 inject——
        // 否则裁剪掉 ui-settings 的部署会连会话菜单一起不激活。
        // `whileServed` 保证只有在 Host 真的提供 `fenggu` 配置命名空间时才注册页面；
        // 槽位注册必须包在 `slots.inject` 里（factory 声明 slots 之后再 register）。
        const registerSettingsPage = () => {
          if (typeof ctx.inject !== 'function') return
          try {
            ctx.inject(['configForms'], (child) => {
              child.effect(() => child.configForms.whileServed(['fenggu'], () => child.slots.inject('settings.section', () => {
                const controller = createSettingsController(child.configForms.get('fenggu'), t)
                const disposeSection = child.slots.register({
                  name: 'settings.section',
                  id: 'fenggu',
                  order: SETTINGS_ORDER,
                  label: () => t('settings.title'),
                  locale: NS,
                }, (props) => createSettingsPage(props, controller))
                let disposeIcon
                try {
                  disposeIcon = child.slots.inject('settings.section.icon', () => child.slots.register({
                    name: 'settings.section.icon',
                    id: 'fenggu',
                  }, (props) => h(MoonIcon, { size: props?.size ?? 16 })))
                } catch {
                  disposeIcon = undefined
                }
                return () => {
                  disposeIcon?.()
                  disposeSection()
                  controller.dispose()
                }
              })))
            })
          } catch {
            /* 老环境没有 ctx.inject：设置页不出现，会话菜单照旧。 */
          }
        }
        registerSettingsPage()
      },
    }
  },
})
