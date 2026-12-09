/**
 * `lib/web.js` 的单元测试：鉴权纯函数、参数解析、body 读取、状态投影与路由 handler。
 *
 * 不启动真实 HTTP 服务：用 `Readable` 伪造请求流、用记录型 fake response 断言
 * 状态码、响应头与 JSON 载荷。handler 的 engine 也是最小 fake，因此本文件不依赖
 * 真实时钟、存储或 DSH 服务。
 */

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

import {
  FENGGU_TOKEN_GLOBAL,
  MAX_BODY_BYTES,
  authorizeFengguRequest,
  buildMenuState,
  createMarkHandler,
  createStateHandler,
  injectToken,
  isJsonContentType,
  parseMarkPayload,
  parseStateQuery,
  pathOf,
  readHeaderValue,
  readJsonBody,
  registerFengguRoutes,
  sendJson,
} from '../lib/web.js'

/** 测试用进程内令牌。 */
const TEST_TOKEN = 'test-token-4f7a2c9e'

/** 一份带正确客户端标识与进程内令牌的请求头。 */
const GOOD_HEADERS = { 'x-fenggu-client': '1', 'x-fenggu-token': TEST_TOKEN }

/**
 * 构造 fake 请求流：可挂 `method` / `url` / `headers`，body 从字符串读入。
 * @param {object} [options] - method、url、headers、body。
 * @returns {Readable} fake 请求。
 */
function makeReq({ method = 'GET', url = '/fenggu/state', headers = {}, body } = {}) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(body, 'utf8')])
  stream.method = method
  stream.url = url
  stream.headers = headers
  return stream
}

/**
 * 构造记录型 fake response。
 * @returns {object} 带 statusCode / headers / body 的 response。
 */
function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    ended: false,
    destroyed: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = { ...headers }
      this.headersSent = true
      return this
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk)
      this.ended = true
    },
    destroy() {
      this.destroyed = true
    },
  }
}

/**
 * 解析 fake response 的 JSON body。
 * @param {object} res - fake response。
 * @returns {object} 解析结果。
 */
function jsonOf(res) {
  return JSON.parse(res.body)
}

/**
 * 构造带标记集合的最小发动机 fake。
 * @param {object} [options] - `failStatus` / `failMark` / `view` 覆盖。
 * @returns {object} engine fake。
 */
function makeEngine(options = {}) {
  const marks = new Set(options.marks ?? [])
  const calls = []
  const engine = {
    marks,
    calls,
    async status(sessionId) {
      calls.push(['status', sessionId])
      if (options.failStatus === true) throw new Error('status boom')
      const view = options.view ?? {
        enabled: true,
        dryRun: false,
        phase: 'off',
        next: { at: 1, local: '2026-12-10 09:00', nextPhase: 'peak', relative: '约 1 小时后', text: 'x' },
        marked: [],
        paused: [],
        pauseMarks: [],
        waiting: [],
        configWarnings: [],
      }
      return {
        ...view,
        current: { sessionId, marked: marks.has(sessionId), managed: false, root: sessionId },
        marked: [...marks].sort().map((id) => ({ sessionId: id, running: false, present: false })),
        pauseMarks: options.pauseMarks ?? [],
      }
    },
    async mark(sessionId) {
      calls.push(['mark', sessionId])
      marks.add(sessionId)
      return options.failMark === true ? { ok: false, changed: false, error: 'nope' } : { ok: true, changed: true }
    },
    async unmark(sessionId) {
      calls.push(['unmark', sessionId])
      const changed = marks.delete(sessionId)
      return { ok: true, changed, released: [] }
    },
  }
  return engine
}

// ---------------------------------------------------------------------------
// 鉴权纯函数
// ---------------------------------------------------------------------------

test('pathOf：归一化 pathname、去掉 query 与尾部斜杠', () => {
  assert.equal(pathOf('/fenggu/state'), '/fenggu/state')
  assert.equal(pathOf('/fenggu/state?sessionId=s1'), '/fenggu/state')
  assert.equal(pathOf('/fenggu/state/'), '/fenggu/state')
  assert.equal(pathOf(''), '/')
  assert.equal(pathOf(undefined), '/')
  assert.equal(pathOf('http://127.0.0.1:3080/fenggu/mark'), '/fenggu/mark')
})

