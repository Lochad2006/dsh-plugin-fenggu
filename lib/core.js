/**
 * 峰谷调度核心纯函数。
 *
 * 职责：本地时间字段换算、峰谷窗口解析与合并、峰谷判定、下一次阶段切换推算、
 * 时间与相对时长的格式化。本模块**零 DSH 依赖**、不读环境变量、不碰文件系统，
 * 所有输入（时钟、配置）都由调用方传入，因此可以脱离宿主直接用 `node --test` 验证。
 *
 * 时间语义（与 README 的「配置」一节一致）：
 * - 窗口 `[start, end)` 使用配置时区 `timeZone` 的当日本地时间；
 * - `end < start` 表示跨午夜，窗口归属**起始日**；
 * - 同一天内多个窗口重叠时合并，不重复计数；
 * - `weekdays` 用 ISO 编号：1 = 周一 … 7 = 周日；
 * - `holidays` 命中的本地日期（按起始日判断）整天没有峰时；
 * - 峰时判定与阶段切换推算全部通过 IANA 时区（`Intl.DateTimeFormat`）取本地字段，
 *   不使用固定 +8 偏移硬编码。
 */

/** 一天的毫秒数。 */
export const DAY_MS = 86_400_000

/** 一分钟的毫秒数。 */
export const MINUTE_MS = 60_000

/** 默认峰时窗口：与 DeepSeek 官方峰时（Asia/Shanghai 周一至周五 09:00–12:00、14:00–18:00）严格一致。 */
export const DEFAULT_PEAK_WINDOWS = [
  { weekdays: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' },
  { weekdays: [1, 2, 3, 4, 5], start: '14:00', end: '18:00' },
]

/**
 * 默认节假日：国务院办公厅 2026-11-05《关于2027年部分节假日安排的通知》
 * （国办发明电〔2026〕10号）逐日展开，共 29 天。
 *
 * 调休补班日（2027-01-31、2027-02-14、2027-05-08、2027-09-26、2027-10-09）本就落在
 * 周末，按官方「周一至周五」的字面规则仍算谷时，本插件**不额外实现补班逻辑**。
 */
export const DEFAULT_HOLIDAYS = [
  // 元旦：2027-01-01 至 2027-01-03
  '2027-01-01',
  '2027-01-02',
  '2027-01-03',
  // 春节：2027-02-05 至 2027-02-13
  '2027-02-05',
  '2027-02-06',
  '2027-02-07',
  '2027-02-08',
  '2027-02-09',
  '2027-02-10',
  '2027-02-11',
  '2027-02-12',
  '2027-02-13',
  // 清明：2027-04-03 至 2027-04-05
  '2027-04-03',
  '2027-04-04',
  '2027-04-05',
  // 劳动节：2027-05-01 至 2027-05-05
  '2027-05-01',
  '2027-05-02',
  '2027-05-03',
  '2027-05-04',
  '2027-05-05',
  // 端午：2027-06-09
  '2027-06-09',
  // 中秋：2027-09-15
  '2027-09-15',
  // 国庆：2027-10-01 至 2027-10-07
  '2027-10-01',
  '2027-10-02',
  '2027-10-03',
  '2027-10-04',
  '2027-10-05',
  '2027-10-06',
  '2027-10-07',
]

/** 默认谷时恢复提示词。 */
export const DEFAULT_RESUME_PROMPT = '（峰谷调度）谷时已开始，峰时暂停已解除。请从中断处继续完成原任务；已完成的步骤不要重做，任务已无必要时简要说明即可。'

/** 配置默认值（Config 的默认值与 normalizeConfig 的回退值共用这一份，避免两处漂移）。 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  dryRun: false,
  timeZone: 'Asia/Shanghai',
  peakWindows: DEFAULT_PEAK_WINDOWS,
  holidays: DEFAULT_HOLIDAYS,
  pauseSubagents: true,
  pauseGoals: true,
  resumePrompt: DEFAULT_RESUME_PROMPT,
  tickMs: 20_000,
})

/** 峰时。 */
export const PEAK = 'peak'

/** 谷时。 */
export const OFF = 'off'

/** en-US 短星期名 → ISO 星期编号。 */
const WEEKDAY_INDEX = Object.freeze({ Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })

/** `YYYY-MM-DD` 形状。 */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u

/** `H:MM` / `HH:MM` 形状（容忍首尾空白与一位小时）。 */
const CLOCK = /^(\d{1,2}):(\d{2})$/u

/** @type {Map<string, Intl.DateTimeFormat>} 时区 → 格式化器缓存。 */
const formatterCache = new Map()

/**
 * 取（并缓存）某时区的本地字段格式化器。
 * @param {string} timeZone - IANA 时区名。
 * @returns {Intl.DateTimeFormat} 格式化器。
 * @throws {RangeError} 当 `timeZone` 不是合法 IANA 时区时。
 */
function formatterFor(timeZone) {
  const cached = formatterCache.get(timeZone)
  if (cached !== undefined) return cached
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  formatterCache.set(timeZone, created)
  return created
}

/**
 * 判断是否为合法 IANA 时区。
 * @param {unknown} timeZone - 待检查的值。
 * @returns {boolean} 是否可用。
 */
export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length === 0) return false
  try {
    formatterFor(timeZone)
    return true
  } catch {
    return false
  }
}

