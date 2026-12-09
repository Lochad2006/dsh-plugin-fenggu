/**
 * `lib/core.js` 的单元测试：时区换算、窗口解析与合并、峰谷判定、边界推算、格式化。
 *
 * 所有断言都基于固定时间戳，不依赖真实时钟。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_CONFIG,
  OFF,
  PEAK,
  dayIndexOf,
  describeNextBoundary,
  formatLocal,
  formatRelative,
  isValidTimeZone,
  localFields,
  mergedDayWindows,
  nextBoundary,
  normalizeConfig,
  normalizeHolidays,
  normalizeWindows,
  parseClock,
  phaseAt,
  phaseLabel,
  utcFromLocal,
  weekdayOfDayIndex,
} from '../lib/core.js'

/** 默认配置（Asia/Shanghai + 2027 官方节假日）。 */
const config = normalizeConfig()

/**
 * 断言某一 ISO 时间戳的峰谷判定。
 * @param {string} iso - ISO 时间戳。
 * @param {'peak' | 'off'} expected - 期望阶段。
 * @param {string} [label] - 断言说明。
 */
function assertPhase(iso, expected, label = '') {
  assert.equal(phaseAt(Date.parse(iso), config), expected, `${iso} ${label}`)
}

test('官方峰时窗口：Asia/Shanghai 周一至周五 09:00–12:00、14:00–18:00', () => {
  // 1) 2026-12-10T01:30:00Z = 周四 09:30 CST → 峰时
  assertPhase('2026-12-10T01:30:00Z', PEAK, '周四 09:30 应为峰时')
  // 2) 12:00 谷时、13:59 谷时、14:00 峰时、18:00 谷时
  assertPhase('2026-12-10T04:00:00Z', OFF, '周四 12:00 应为谷时')
  assertPhase('2026-12-10T05:59:00Z', OFF, '周四 13:59 应为谷时')
  assertPhase('2026-12-10T06:00:00Z', PEAK, '周四 14:00 应为峰时')
  assertPhase('2026-12-10T10:00:00Z', OFF, '周四 18:00 应为谷时')
  // 3) 周六 10:00 谷时
  assertPhase('2026-12-12T02:00:00Z', OFF, '周六 10:00 应为谷时')
  // 首尾边界：09:00 含、11:59 含、08:59 不含
  assertPhase('2026-12-10T01:00:00Z', PEAK, '周四 09:00 应为峰时（左闭）')
  assertPhase('2026-12-10T03:59:00Z', PEAK, '周四 11:59 应为峰时')
  assertPhase('2026-12-10T00:59:00Z', OFF, '周四 08:59 应为谷时')
})

test('2027 官方节假日：元旦与春节整天无峰时，且下一次阶段切换正确', () => {
  // 4) 2027-01-01（周五）10:00 CST 是元旦假期 → 谷时
  const newYear = Date.parse('2027-01-01T02:00:00Z')
  assert.equal(phaseAt(newYear, config), OFF, '元旦 10:00 应为谷时')
  assert.equal(nextBoundary(newYear, config), Date.parse('2027-01-04T01:00:00Z'), '元旦后首个边界应为 2027-01-04 09:00 CST')
  // 5) 2027-02-05（周五）10:00 CST 是春节假期 → 谷时
  const spring = Date.parse('2027-02-05T02:00:00Z')
  assert.equal(phaseAt(spring, config), OFF, '春节 10:00 应为谷时')
  assert.equal(nextBoundary(spring, config), Date.parse('2027-02-15T01:00:00Z'), '春节后首个边界应为 2027-02-15 09:00 CST')
  // 春节假期中段的周日 2027-02-07、调休上班日 2027-02-14 都是谷时（按官方「周一至周五」字面规则）
  assert.equal(phaseAt(Date.parse('2027-02-07T02:00:00Z'), config), OFF, '春节周日应为谷时')
  assert.equal(phaseAt(Date.parse('2027-02-14T02:00:00Z'), config), OFF, '调休上班日 2027-02-14（周日）按字面规则仍是谷时')
  // 其余调休上班日同样落在周末，按字面规则为谷时
  for (const iso of ['2027-01-31T02:00:00Z', '2027-05-08T02:00:00Z', '2027-09-26T02:00:00Z', '2027-10-09T02:00:00Z']) {
    assert.equal(phaseAt(Date.parse(iso), config), OFF, `${iso} 调休上班日（周末）应为谷时`)
  }
  // 节假日表共 29 天
  assert.equal(config.holidays.length, 29, '默认节假日应为 29 天')
})