test('readHeaderValue：普通对象、数组值、Headers 与大小写不敏感', () => {
  assert.equal(readHeaderValue({ 'X-Fenggu-Client': '1' }, 'x-fenggu-client'), '1')
  assert.equal(readHeaderValue({ 'x-fenggu-client': ['1', '2'] }, 'x-fenggu-client'), '1')
  assert.equal(readHeaderValue({ 'x-fenggu-client': [] }, 'x-fenggu-client'), undefined)
  assert.equal(readHeaderValue(new Headers({ 'x-fenggu-client': '1' }), 'x-fenggu-client'), '1')
  assert.equal(readHeaderValue(undefined, 'x-fenggu-client'), undefined)
  assert.equal(readHeaderValue({}, 'x-fenggu-client'), undefined)
})

test('authorizeFengguRequest：缺令牌 → 403', () => {
  const decision = authorizeFengguRequest({ method: 'GET', headers: {}, path: '/fenggu/state' }, TEST_TOKEN)
  assert.equal(decision.ok, false)
  assert.equal(decision.status, 403)
  assert.match(decision.error, /x-fenggu-token/u)
})

test('authorizeFengguRequest：只带客户端标识头不是凭据 → 403', () => {
  for (const value of ['1', '0', 'true', '']) {
    const decision = authorizeFengguRequest({
      method: 'GET',
      headers: { 'x-fenggu-client': value },
      path: '/fenggu/state',
    }, TEST_TOKEN)
    assert.equal(decision.status, 403, `只带客户端头 ${JSON.stringify(value)} 应被拒绝`)
    assert.match(decision.error, /x-fenggu-token/u)
  }
})

test('authorizeFengguRequest：令牌错误 → 403', () => {
  for (const value of ['', 'wrong', `${TEST_TOKEN}x`, ' ', TEST_TOKEN.toUpperCase()]) {
    const decision = authorizeFengguRequest({
      method: 'GET',
      headers: { 'x-fenggu-client': '1', 'x-fenggu-token': value },
      path: '/fenggu/state',
    }, TEST_TOKEN)
    assert.equal(decision.status, 403, `令牌 ${JSON.stringify(value)} 应被拒绝`)
  }
})

test('authorizeFengguRequest：Host 没有令牌时一律 403', () => {
  for (const token of [undefined, '', null, 123]) {
    const decision = authorizeFengguRequest({ method: 'GET', headers: GOOD_HEADERS, path: '/fenggu/state' }, token)
    assert.equal(decision.status, 403, `Host 令牌 ${JSON.stringify(token)} 不可用时必须拒绝`)
  }
})

test('authorizeFengguRequest：仅凭令牌即可（客户端标识头可有可无）', () => {
  assert.deepEqual(
    authorizeFengguRequest(
      { method: 'GET', headers: { 'x-fenggu-token': TEST_TOKEN }, path: '/fenggu/state' },
      TEST_TOKEN,
    ),
    { ok: true, method: 'GET', path: '/fenggu/state' },
  )
})

test('authorizeFengguRequest：正确头 + GET/POST 正确方法 → 允许', () => {
  assert.deepEqual(
    authorizeFengguRequest({ method: 'GET', headers: GOOD_HEADERS, path: '/fenggu/state' }, TEST_TOKEN),
    { ok: true, method: 'GET', path: '/fenggu/state' },
  )
  assert.deepEqual(
    authorizeFengguRequest({ method: 'POST', headers: GOOD_HEADERS, path: '/fenggu/mark' }, TEST_TOKEN),
    { ok: true, method: 'POST', path: '/fenggu/mark' },
  )
})

test('authorizeFengguRequest：方法不符 → 405 并给出 allow', () => {
  const postState = authorizeFengguRequest({ method: 'POST', headers: GOOD_HEADERS, path: '/fenggu/state' }, TEST_TOKEN)
  assert.equal(postState.ok, false)
  assert.equal(postState.status, 405)
  assert.equal(postState.headers.allow, 'GET')

  const getMark = authorizeFengguRequest({ method: 'GET', headers: GOOD_HEADERS, path: '/fenggu/mark' }, TEST_TOKEN)
  assert.equal(getMark.status, 405)
  assert.equal(getMark.headers.allow, 'POST')

  const putMark = authorizeFengguRequest({ method: 'PUT', headers: GOOD_HEADERS, path: '/fenggu/mark' }, TEST_TOKEN)
  assert.equal(putMark.status, 405)
  assert.equal(putMark.headers.allow, 'POST')
})

