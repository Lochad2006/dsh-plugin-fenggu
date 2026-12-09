/**
 * fenggu 的 Web 集成辅助：左栏会话「…」菜单背后的两个 JSON 路由。
 *
 * 设计要点：
 * - **纯函数优先**：鉴权（`authorizeFengguRequest`）、参数解析（`parseStateQuery` /
 *   `parseMarkPayload`）、状态投影（`buildMenuState`）都不依赖 `node:http`，可逐条单测；
 * - **路由 handler 只依赖注入的发动机**，不直接读时钟、不触碰存储，便于用假 engine 测；
 * - **绝不把异常冒泡给 webserver**：每个 handler 整体 try/catch，失败统一 500 JSON；
 * - **响应头统一** `application/json; charset=utf-8` + `cache-control: no-store`。
 *
 * 路由约定：
 * - `GET  /fenggu/state?sessionId=<id>` → 200 状态 JSON
 * - `POST /fenggu/mark` body `{sessionId, marked}` → 200 同一份状态 JSON
 *
 * 鉴权与防护：
 * 1. 必须带 `x-fenggu-token: <进程内令牌>`，否则 **403**。令牌由插件激活时
 *    `randomUUID()` 生成，只通过 `tapIndex` 注入首页 HTML 的
 *    `window.__DSH_FENGGU__={"token":"…"}`（不落盘、不写日志、不进配置），
 *    因此只有同页面的浏览器 bundle 拿得到；任何能直连端口的网络客户端都拿不到。
 *    `x-fenggu-client: 1` 是公开常量，只是诊断标识，**不构成认证**；
 * 2. 若带 `sec-fetch-site`，只接受 `same-origin` / `none` / `same-site`；
 * 3. POST 只接受 JSON，body 上限 4096 字节；
 * 4. 每个路由只接受自己的方法（GET / POST），否则 405 并给 `allow`；
 * 5. 未知路径 404。
 *
 * 令牌轮换：插件重载 / 进程重启会生成新令牌，旧页面刷新后拿到新令牌；
 * 未刷新的页面拿旧令牌请求会得到 403（客户端把菜单项显示为不可用）。
 *
 * @module dsh-plugin-fenggu/lib/web
 */

import { renderStatusText } from './render.js'

/** 浏览器 bundle 与 Host 约定的客户端标识头（诊断用，不是凭据）。 */
export const FENGGU_CLIENT_HEADER = 'x-fenggu-client'

/** 该头唯一接受的取值。 */
export const FENGGU_CLIENT_HEADER_VALUE = '1'

/** 进程内访问令牌的请求头。 */
export const FENGGU_TOKEN_HEADER = 'x-fenggu-token'

/** 首页注入的浏览器全局变量名。 */
export const FENGGU_TOKEN_GLOBAL = '__DSH_FENGGU__'

/** 注入标记：出现它即认为该 HTML 已经注入过令牌。 */
const TOKEN_MARKER = `window.${FENGGU_TOKEN_GLOBAL}=`

/** POST body 字节上限。 */
export const MAX_BODY_BYTES = 4096

/** 允许的 `sec-fetch-site` 取值（大小写不敏感）。 */
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none', 'same-site'])

/** 路由表：精确路径 → 唯一允许的 HTTP 方法。 */
const ROUTE_METHODS = Object.freeze({
  '/fenggu/state': 'GET',
  '/fenggu/mark': 'POST',
})

/**
 * 把 URL 文本归一化成 pathname（不抛错）。
 * @param {unknown} rawUrl - 原始 URL 或 pathname。
 * @returns {string} 以 `/` 开头的 pathname；无法解析时为 `/`。
 */
export function pathOf(rawUrl) {
  try {
    const text = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/'
    const pathname = new URL(text, 'http://fenggu.local').pathname
    return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  } catch {
    return '/'
  }
}

/**
 * 从两种 headers 形态里读一个头（大小写不敏感）。
 * @param {Headers | Record<string, string | readonly string[] | undefined> | undefined} headers - 请求头。
 * @param {string} name - 头名。
 * @returns {string | undefined} 头值；缺失时 `undefined`。
 */