test('下一次阶段切换精确到秒', () => {
  // 6) 2026-12-09T10:11:00Z = 周三 18:11 → 次日 09:00 CST
  assert.equal(nextBoundary(Date.parse('2026-12-09T10:11:00Z'), config), Date.parse('2026-12-10T01:00:00Z'))
  // 午休期间：12:00 → 14:00 同一天
  assert.equal(nextBoundary(Date.parse('2026-12-10T04:00:00Z'), config), Date.parse('2026-12-10T06:00:00Z'))
  // 峰时之中：18:11 之前应从 14:00 峰时得到 18:00 谷时
  assert.equal(nextBoundary(Date.parse('2026-12-10T07:30:00Z'), config), Date.parse('2026-12-10T10:00:00Z'))
  // 谷时之中：09:30 峰时应给出 12:00
  assert.equal(nextBoundary(Date.parse('2026-12-10T01:30:00Z'), config), Date.parse('2026-12-10T04:00:00Z'))
  // 周五 18:00 之后直接跳到周一 09:00
  assert.equal(nextBoundary(Date.parse('2026-12-11T10:00:00Z'), config), Date.parse('2026-12-14T01:00:00Z'))
  // 边界之后的一毫秒仍应落在新阶段
  assert.equal(phaseAt(Date.parse('2026-12-10T01:00:00Z'), config), PEAK)
  assert.equal(phaseAt(Date.parse('2026-12-10T04:00:00Z'), config), OFF)
})

test('下一次阶段切换：重叠窗口的接缝不是切换点（22:00–02:00 + 00:30–05:00）', () => {
  const overlapping = normalizeConfig({
    peakWindows: [
      { weekdays: [1], start: '22:00', end: '02:00' },
      { weekdays: [2], start: '00:30', end: '05:00' },
    ],
    holidays: [],
  })
  // 2026-12-14 周一 23:00 CST = 2026-12-14T15:00:00Z
  const monday2300 = Date.parse('2026-12-14T15:00:00Z')
  assert.equal(localFields(monday2300, 'Asia/Shanghai').hour, 23)
  assert.equal(phaseAt(monday2300, overlapping), PEAK)
  // 周二 00:30 与 02:00 都是重叠窗口的接缝：阶段没有改变，不是切换点。
  assert.equal(phaseAt(Date.parse('2026-12-14T16:30:00Z'), overlapping), PEAK, '周二 00:30 应仍是峰时')
  assert.equal(phaseAt(Date.parse('2026-12-14T17:59:00Z'), overlapping), PEAK, '周二 01:59 应仍是峰时')
  assert.equal(phaseAt(Date.parse('2026-12-14T18:00:00Z'), overlapping), PEAK, '周二 02:00 应仍是峰时（第二个窗口接上）')

  const boundary = nextBoundary(monday2300, overlapping)
  assert.equal(boundary, Date.parse('2026-12-14T21:00:00Z'), '下一次阶段切换应为周二 05:00 CST，而不是 00:30 或 02:00')
  assert.equal(phaseAt(boundary, overlapping), OFF, '周二 05:00 应转为谷时')
})

test('下一次阶段切换：相邻窗口的接缝不是切换点（09:00–12:00 + 12:00–14:00）', () => {
  const adjacent = normalizeConfig({
    peakWindows: [
      { weekdays: [1], start: '09:00', end: '12:00' },
      { weekdays: [1], start: '12:00', end: '14:00' },
    ],
    holidays: [],
  })
  // 2026-12-14 周一 10:00 CST = 2026-12-14T02:00:00Z
  const monday1000 = Date.parse('2026-12-14T02:00:00Z')
  assert.equal(phaseAt(monday1000, adjacent), PEAK)
  assert.equal(phaseAt(Date.parse('2026-12-14T04:00:00Z'), adjacent), PEAK, '周一 12:00 应仍是峰时（第二个窗口接上）')
  assert.equal(phaseAt(Date.parse('2026-12-14T05:59:00Z'), adjacent), PEAK, '周一 13:59 应仍是峰时')

  const boundary = nextBoundary(monday1000, adjacent)
  assert.equal(boundary, Date.parse('2026-12-14T06:00:00Z'), '下一次阶段切换应为周一 14:00 CST，而不是 12:00')
  assert.equal(phaseAt(boundary, adjacent), OFF, '周一 14:00 应转为谷时')
})