/**
 * 由「日序号」还原 UTC 日历日期（日序号以 UTC 天数为准，与本地时区无关）。
 * @param {number} dayIndex - 1970-01-01 起的天数。
 * @returns {{year: number, month: number, day: number}} 日历日期。
 */
export function dateFromDayIndex(dayIndex) {
  const date = new Date(dayIndex * DAY_MS)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

/**
 * 由日历日期求日序号。
 * @param {number} year - 年。
 * @param {number} month - 月（1–12）。
 * @param {number} day - 日。
 * @returns {number} 1970-01-01 起的天数。
 */
export function dayIndexOf(year, month, day) {
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS)
}

/**
 * 日序号对应的 ISO 星期编号。
 * @param {number} dayIndex - 日序号。
 * @returns {number} 1 = 周一 … 7 = 周日。
 */
export function weekdayOfDayIndex(dayIndex) {
  // 1970-01-01 是周四（ISO 4）。
  return ((dayIndex + 3) % 7) + 1
}

/**
 * 日序号格式化为 `YYYY-MM-DD`。
 * @param {number} dayIndex - 日序号。
 * @returns {string} 日历日期。
 */
export function formatDayIndex(dayIndex) {
  const { year, month, day } = dateFromDayIndex(dayIndex)
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * 解析 `HH:MM` 为当日分钟数。
 * @param {unknown} text - 待解析文本。
 * @returns {number | null} 当日分钟数，非法时返回 `null`。
 */
export function parseClock(text) {
  if (typeof text !== 'string') return null
  const matched = CLOCK.exec(text.trim())
  if (matched === null) return null
  const hour = Number(matched[1])
  const minute = Number(matched[2])
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

/**
 * 取某一瞬间在目标时区的本地字段。
 * @param {number} ms - 毫秒时间戳。
 * @param {string} timeZone - IANA 时区名。
 * @returns {{
 *   year: number, month: number, day: number, hour: number, minute: number, second: number,
 *   weekday: number, dayIndex: number, minuteOfDay: number, secondOfDay: number,
 * }} 本地字段；`dayIndex` 是本地日历日的序号。
 */
export function localFields(ms, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms))
  /** @type {Record<string, string>} */
  const raw = {}
  for (const part of parts) {
    if (part.type !== 'literal') raw[part.type] = part.value
  }
  const year = Number(raw.year)
  const month = Number(raw.month)
  const day = Number(raw.day)
  const hour = Number(raw.hour) % 24
  const minute = Number(raw.minute)
  const second = Number(raw.second)
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday: WEEKDAY_INDEX[raw.weekday] ?? 0,
    dayIndex: dayIndexOf(year, month, day),
    minuteOfDay: hour * 60 + minute,
    secondOfDay: hour * 3600 + minute * 60 + second,
  }
}

/**
 * 取某一瞬间在目标时区的 UTC 偏移（毫秒，东区为正）。
 * @param {number} ms - 毫秒时间戳。
 * @param {string} timeZone - IANA 时区名。
 * @returns {number} 偏移毫秒数。
 */
export function offsetAt(ms, timeZone) {
  const fields = localFields(ms, timeZone)
  const asUtc = Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second)
  const floored = Math.floor(ms / 1000) * 1000
  return asUtc - floored
}

/**
 * 把「目标时区的本地日历时间」换算为 UTC 毫秒时间戳。
 *
 * 采用「先按 UTC 猜一次、再用真实偏移纠正」的两步法；对夏令时缺口里不存在的
 * 本地时间返回 `null`（调用方跳过该候选边界），对重复出现的本地时间取较早的一次。
 * @param {number} year - 年。
 * @param {number} month - 月（1–12）。
 * @param {number} day - 日。
 * @param {number} hour - 时。
 * @param {number} minute - 分。
 * @param {string} timeZone - IANA 时区名。
 * @returns {number | null} 毫秒时间戳，或该本地时间不存在时的 `null`。
 */