test('authorizeFengguRequest：未知路径 → 404', () => {
  const decision = authorizeFengguRequest({ method: 'GET', headers: GOOD_HEADERS, path: '/fenggu/nope' }, TEST_TOKEN)
  assert.equal(decision.ok, false)
  assert.equal(decision.status, 404)
})

test('authorizeFengguRequest：sec-fetch-site 只接受同源/无来源/同站', () => {
  for (const site of ['same-origin', 'none', 'same-site', 'SAME-ORIGIN', '  Same-Site ']) {
    const decision = authorizeFengguRequest({
      method: 'GET',
      headers: { ...GOOD_HEADERS, 'sec-fetch-site': site },
      path: '/fenggu/state',
    }, TEST_TOKEN)
    assert.equal(decision.ok, true, `sec-fetch-site=${site} 应被允许`)
  }
  for (const site of ['cross-site', 'same-origin-x', '']) {
    const decision = authorizeFengguRequest({
      method: 'GET',
      headers: { ...GOOD_HEADERS, 'sec-fetch-site': site },
      path: '/fenggu/state',
    }, TEST_TOKEN)
    assert.equal(decision.ok, false, `sec-fetch-site=${site} 应被拒绝`)
    assert.equal(decision.status, 403)
  }
})

test('authorizeFengguRequest：鉴权先于方法检查（无令牌 + 错方法仍是 403）', () => {
  const decision = authorizeFengguRequest({ method: 'POST', headers: {}, path: '/fenggu/state' }, TEST_TOKEN)
  assert.equal(decision.status, 403)
})

// ---------------------------------------------------------------------------
// 首页令牌注入（纯函数）
// ---------------------------------------------------------------------------

test('injectToken：在 </head> 前注入、令牌可 JSON 解析、同一 HTML 不重复注入', () => {
  const html = '<!doctype html><html><head><title>x</title></head><body>hi</body></html>'
  const injected = injectToken(html, TEST_TOKEN)
  assert.ok(injected.includes(`window.${FENGGU_TOKEN_GLOBAL}=`))
  assert.ok(
    injected.indexOf(`window.${FENGGU_TOKEN_GLOBAL}=`) < injected.indexOf('</head>'),
    '注入脚本必须位于 </head> 之前',
  )
  const pattern = new RegExp(`<script>window\\.${FENGGU_TOKEN_GLOBAL}=([^<]+)</script>`)
  const match = injected.match(pattern)
  assert.ok(match, '必须存在注入脚本')
  assert.deepEqual(JSON.parse(match[1]), { token: TEST_TOKEN })
  // 同一 HTML 再处理一次：不重复注入。
  assert.equal(injectToken(injected, TEST_TOKEN), injected)
  assert.equal(injected.split(`window.${FENGGU_TOKEN_GLOBAL}=`).length - 1, 1)
})

test('injectToken：大小写不敏感且容忍 </head > 的空白', () => {
  const injected = injectToken('<HTML><HEAD></HEAD ><BODY></BODY></HTML>', TEST_TOKEN)
  assert.ok(injected.indexOf(`window.${FENGGU_TOKEN_GLOBAL}=`) < injected.indexOf('</HEAD >'))
})

test('injectToken：令牌里的 </script>、引号与行分隔符被安全转义', () => {
  const hostile = '</script><script>alert(1)</script>"\\' + '\u2028\u2029'
  const injected = injectToken('<head></head>', hostile)
  assert.equal(injected.match(/<\/script>/gu).length, 1, '只允许注入脚本自身的结束标签')
  assert.equal(injected.includes('<script>alert(1)</script>'), false)
  const pattern = new RegExp(`<script>window\\.${FENGGU_TOKEN_GLOBAL}=([^<]+)</script>`)
  const match = injected.match(pattern)
  assert.ok(match)
  assert.deepEqual(JSON.parse(match[1]), { token: hostile })
})