test('自定义时区（America/New_York）与跨午夜窗口 22:00–02:00', () => {
  const newYork = normalizeConfig({
    timeZone: 'America/New_York',
    peakWindows: [
      { weekdays: [1, 2, 3, 4, 5], start: '22:00', end: '02:00' },
      { weekdays: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' },
    ],
    holidays: [],
  })
  // 2026-06-09 是周二、2026-06-10 是周三；EDT = UTC-4
  // 周二 22:00 进入跨午夜窗口
  assert.equal(phaseAt(Date.parse('2026-06-10T01:59:00Z'), newYork), OFF, '周二 21:59 EDT 应为谷时')
  assert.equal(phaseAt(Date.parse('2026-06-10T02:00:00Z'), newYork), PEAK, '周二 22:00 EDT 应为峰时')
  assert.equal(phaseAt(Date.parse('2026-06-10T03:00:00Z'), newYork), PEAK, '周二 23:00 EDT 应为峰时')
  assert.equal(phaseAt(Date.parse('2026-06-10T05:30:00Z'), newYork), PEAK, '周三 01:30 EDT 应仍在跨午夜峰时内')
  assert.equal(phaseAt(Date.parse('2026-06-10T06:00:00Z'), newYork), OFF, '周三 02:00 EDT 应为谷时')
  // 同一天的非跨午夜窗口
  assert.equal(phaseAt(Date.parse('2026-06-10T13:30:00Z'), newYork), PEAK, '周三 09:30 EDT 应为峰时')
  assert.equal(phaseAt(Date.parse('2026-06-10T16:00:00Z'), newYork), OFF, '周三 12:00 EDT 应为谷时')
  // 跨午夜窗口的边界：谷时里从 12:00 之后到 22:00
  assert.equal(nextBoundary(Date.parse('2026-06-10T16:00:00Z'), newYork), Date.parse('2026-06-11T02:00:00Z'), '下一次阶段切换应为当日 22:00 EDT')
  // 跨午夜窗口的终点边界：周三 01:30 → 02:00
  assert.equal(nextBoundary(Date.parse('2026-06-10T05:30:00Z'), newYork), Date.parse('2026-06-10T06:00:00Z'), '跨午夜窗口应在 02:00 结束')
  // 节假日按起始日判断：把 2026-06-09 设为节假日，跨到 06-10 01:30 的部分也应消失
  const holidayNewYork = normalizeConfig({
    timeZone: 'America/New_York',
    peakWindows: [{ weekdays: [2], start: '22:00', end: '02:00' }],
    holidays: ['2026-06-09'],
  })
  assert.equal(phaseAt(Date.parse('2026-06-10T05:30:00Z'), holidayNewYork), OFF, '起始日为节假日时跨午夜窗口整天消失')
  // 夏令时（EDT/EST）下本地字段与偏移换算正确
  assert.equal(localFields(Date.parse('2026-06-10T13:30:00Z'), 'America/New_York').hour, 9)
  assert.equal(localFields(Date.parse('2026-12-10T13:30:00Z'), 'America/New_York').hour, 8)
  assert.equal(utcFromLocal(2026, 6, 10, 9, 30, 'America/New_York'), Date.parse('2026-06-10T13:30:00Z'))
  // 夏令时缺口（2026-03-08 02:30 EDT 不存在）返回 null
  assert.equal(utcFromLocal(2026, 3, 8, 2, 30, 'America/New_York'), null)
})

test('节假日非法项被忽略、时区非法项回退、非工作日窗口不产生峰时', () => {
  const holidayResult = normalizeHolidays(['2027-01-01', '2027-13-01', '2027-02-30', 'foo', '', 42, null, '2027-01-01'])
  assert.deepEqual(holidayResult.holidays, ['2027-01-01'], '只保留合法且去重后的日期')
  assert.ok(holidayResult.warnings.length >= 4, '非法项应逐条给出告警')
  // 非法时区回退到 Asia/Shanghai，且不抛错
  const fallback = normalizeConfig({ timeZone: 'Mars/Olympus' })
  assert.equal(fallback.timeZone, 'Asia/Shanghai')
  assert.ok(fallback.warnings.some((line) => line.includes('timeZone')))
  assert.equal(isValidTimeZone('Mars/Olympus'), false)
  assert.equal(isValidTimeZone('UTC'), true)
  // 只在周末生效的窗口：工作日不产生峰时
  const weekendOnly = normalizeConfig({
    peakWindows: [{ weekdays: [6, 7], start: '00:00', end: '23:59' }],
    holidays: [],
  })
  assert.equal(phaseAt(Date.parse('2026-12-10T02:00:00Z'), weekendOnly), OFF, '周四不应命中周末窗口')
  assert.equal(phaseAt(Date.parse('2026-12-12T02:00:00Z'), weekendOnly), PEAK, '周六应命中周末窗口')
  // 完全空窗口：永远谷时，nextBoundary 为 null
  const empty = normalizeConfig({ peakWindows: [], holidays: [] })
  assert.equal(phaseAt(Date.parse('2026-12-10T02:00:00Z'), empty), OFF)
  assert.equal(nextBoundary(Date.parse('2026-12-10T02:00:00Z'), empty), null)
  // 归一化后的默认配置不应带告警
  assert.deepEqual(config.warnings, [])
})

test('窗口重叠合并且不重复计数，零长度窗口被丢弃', () => {
  const overlapping = normalizeConfig({
    peakWindows: [
      { weekdays: [1], start: '09:00', end: '11:00' },
      { weekdays: [1], start: '10:00', end: '12:00' },
      { weekdays: [1], start: '11:30', end: '11:30' },
    ],
    holidays: [],
  })
  const monday = dayIndexOf(2026, 12, 14)
  assert.equal(weekdayOfDayIndex(monday), 1, '2026-12-14 应为周一')
  assert.deepEqual(mergedDayWindows(monday, overlapping), [{ start: 540, end: 720 }], '重叠窗口应合并为一个区间')
  assert.ok(overlapping.warnings.some((line) => line.includes('零长度')), '零长度窗口应给出告警')
  assert.equal(overlapping.windows.length, 2, '零长度窗口应被丢弃')
  // 合并后仍然只算一个峰时区段
  assert.equal(phaseAt(Date.parse('2026-12-14T02:00:00Z'), overlapping), PEAK, '周一 10:00 CST 应命中合并后的峰时')
  assert.equal(phaseAt(Date.parse('2026-12-14T04:00:00Z'), overlapping), OFF, '周一 12:00 CST 应已退出峰时')
  // 跨午夜窗口在合并时展开到 1440 之后
  const crossing = normalizeConfig({
    peakWindows: [
      { weekdays: [1], start: '22:00', end: '02:00' },
      { weekdays: [1], start: '23:00', end: '23:30' },
    ],
    holidays: [],
  })
  assert.deepEqual(mergedDayWindows(monday, crossing), [{ start: 1320, end: 1560 }], '跨午夜窗口应与同日窗口合并为 1320–1560')
  // 跨午夜峰时归属起始日：2026-12-14T16:30:00Z = 周二 00:30 CST，归属周一 22:00 起始的窗口 → 峰时
  assert.equal(phaseAt(Date.parse('2026-12-14T16:30:00Z'), crossing), PEAK, '跨午夜段应归属起始日（周一）')
  // 2026-12-15T18:30:00Z = 周三 02:30 CST，周二没有窗口 → 谷时
  assert.equal(phaseAt(Date.parse('2026-12-15T18:30:00Z'), crossing), OFF, '无窗口的起始日不产生跨午夜峰时')
})

test('窗口解析拒绝非法输入', () => {
  assert.equal(parseClock('09:00'), 540)
  assert.equal(parseClock('9:05'), 545)
  assert.equal(parseClock('24:00'), null)
  assert.equal(parseClock('09:60'), null)
  assert.equal(parseClock('0900'), null)
  const bad = normalizeWindows([null, 'x', { start: '09:00' }, { weekdays: [1], start: '09:00', end: '09:00' }])
  assert.equal(bad.windows.length, 0, '非法窗口应全部被丢弃')
  assert.ok(bad.warnings.length >= 4, '每个非法窗口都应有告警')
  const nonArray = normalizeWindows('nope')
  assert.equal(nonArray.windows.length, DEFAULT_CONFIG.peakWindows.length, '非数组应回退默认窗口')
})

test('格式化与状态描述', () => {
  assert.equal(phaseLabel(PEAK), '峰时')
  assert.equal(phaseLabel(OFF), '谷时')
  assert.equal(formatLocal(Date.parse('2026-12-10T01:30:00Z'), 'Asia/Shanghai'), '2026-12-10 09:30')
  assert.equal(formatLocal(Date.parse('2027-02-15T01:00:00Z'), 'Asia/Shanghai'), '2027-02-15 09:00')
  assert.equal(formatRelative(14 * 3_600_000), '约 14 小时后')
  assert.equal(formatRelative(14 * 3_600_000 + 11 * 60_000), '约 14 小时 11 分钟后')
  assert.equal(formatRelative(30_000), '约 1 分钟后')
  assert.equal(formatRelative(-5), '现在')
  const described = describeNextBoundary(Date.parse('2026-12-09T10:11:00Z'), config)
  assert.equal(described.at, Date.parse('2026-12-10T01:00:00Z'))
  assert.equal(described.local, '2026-12-10 09:00')
  assert.equal(described.nextPhase, PEAK)
  assert.match(described.text, /^2026-12-10 09:00（峰时，约 \d+ 小时.*后）$/u)
  assert.equal(describeNextBoundary(Date.now(), normalizeConfig({ peakWindows: [] })).at, null)
})