export function readHeaderValue(headers, name) {
  if (headers === undefined || headers === null) return undefined
  const lower = String(name).toLowerCase()
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(lower)
      return value === null || value === undefined ? undefined : String(value)
    } catch {
      return undefined
    }
  }
  if (typeof headers !== 'object') return undefined
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue
    const value = headers[key]
    if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : undefined
    return value === undefined || value === null ? undefined : String(value)
  }
  return undefined
}

/**
 * 把 JSON 文本转义成可安全内联进 `<script>` 的形式。
 *
 * `JSON.stringify` 已经处理引号与反斜杠；这里额外把会提前闭合脚本或破坏
 * HTML 解析的 `<` `>` `&` 与 JS 行分隔符转成 `\uXXXX`。
 * @param {string} json - `JSON.stringify` 的结果。
 * @returns {string} 可安全内联的文本。
 */
function escapeInlineJson(json) {
  return json
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/&/gu, '\\u0026')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029')
}

/**
 * 把进程内访问令牌注入首页 HTML。
 *
 * 纯函数、**绝不抛错、绝不重复注入**：
 * - 优先插在 `</head>` 之前（大小写不敏感，允许 `</head >`）；
 * - 没有 `</head>` 时依次回退到 `<body …>` 之前、`</body>` 之前、文本最前；
 * - 令牌以 JSON 字面量输出并做内联转义，令牌里的 `</script>`、引号或
 *   U+2028/U+2029 不会破坏 HTML 或注入额外脚本。
 *
 * @param {string} html - 原始 HTML。
 * @param {string} token - 进程内令牌。
 * @returns {string} 注入后的 HTML；输入不是非空字符串或令牌不可用时原样返回。
 */
export function injectToken(html, token) {
  if (typeof html !== 'string' || html.length === 0) return html
  if (typeof token !== 'string' || token.length === 0) return html
  try {
    if (html.includes(TOKEN_MARKER)) return html
    const payload = JSON.stringify({ token })
    const script = `<script>${TOKEN_MARKER}${escapeInlineJson(payload)}</script>`
    const headEnd = /<\/head\s*>/iu
    if (headEnd.test(html)) return html.replace(headEnd, (match) => `${script}${match}`)
    const bodyStart = /<body\b[^>]*>/iu
    if (bodyStart.test(html)) return html.replace(bodyStart, (match) => `${script}${match}`)
    const bodyEnd = /<\/body\s*>/iu
    if (bodyEnd.test(html)) return html.replace(bodyEnd, (match) => `${script}${match}`)
    return `${script}${html}`
  } catch {
    return html
  }
}

/**
 * 判断请求是否被允许进入某个 fenggu 路由。
 *
 * 判定顺序：路径（404）→ 令牌（403）→ 来源（403）→ 方法（405）。
 * 鉴权先于方法，避免未授权调用方探测路由支持哪些方法。
 * @param {{method?: unknown, headers?: unknown, path?: unknown}} request - 请求快照。
 * @param {string} token - 插件激活时生成的进程内令牌；缺失时所有路由一律 403。
 * @returns {{ok: true, method: string, path: string} | {ok: false, status: number, error: string, headers: Record<string, string>}} 判定结果。
 */
export function authorizeFengguRequest(request = {}, token) {
  const path = pathOf(request.path)
  const allowedMethod = ROUTE_METHODS[path]
  if (allowedMethod === undefined) {
    return { ok: false, status: 404, error: `unknown route ${path}`, headers: {} }
  }
  const expected = typeof token === 'string' ? token : ''
  if (expected.length === 0) {
    return { ok: false, status: 403, error: 'host access token is unavailable', headers: {} }
  }
  const provided = readHeaderValue(request.headers, FENGGU_TOKEN_HEADER)
  if (typeof provided !== 'string' || provided !== expected) {
    return { ok: false, status: 403, error: `missing or invalid ${FENGGU_TOKEN_HEADER} header`, headers: {} }
  }
  const fetchSite = readHeaderValue(request.headers, 'sec-fetch-site')
  if (fetchSite !== undefined) {
    const normalized = String(fetchSite).trim().toLowerCase()
    if (!ALLOWED_FETCH_SITES.has(normalized)) {
      return { ok: false, status: 403, error: `cross-site request rejected (sec-fetch-site: ${normalized})`, headers: {} }
    }
  }
  const method = typeof request.method === 'string' ? request.method.trim().toUpperCase() : ''
  if (method !== allowedMethod) {
    return {
      ok: false,
      status: 405,
      error: `method ${method.length > 0 ? method : '(none)'} is not allowed; use ${allowedMethod}`,
      headers: { allow: allowedMethod },
    }
  }
  return { ok: true, method, path }
}