test('injectToken：没有 </head> 时回退到 <body> 前，再回退到文本最前', () => {
  const noHead = '<html><body class="x">hi</body></html>'
  const injected = injectToken(noHead, TEST_TOKEN)
  assert.ok(injected.indexOf(`window.${FENGGU_TOKEN_GLOBAL}=`) < injected.indexOf('<body'))

  const bare = 'plain text'
  assert.equal(
    injectToken(bare, TEST_TOKEN),
    `<script>window.${FENGGU_TOKEN_GLOBAL}=${JSON.stringify({ token: TEST_TOKEN })}</script>${bare}`,
  )
})

test('injectToken：非字符串、空令牌、已注入标记都原样返回且绝不抛错', () => {
  assert.equal(injectToken('', TEST_TOKEN), '')
  assert.equal(injectToken(undefined, TEST_TOKEN), undefined)
  assert.equal(injectToken(null, TEST_TOKEN), null)
  assert.equal(injectToken('<head></head>', ''), '<head></head>')
  assert.equal(injectToken('<head></head>', undefined), '<head></head>')
  assert.equal(injectToken('<head></head>', null), '<head></head>')
  const already = `<script>window.${FENGGU_TOKEN_GLOBAL}={"token":"x"}</script><head></head>`
  assert.equal(injectToken(already, TEST_TOKEN), already)
  assert.doesNotThrow(() => injectToken('<head></head>', { toString() { throw new Error('boom') } }))
})

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

test('isJsonContentType：接受 application/json 与 +json，拒绝其它', () => {
  assert.equal(isJsonContentType('application/json'), true)
  assert.equal(isJsonContentType('application/json; charset=utf-8'), true)
  assert.equal(isJsonContentType('Application/JSON;charset=UTF-8'), true)
  assert.equal(isJsonContentType('application/problem+json'), true)
  assert.equal(isJsonContentType('text/plain'), false)
  assert.equal(isJsonContentType('application/x-www-form-urlencoded'), false)
  assert.equal(isJsonContentType(undefined), false)
})

test('parseStateQuery：要求非空 sessionId 并解码', () => {
  assert.deepEqual(parseStateQuery('/fenggu/state?sessionId=s1'), { ok: true, sessionId: 's1' })
  assert.deepEqual(parseStateQuery('/fenggu/state?sessionId=%E4%BC%9A%E8%AF%9D'), { ok: true, sessionId: '会话' })
  assert.equal(parseStateQuery('/fenggu/state').status, 400)
  assert.equal(parseStateQuery('/fenggu/state?sessionId=').status, 400)
  assert.equal(parseStateQuery('/fenggu/state?sessionId=%20%20').status, 400)
})

test('parseMarkPayload：字段校验', () => {
  assert.deepEqual(parseMarkPayload('{"sessionId":"s1","marked":true}'), { ok: true, sessionId: 's1', marked: true })
  assert.deepEqual(parseMarkPayload('{"sessionId":" s1 ","marked":false}'), { ok: true, sessionId: 's1', marked: false })

  const badJson = parseMarkPayload('not json')
  assert.equal(badJson.status, 400)
  assert.match(badJson.error, /valid JSON/u)

  assert.equal(parseMarkPayload('null').status, 400)
  assert.equal(parseMarkPayload('[]').status, 400)
  assert.equal(parseMarkPayload('"x"').status, 400)
  assert.equal(parseMarkPayload('{}').status, 400)
  assert.equal(parseMarkPayload('{"sessionId":"s1"}').status, 400)
  assert.equal(parseMarkPayload('{"sessionId":"s1","marked":"true"}').status, 400)
})

// ---------------------------------------------------------------------------
// body 读取
// ---------------------------------------------------------------------------

test('readJsonBody：正常读取与字节数', async () => {
  const result = await readJsonBody(Readable.from([Buffer.from('{"a":1}')]))
  assert.equal(result.ok, true)
  assert.equal(result.text, '{"a":1}')
  assert.equal(result.bytes, 7)
})