export function utcFromLocal(year, month, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0)
  let candidate = guess - offsetAt(guess, timeZone)
  const corrected = guess - offsetAt(candidate, timeZone)
  if (corrected !== candidate) candidate = corrected
  const back = localFields(candidate, timeZone)
  if (back.year !== year || back.month !== month || back.day !== day
    || back.hour !== hour || back.minute !== minute) {
    // 夏令时缺口：该本地时间不存在。
    return null
  }
  return candidate
}

/**
 * 归一化峰时窗口列表：丢弃非法项并返回告警文案。
 * @param {unknown} input - 原始 `peakWindows`。
 * @returns {{windows: Array<{start: number, end: number, crossDay: boolean, weekdays: Set<number>}>, warnings: string[]}} 归一化结果。
 */
export function normalizeWindows(input) {
  const warnings = []
  /** @type {Array<{start: number, end: number, crossDay: boolean, weekdays: Set<number>}>} */
  const windows = []
  if (!Array.isArray(input)) {
    warnings.push('peakWindows 不是数组，已回退为默认窗口')
    return { windows: normalizeWindows(DEFAULT_PEAK_WINDOWS).windows, warnings }
  }
  for (const [index, raw] of input.entries()) {
    const label = `peakWindows[${index}]`
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      warnings.push(`${label} 不是对象，已忽略`)
      continue
    }
    const start = parseClock(raw.start)
    const end = parseClock(raw.end)
    if (start === null || end === null) {
      warnings.push(`${label} 的 start/end 必须是 HH:MM，已忽略`)
      continue
    }
    if (start === end) {
      warnings.push(`${label} 的 start 与 end 相同（零长度窗口），已忽略`)
      continue
    }
    const rawWeekdays = Array.isArray(raw.weekdays) ? raw.weekdays : []
    const weekdays = new Set()
    for (const value of rawWeekdays) {
      const numeric = Number(value)
      if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 7) weekdays.add(numeric)
      else warnings.push(`${label} 的 weekday ${JSON.stringify(value)} 不在 1–7，已忽略该项`)
    }
    if (weekdays.size === 0) {
      warnings.push(`${label} 没有合法 weekdays，已忽略`)
      continue
    }
    windows.push({ start, end, crossDay: end < start, weekdays })
  }
  return { windows, warnings }
}

/**
 * 归一化节假日列表：只保留合法的 `YYYY-MM-DD`。
 * @param {unknown} input - 原始 `holidays`。
 * @returns {{days: Set<string>, holidays: string[], warnings: string[]}} 归一化结果。
 */