/**
 * 判断 content-type 是否是 JSON。
 * @param {string | undefined} value - 原始 content-type。
 * @returns {boolean} 是否为 `application/json` 或 `+json` 媒体类型。
 */
export function isJsonContentType(value) {
  if (typeof value !== 'string') return false
  const mediaType = value.split(';', 1)[0].trim().toLowerCase()
  return mediaType === 'application/json' || mediaType.endsWith('+json')
}

/**
 * 解析 state 路由的 query。
 * @param {string | undefined} rawUrl - 原始请求 URL（含 query）。
 * @returns {{ok: true, sessionId: string} | {ok: false, status: number, error: string}} 解析结果。
 */
export function parseStateQuery(rawUrl) {
  let url
  try {
    url = new URL(typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/', 'http://fenggu.local')
  } catch {
    return { ok: false, status: 400, error: 'invalid request URL' }
  }
  const raw = url.searchParams.get('sessionId')
  const sessionId = typeof raw === 'string' ? raw.trim() : ''
  if (sessionId.length === 0) {
    return { ok: false, status: 400, error: 'sessionId query parameter must be a non-empty string' }
  }
  return { ok: true, sessionId }
}

/**
 * 校验并解析 mark 路由的 body。
 * @param {string} text - 原始 JSON 文本。
 * @returns {{ok: true, sessionId: string, marked: boolean} | {ok: false, status: number, error: string}} 解析结果。
 */
export function parseMarkPayload(text) {
  let value
  try {
    value = JSON.parse(String(text))
  } catch {
    return { ok: false, status: 400, error: 'request body is not valid JSON' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, status: 400, error: 'request body must be a JSON object' }
  }
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : ''
  if (sessionId.length === 0) {
    return { ok: false, status: 400, error: 'sessionId must be a non-empty string' }
  }
  if (typeof value.marked !== 'boolean') {
    return { ok: false, status: 400, error: 'marked must be a boolean' }
  }
  return { ok: true, sessionId, marked: value.marked }
}

/**
 * 把请求体读成文本，超过上限时返回 413。
 *
 * 超限后不再累积数据但继续消费流，保证响应能正常发出、连接不被半开请求占住。
 * @param {import('node:stream').Readable | undefined} stream - 请求流。
 * @param {{limit?: number}} [options] - 上限（字节）。
 * @returns {Promise<{ok: true, text: string, bytes: number} | {ok: false, status: number, error: string}>} 读取结果。
 */
export function readJsonBody(stream, options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : MAX_BODY_BYTES
  return new Promise((resolve) => {
    if (stream === undefined || stream === null || typeof stream.on !== 'function') {
      resolve({ ok: false, status: 400, error: 'request body is not readable' })
      return
    }
    const chunks = []
    let size = 0
    let overLimit = false
    let settled = false

    const detach = () => {
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('error', onError)
      stream.removeListener('aborted', onAborted)
      stream.removeListener('close', onClose)
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      detach()
      resolve(result)
    }
    const onData = (chunk) => {
      if (settled || overLimit) return
      let buffer
      try {
        buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      } catch {
        finish({ ok: false, status: 400, error: 'request body is not decodable' })
        return
      }
      size += buffer.length
      if (size > limit) {
        overLimit = true
        chunks.length = 0
        return
      }
      chunks.push(buffer)
    }
    const onEnd = () => {
      if (settled) return
      if (overLimit) {
        finish({ ok: false, status: 413, error: `request body exceeds ${limit} bytes` })
        return
      }
      finish({ ok: true, text: Buffer.concat(chunks).toString('utf8'), bytes: size })
    }
    const onError = (error) => {
      finish({ ok: false, status: 400, error: error instanceof Error ? error.message : String(error) })
    }
    const onAborted = () => {
      finish({ ok: false, status: 400, error: 'request aborted' })
    }
    const onClose = () => {
      // 作为兜底：极少数流在 close 前不触发 end，这里按已收到的数据结算。
      if (!settled) onEnd()
    }

    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
    stream.on('aborted', onAborted)
    stream.on('close', onClose)
    if (typeof stream.resume === 'function') {
      try {
        stream.resume()
      } catch {
        /* 流可能已经结束，忽略。 */
      }
    }
  })
}

/**
 * 把发动机的状态视图投影成菜单路由的 JSON。
 *
 * `sessionId` 会被当作「本会话」传给 `engine.status()`，因此 `current.marked`
 * 就是目标会话的标记；`view.marked` 作为兜底，兼容调用方传入非 current 视图。
 * @param {object} view - `engine.status(sessionId)` 的返回视图。
 * @param {string} sessionId - 目标会话 ID。
 * @returns {object} 菜单状态 JSON。
 */
export function buildMenuState(view, sessionId) {
  const target = typeof sessionId === 'string' ? sessionId : ''
  const current = view?.current
  const sameCurrent = current !== undefined && current !== null && current.sessionId === target
  const markedEntries = Array.isArray(view?.marked) ? view.marked : []
  const marked = sameCurrent ? current.marked === true : markedEntries.some((entry) => entry?.sessionId === target)
  const pauseMarks = Array.isArray(view?.pauseMarks) ? view.pauseMarks : []
  const next = view?.next
  return {
    ok: true,
    sessionId: target,
    marked,
    managed: sameCurrent ? current.managed === true : false,
    pauseMarked: pauseMarks.some((mark) => mark?.sessionId === target),
    phase: view?.phase === 'peak' ? 'peak' : 'off',
    enabled: view?.enabled === true,
    dryRun: view?.dryRun === true,
    nextLocal: typeof next?.local === 'string' ? next.local : null,
    text: renderStatusText(view ?? {}),
  }
}

/**
 * 写一个 JSON 响应；响应已发送或对象不可用时静默忽略。
 * @param {object} res - `node:http` 的 ServerResponse。
 * @param {number} status - HTTP 状态码。
 * @param {unknown} payload - JSON 载荷。
 * @param {Record<string, string>} [headers] - 附加响应头。
 * @returns {void}
 */
export function sendJson(res, status, payload, headers = {}) {
  try {
    if (res === undefined || res === null) return
    if (res.headersSent !== true) {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...headers,
      })
    }
    res.end(JSON.stringify(payload))
  } catch {
    /* 响应对象已经不可用（连接中断等），忽略。 */
  }
}