test('readJsonBody：超过上限 → 413', async () => {
  const result = await readJsonBody(Readable.from([Buffer.from('x'.repeat(MAX_BODY_BYTES + 1))]))
  assert.equal(result.ok, false)
  assert.equal(result.status, 413)
})

test('readJsonBody：流错误 → 400 且不冒泡', async () => {
  const stream = new Readable({ read() { this.destroy(new Error('boom')) } })
  const result = await readJsonBody(stream)
  assert.equal(result.ok, false)
  assert.equal(result.status, 400)
  assert.match(result.error, /boom/u)
})

test('readJsonBody：不可读的请求 → 400', async () => {
  const result = await readJsonBody(undefined)
  assert.equal(result.ok, false)
  assert.equal(result.status, 400)
})

// ---------------------------------------------------------------------------
// 状态投影
// ---------------------------------------------------------------------------

test('buildMenuState：投影 marked / managed / pauseMarked / phase / nextLocal / text', () => {
  const view = {
    enabled: true,
    dryRun: false,
    phase: 'peak',
    next: { at: 2, local: '2026-12-10 09:00', nextPhase: 'off' },
    marked: [{ sessionId: 's1', running: true }, { sessionId: 's2', running: false }],
    paused: [],
    pauseMarks: [{ sessionId: 's1', rootId: 's1', markedAt: 1 }],
    waiting: [],
    current: { sessionId: 's1', marked: true, managed: true, root: 's1' },
    configWarnings: [],
  }
  const state = buildMenuState(view, 's1')
  assert.equal(state.ok, true)
  assert.equal(state.sessionId, 's1')
  assert.equal(state.marked, true)
  assert.equal(state.managed, true)
  assert.equal(state.pauseMarked, true)
  assert.equal(state.phase, 'peak')
  assert.equal(state.enabled, true)
  assert.equal(state.dryRun, false)
  assert.equal(state.nextLocal, '2026-12-10 09:00')
  assert.match(state.text, /峰谷调度/u)
  assert.match(state.text, /本会话：已标记/u)
})

test('buildMenuState：current 缺失时用 marked 数组兜底；无 next 时 nextLocal 为 null', () => {
  const state = buildMenuState({
    enabled: false,
    dryRun: true,
    phase: 'off',
    next: null,
    marked: [{ sessionId: 's9', running: false }],
    pauseMarks: [],
  }, 's9')
  assert.equal(state.marked, true)
  assert.equal(state.managed, false)
  assert.equal(state.pauseMarked, false)
  assert.equal(state.nextLocal, null)
  assert.equal(state.enabled, false)
  assert.equal(state.dryRun, true)
})

test('buildMenuState：未标记会话', () => {
  const state = buildMenuState({
    enabled: true,
    dryRun: false,
    phase: 'off',
    next: { local: '2026-12-10 09:00' },
    marked: [],
    pauseMarks: [],
    current: { sessionId: 's3', marked: false, managed: false, root: 's3' },
  }, 's3')
  assert.equal(state.marked, false)
  assert.equal(state.managed, false)
  assert.match(state.text, /本会话：未标记/u)
})

// ---------------------------------------------------------------------------
// 路由 handler
// ---------------------------------------------------------------------------

test('GET /fenggu/state：无令牌 → 403 + JSON 响应头', async () => {
  const handler = createStateHandler(makeEngine(), undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({ headers: {} }), res)
  assert.equal(res.statusCode, 403)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(jsonOf(res).ok, false)
})