export function normalizeHolidays(input) {
  const warnings = []
  const days = new Set()
  const holidays = []
  if (!Array.isArray(input)) {
    warnings.push('holidays 不是数组，按无节假日处理')
    return { days, holidays, warnings }
  }
  for (const value of input) {
    if (typeof value !== 'string') {
      warnings.push(`holidays 项 ${JSON.stringify(value)} 不是字符串，已忽略`)
      continue
    }
    const text = value.trim()
    const matched = ISO_DATE.exec(text)
    if (matched === null) {
      warnings.push(`holidays 项 ${JSON.stringify(value)} 不是 YYYY-MM-DD，已忽略`)
      continue
    }
    const year = Number(matched[1])
    const month = Number(matched[2])
    const day = Number(matched[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      warnings.push(`holidays 项 ${JSON.stringify(value)} 不是合法日期，已忽略`)
      continue
    }
    const index = dayIndexOf(year, month, day)
    if (formatDayIndex(index) !== text) {
      warnings.push(`holidays 项 ${JSON.stringify(value)} 不是合法日期，已忽略`)
      continue
    }
    if (days.has(text)) continue
    days.add(text)
    holidays.push(text)
  }
  holidays.sort()
  return { days, holidays, warnings }
}

/**
 * 归一化完整配置：填默认值、校验时区、解析窗口与节假日。
 *
 * 该函数永不抛错：非法项被丢弃并记录到 `warnings`，非法的 `timeZone` 回退到
 * `Asia/Shanghai`，因此宿主传什么都不会让插件崩掉。
 * @param {Record<string, unknown>} [raw] - 宿主给的原始配置。
 * @returns {{
 *   enabled: boolean, dryRun: boolean, timeZone: string,
 *   windows: Array<{start: number, end: number, crossDay: boolean, weekdays: Set<number>}>,
 *   holidays: string[], holidayDays: Set<string>,
 *   pauseSubagents: boolean, pauseGoals: boolean, resumePrompt: string, tickMs: number,
 *   warnings: string[],
 * }} 归一化配置。
 */
export function normalizeConfig(raw = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const warnings = []
  let timeZone = source.timeZone
  if (!isValidTimeZone(timeZone)) {
    if (timeZone !== undefined) warnings.push(`timeZone ${JSON.stringify(timeZone)} 不是合法 IANA 时区，已回退 Asia/Shanghai`)
    timeZone = 'Asia/Shanghai'
  }
  const windowResult = normalizeWindows(source.peakWindows ?? DEFAULT_PEAK_WINDOWS)
  warnings.push(...windowResult.warnings)
  const holidayResult = normalizeHolidays(source.holidays ?? DEFAULT_HOLIDAYS)
  warnings.push(...holidayResult.warnings)
  let tickMs = Number(source.tickMs ?? DEFAULT_CONFIG.tickMs)
  if (!Number.isFinite(tickMs)) {
    warnings.push(`tickMs ${JSON.stringify(source.tickMs)} 不是数字，已回退 ${DEFAULT_CONFIG.tickMs}`)
    tickMs = DEFAULT_CONFIG.tickMs
  }
  tickMs = Math.min(3_600_000, Math.max(1_000, Math.round(tickMs)))
  const resumePrompt = typeof source.resumePrompt === 'string' && source.resumePrompt.trim().length > 0
    ? source.resumePrompt
    : DEFAULT_CONFIG.resumePrompt
  return {
    enabled: source.enabled !== false,
    dryRun: source.dryRun === true,
    timeZone,
    windows: windowResult.windows,
    holidays: holidayResult.holidays,
    holidayDays: holidayResult.days,
    pauseSubagents: source.pauseSubagents !== false,
    pauseGoals: source.pauseGoals !== false,
    resumePrompt,
    tickMs,
    warnings,
  }
}

/**
 * 某本地日历日是否被窗口覆盖（按星期与节假日，节假日按**起始日**判断）。
 * @param {number} dayIndex - 本地日序号。
 * @param {{weekdays: Set<number>}} window - 归一化窗口。
 * @param {Set<string>} holidayDays - 节假日集合。
 * @returns {boolean} 是否覆盖。
 */
function dayMatchesWindow(dayIndex, window, holidayDays) {
  if (!window.weekdays.has(weekdayOfDayIndex(dayIndex))) return false
  if (holidayDays.has(formatDayIndex(dayIndex))) return false
  return true
}

/**
 * 判定某一瞬间是峰时还是谷时。
 * @param {number} ms - 毫秒时间戳。
 * @param {ReturnType<typeof normalizeConfig>} config - 归一化配置。
 * @returns {'peak' | 'off'} 峰时或谷时。
 */
export function phaseAt(ms, config) {
  const fields = localFields(ms, config.timeZone)
  for (const window of config.windows) {
    if (window.crossDay) {
      // 跨午夜：起始日昨天命中且当前分钟 < end，或起始日今天命中且当前分钟 >= start。
      if (fields.minuteOfDay < window.end && dayMatchesWindow(fields.dayIndex - 1, window, config.holidayDays)) return PEAK
      if (fields.minuteOfDay >= window.start && dayMatchesWindow(fields.dayIndex, window, config.holidayDays)) return PEAK
    } else if (fields.minuteOfDay >= window.start && fields.minuteOfDay < window.end
      && dayMatchesWindow(fields.dayIndex, window, config.holidayDays)) {
      return PEAK
    }
  }
  return OFF
}

/**
 * 某一本地日的峰时区间（分钟，已合并重叠），用于状态展示与验证合并语义。
 * @param {number} dayIndex - 本地日序号。
 * @param {ReturnType<typeof normalizeConfig>} config - 归一化配置。
 * @returns {Array<{start: number, end: number}>} 合并后的区间，`end` 可大于 1440 表示跨午夜。
 */
export function mergedDayWindows(dayIndex, config) {
  /** @type {Array<{start: number, end: number}>} */
  const intervals = []
  for (const window of config.windows) {
    if (!dayMatchesWindow(dayIndex, window, config.holidayDays)) continue
    intervals.push({ start: window.start, end: window.crossDay ? window.end + 1440 : window.end })
  }
  intervals.sort((left, right) => left.start - right.start || left.end - right.end)
  /** @type {Array<{start: number, end: number}>} */
  const merged = []
  for (const interval of intervals) {
    const last = merged[merged.length - 1]
    if (last !== undefined && interval.start <= last.end) {
      if (interval.end > last.end) last.end = interval.end
      continue
    }
    merged.push({ ...interval })
  }
  return merged
}

/**
 * 推算严格大于给定瞬间的**下一次阶段切换**（精确到秒）。
 *
 * 阶段切换只可能出现在某个窗口的起点或终点，因此逐日枚举候选边界；
 * 但重叠/相邻窗口的接缝处（例如 22:00–02:00 与 00:30–05:00 的 00:30、02:00）
 * 阶段并没有变化，**不是**切换点。因此只接受满足
 * `phaseAt(candidate) !== phaseAt(candidate - 1000)` 的最早候选，
 * 其余候选继续向后找。节假日整天不产生峰时，所以也不产生该日窗口的切换点。
 * @param {number} ms - 毫秒时间戳。
 * @param {ReturnType<typeof normalizeConfig>} config - 归一化配置。
 * @param {number} [horizonDays] - 最多向后搜索的天数（默认 400，远大于 60）。
 * @returns {number | null} 下一次阶段切换的毫秒时间戳；配置里没有任何窗口时返回 `null`。
 */
export function nextBoundary(ms, config, horizonDays = 400) {
  if (config.windows.length === 0) return null
  const fields = localFields(ms, config.timeZone)
  let best = null
  for (let offset = -1; offset <= horizonDays; offset += 1) {
    const dayIndex = fields.dayIndex + offset
    const dayMatches = config.windows.some((window) => dayMatchesWindow(dayIndex, window, config.holidayDays))
    if (!dayMatches) continue
    const date = dateFromDayIndex(dayIndex)
    for (const window of config.windows) {
      if (!dayMatchesWindow(dayIndex, window, config.holidayDays)) continue
      const startTs = utcFromLocal(date.year, date.month, date.day,
        Math.floor(window.start / 60), window.start % 60, config.timeZone)
      const endDay = window.crossDay ? dateFromDayIndex(dayIndex + 1) : date
      const endTs = utcFromLocal(endDay.year, endDay.month, endDay.day,
        Math.floor(window.end / 60), window.end % 60, config.timeZone)
      for (const candidate of [startTs, endTs]) {
        if (candidate === null || candidate <= ms) continue
        if (best !== null && candidate >= best) continue
        // 只有真正改变阶段的瞬间才算边界：重叠/相邻窗口的接缝不改变阶段。
        if (phaseAt(candidate, config) === phaseAt(candidate - 1000, config)) continue
        best = candidate
      }
    }
    // 已经找到不晚于该日结束的切换点时，再往后只可能更晚，可提前收束。
    if (best !== null) {
      const dayEnd = (dayIndex + 2) * DAY_MS
      if (best < dayEnd) break
    }
  }
  return best
}

/**
 * 把某一瞬间格式化为目标时区的 `YYYY-MM-DD HH:MM`。
 * @param {number} ms - 毫秒时间戳。
 * @param {string} timeZone - IANA 时区名。
 * @returns {string} 本地时间文本。
 */
export function formatLocal(ms, timeZone) {
  const fields = localFields(ms, timeZone)
  return `${formatDayIndex(fields.dayIndex)} ${String(fields.hour).padStart(2, '0')}:${String(fields.minute).padStart(2, '0')}`
}

/**
 * 把毫秒差格式化为「约 N 小时 M 分钟后」这类中文相对时间。
 * @param {number} ms - 距目标的毫秒数（正数表示未来）。
 * @returns {string} 相对时间文本。
 */
export function formatRelative(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '现在'
  const minutes = Math.max(1, Math.round(ms / MINUTE_MS))
  if (minutes < 60) return `约 ${minutes} 分钟后`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `约 ${hours} 小时后` : `约 ${hours} 小时 ${rest} 分钟后`
}

/**
 * 峰谷阶段的中文标签。
 * @param {'peak' | 'off'} phase - 阶段。
 * @returns {string} 中文标签。
 */
export function phaseLabel(phase) {
  return phase === PEAK ? '峰时' : '谷时'
}

/**
 * 生成「下一次切换」的完整描述。
 * @param {number} now - 当前毫秒时间戳。
 * @param {ReturnType<typeof normalizeConfig>} config - 归一化配置。
 * @returns {{at: number | null, local: string | null, nextPhase: 'peak' | 'off' | null, relative: string | null, text: string}} 描述。
 */
export function describeNextBoundary(now, config) {
  const at = nextBoundary(now, config)
  if (at === null) {
    return { at: null, local: null, nextPhase: null, relative: null, text: '无后续阶段切换（未配置窗口）' }
  }
  const local = formatLocal(at, config.timeZone)
  const nextPhase = phaseAt(at, config)
  const relative = formatRelative(at - now)
  return { at, local, nextPhase, relative, text: `${local}（${phaseLabel(nextPhase)}，${relative}）` }
}