/**
 * 兜底发送 500；任何失败都不再冒泡。
 * @param {object} res - ServerResponse。
 * @param {object} log - 日志器。
 * @param {string} message - 日志消息。
 * @param {unknown} error - 原因。
 * @returns {void}
 */
function failRoute(res, log, message, error) {
  try {
    log?.warn?.(message, error)
  } catch {
    /* 忽略。 */
  }
  try {
    if (res?.headersSent === true) {
      res.end()
      return
    }
    sendJson(res, 500, { ok: false, error: 'internal error' })
  } catch {
    try {
      res?.destroy?.()
    } catch {
      /* 忽略。 */
    }
  }
}

/**
 * 构造 `GET /fenggu/state` 的 handler。
 * @param {object} engine - 峰谷发动机（用到 `status()`）。
 * @param {object} [log] - 日志器。
 * @param {string} token - 进程内访问令牌。
 * @returns {(req: object, res: object) => Promise<void>} handler。
 */
export function createStateHandler(engine, log, token) {
  return async function handleFengguState(req, res) {
    try {
      const decision = authorizeFengguRequest({ method: req?.method, headers: req?.headers, path: pathOf(req?.url) }, token)
      if (decision.ok !== true) {
        sendJson(res, decision.status, { ok: false, error: decision.error }, decision.headers)
        return
      }
      const query = parseStateQuery(req?.url)
      if (query.ok !== true) {
        sendJson(res, query.status, { ok: false, error: query.error })
        return
      }
      const view = await engine.status(query.sessionId)
      sendJson(res, 200, buildMenuState(view, query.sessionId))
    } catch (error) {
      failRoute(res, log, '读取峰谷菜单状态失败', error)
    }
  }
}