test('GET /fenggu/state：正确头 → 200 + 状态 JSON', async () => {
  const engine = makeEngine({ marks: ['s1'] })
  const handler = createStateHandler(engine, undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({ url: '/fenggu/state?sessionId=s1', headers: GOOD_HEADERS }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(jsonOf(res).ok, true)
  assert.equal(jsonOf(res).marked, true)
  assert.deepEqual(engine.calls[0], ['status', 's1'])
})

test('GET /fenggu/state：缺 sessionId → 400', async () => {
  const handler = createStateHandler(makeEngine(), undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({ url: '/fenggu/state', headers: GOOD_HEADERS }), res)
  assert.equal(res.statusCode, 400)
  assert.match(jsonOf(res).error, /sessionId/u)
})

test('POST /fenggu/state：方法不符 → 405 + allow: GET', async () => {
  const handler = createStateHandler(makeEngine(), undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({
    method: 'POST',
    url: '/fenggu/state?sessionId=s1',
    headers: { ...GOOD_HEADERS, 'content-type': 'application/json' },
    body: '{}',
  }), res)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'GET')
})

test('GET /fenggu/state：engine 抛错 → 500 JSON 且不冒泡', async () => {
  const handler = createStateHandler(makeEngine({ failStatus: true }), { warn() {} }, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({ url: '/fenggu/state?sessionId=s1', headers: GOOD_HEADERS }), res)
  assert.equal(res.statusCode, 500)
  assert.equal(jsonOf(res).ok, false)
})

test('POST /fenggu/mark：marked=true 写入并返回 marked:true', async () => {
  const engine = makeEngine()
  const handler = createMarkHandler(engine, undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({
    method: 'POST',
    url: '/fenggu/mark',
    headers: { ...GOOD_HEADERS, 'content-type': 'application/json' },
    body: '{"sessionId":"s1","marked":true}',
  }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(jsonOf(res).marked, true)
  assert.deepEqual(engine.calls[0], ['mark', 's1'])
})

test('POST /fenggu/mark：marked=false 移除并返回 marked:false', async () => {
  const engine = makeEngine({ marks: ['s1'] })
  const handler = createMarkHandler(engine, undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({
    method: 'POST',
    url: '/fenggu/mark',
    headers: { ...GOOD_HEADERS, 'content-type': 'application/json' },
    body: '{"sessionId":"s1","marked":false}',
  }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(jsonOf(res).marked, false)
  assert.deepEqual(engine.calls[0], ['unmark', 's1'])
})

test('POST /fenggu/mark：content-type 非 JSON → 415', async () => {
  const handler = createMarkHandler(makeEngine(), undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({
    method: 'POST',
    url: '/fenggu/mark',
    headers: { ...GOOD_HEADERS, 'content-type': 'text/plain' },
    body: '{"sessionId":"s1","marked":true}',
  }), res)
  assert.equal(res.statusCode, 415)
})

test('POST /fenggu/mark：body 非法 JSON / 缺 sessionId / marked 非布尔 → 400', async () => {
  const handler = createMarkHandler(makeEngine(), undefined, TEST_TOKEN)
  const cases = [
    ['not json', /valid JSON/u],
    ['{"marked":true}', /sessionId/u],
    ['{"sessionId":"s1","marked":"yes"}', /marked/u],
  ]
  for (const [body, pattern] of cases) {
    const res = makeRes()
    await handler(makeReq({
      method: 'POST',
      url: '/fenggu/mark',
      headers: { ...GOOD_HEADERS, 'content-type': 'application/json' },
      body,
    }), res)
    assert.equal(res.statusCode, 400, `body ${body} 应返回 400`)
    assert.match(jsonOf(res).error, pattern)
  }
})

test('POST /fenggu/mark：body 超限 → 413', async () => {
  const handler = createMarkHandler(makeEngine(), undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({
    method: 'POST',
    url: '/fenggu/mark',
    headers: { ...GOOD_HEADERS, 'content-type': 'application/json' },
    body: 'x'.repeat(MAX_BODY_BYTES + 1),
  }), res)
  assert.equal(res.statusCode, 413)
})

test('POST /fenggu/mark：content-length 超限 → 413（无需读取 body）', async () => {
  const handler = createMarkHandler(makeEngine(), undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({
    method: 'POST',
    url: '/fenggu/mark',
    headers: { ...GOOD_HEADERS, 'content-type': 'application/json', 'content-length': String(MAX_BODY_BYTES + 1) },
    body: '{}',
  }), res)
  assert.equal(res.statusCode, 413)
})

test('GET /fenggu/mark：方法不符 → 405 + allow: POST', async () => {
  const handler = createMarkHandler(makeEngine(), undefined, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({ method: 'GET', url: '/fenggu/mark', headers: GOOD_HEADERS }), res)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'POST')
})

test('POST /fenggu/mark：engine 返回失败 → 500', async () => {
  const handler = createMarkHandler(makeEngine({ failMark: true }), { warn() {} }, TEST_TOKEN)
  const res = makeRes()
  await handler(makeReq({
    method: 'POST',
    url: '/fenggu/mark',
    headers: { ...GOOD_HEADERS, 'content-type': 'application/json' },
    body: '{"sessionId":"s1","marked":true}',
  }), res)
  assert.equal(res.statusCode, 500)
  assert.equal(jsonOf(res).ok, false)
})

test('sendJson：响应已发送时不再写头，且 JSON.stringify 失败不冒泡', () => {
  const res = makeRes()
  res.headersSent = true
  sendJson(res, 200, { ok: true })
  assert.equal(res.body, '{"ok":true}')
  assert.equal(res.ended, true)

  const broken = { headersSent: false, writeHead() { throw new Error('nope') } }
  assert.doesNotThrow(() => sendJson(broken, 200, { ok: true }))
})

// ---------------------------------------------------------------------------
// 路由注册
// ---------------------------------------------------------------------------

test('registerFengguRoutes：注册两个 exact anonymous 路由，disposer 全部撤销', () => {
  const registered = []
  const webServer = {
    register(route) {
      registered.push(route)
      return () => { route.disposed = true }
    },
  }
  const dispose = registerFengguRoutes(webServer, makeEngine(), undefined, TEST_TOKEN)
  assert.equal(registered.length, 2)
  assert.deepEqual(registered.map((route) => route.path), ['/fenggu/state', '/fenggu/mark'])
  assert.deepEqual(registered.map((route) => route.kind), ['exact', 'exact'])
  assert.deepEqual(registered.map((route) => route.auth), ['anonymous', 'anonymous'])
  assert.equal(typeof registered[0].handler, 'function')
  dispose()
  assert.equal(registered.every((route) => route.disposed === true), true)
})

test('registerFengguRoutes：中途注册失败时回滚已注册的路由', () => {
  let count = 0
  let disposed = 0
  const webServer = {
    register() {
      count += 1
      if (count === 2) throw new Error('register boom')
      return () => { disposed += 1 }
    },
  }
  assert.throws(() => registerFengguRoutes(webServer, makeEngine(), undefined, TEST_TOKEN), /register boom/u)
  assert.equal(disposed, 1)
})

test('registerFengguRoutes：webServer 不可用 → TypeError', () => {
  assert.throws(() => registerFengguRoutes(undefined, makeEngine(), undefined, TEST_TOKEN), TypeError)
  assert.throws(() => registerFengguRoutes({}, makeEngine(), undefined, TEST_TOKEN), TypeError)
})

test('registerFengguRoutes：重复注册抛 duplicate，首轮两条路由仍然可用', async () => {
  const routes = new Map()
  const webServer = {
    register(route) {
      if (routes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  }
  const engine = makeEngine({ marks: ['s1'] })
  registerFengguRoutes(webServer, engine, undefined, TEST_TOKEN)
  assert.equal(routes.size, 2)

  // 第二次注册：webserver 对同一路径抛 duplicate，插件不吞掉它。
  assert.throws(
    () => registerFengguRoutes(webServer, engine, undefined, TEST_TOKEN),
    /duplicate exact route "\/fenggu\/state"/u,
  )
  assert.equal(routes.size, 2, '第二次注册失败不得撤销首轮路由')

  // 首轮 state 路由仍可用。
  const stateRes = makeRes()
  await routes.get('/fenggu/state').handler(
    makeReq({ url: '/fenggu/state?sessionId=s1', headers: GOOD_HEADERS }),
    stateRes,
  )
  assert.equal(stateRes.statusCode, 200)
  assert.equal(jsonOf(stateRes).marked, true)

  // 首轮 mark 路由仍可用。
  const markRes = makeRes()
  await routes.get('/fenggu/mark').handler(makeReq({
    method: 'POST',
    url: '/fenggu/mark',
    headers: { ...GOOD_HEADERS, 'content-type': 'application/json' },
    body: '{"sessionId":"s2","marked":true}',
  }), markRes)
  assert.equal(markRes.statusCode, 200)
  assert.equal(jsonOf(markRes).marked, true)
})