/**
 * 构造 `POST /fenggu/mark` 的 handler。
 * @param {object} engine - 峰谷发动机（用到 `mark()` / `unmark()` / `status()`）。
 * @param {object} [log] - 日志器。
 * @param {string} token - 进程内访问令牌。
 * @returns {(req: object, res: object) => Promise<void>} handler。
 */
export function createMarkHandler(engine, log, token) {
  return async function handleFengguMark(req, res) {
    try {
      const decision = authorizeFengguRequest({ method: req?.method, headers: req?.headers, path: pathOf(req?.url) }, token)
      if (decision.ok !== true) {
        sendJson(res, decision.status, { ok: false, error: decision.error }, decision.headers)
        return
      }
      const contentType = readHeaderValue(req?.headers, 'content-type')
      if (!isJsonContentType(contentType)) {
        sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
        return
      }
      const declared = Number(readHeaderValue(req?.headers, 'content-length'))
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        try {
          req?.resume?.()
        } catch {
          /* 忽略。 */
        }
        sendJson(res, 413, { ok: false, error: `request body exceeds ${MAX_BODY_BYTES} bytes` })
        return
      }
      const body = await readJsonBody(req)
      if (body.ok !== true) {
        sendJson(res, body.status, { ok: false, error: body.error })
        return
      }
      const payload = parseMarkPayload(body.text)
      if (payload.ok !== true) {
        sendJson(res, payload.status, { ok: false, error: payload.error })
        return
      }
      const outcome = payload.marked === true
        ? await engine.mark(payload.sessionId)
        : await engine.unmark(payload.sessionId)
      if (outcome?.ok !== true) {
        sendJson(res, 500, {
          ok: false,
          error: typeof outcome?.error === 'string' ? outcome.error : 'mark operation failed',
        })
        return
      }
      const view = await engine.status(payload.sessionId)
      sendJson(res, 200, buildMenuState(view, payload.sessionId))
    } catch (error) {
      failRoute(res, log, '切换峰谷菜单标记失败', error)
    }
  }
}

/**
 * 在 webserver 上注册两个 exact 路由。
 *
 * **非幂等**：webserver 对同一路径的重复注册会抛 duplicate 错误，本函数不吞掉它
 * （首轮已注册的路由保持可用）。调用方负责把返回的 disposer 交给 `ctx.effect`；
 * 注册途中失败时回滚本次已注册的路由再抛出。
 * @param {object} webServer - `webServer` 服务（需要 `register(route)`）。
 * @param {object} engine - 峰谷发动机。
 * @param {object} [log] - 日志器。
 * @param {string} token - 进程内访问令牌；路由只接受携带它的请求。
 * @returns {() => void} 撤销全部路由的 disposer。
 */
export function registerFengguRoutes(webServer, engine, log, token) {
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    throw new TypeError('webServer.register is not available')
  }
  const disposers = []
  try {
    for (const [path, handler] of [
      ['/fenggu/state', createStateHandler(engine, log, token)],
      ['/fenggu/mark', createMarkHandler(engine, log, token)],
    ]) {
      const dispose = webServer.register({ kind: 'exact', path, auth: 'anonymous', handler })
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  } catch (error) {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* 忽略。 */
      }
    }
    throw error
  }
  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* 忽略。 */
      }
    }
  }
}
