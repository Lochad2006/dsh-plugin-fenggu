/**
 * 峰谷计价自动调度（fenggu）—— Web 左栏会话「…」菜单的 Client 半体。
 *
 * 只做三件事：
 * 1. 注册中文 / 英文字典（`fenggu` 命名空间）与半月图标（`fenggu.moon`）；
 * 2. 向 `ctx.contextMenus` 注册 `session` 目标菜单项（order 500，排在归档之前）；
 * 3. 打开菜单时向 Host 的 `GET /fenggu/state` 读状态，点击时向 `POST /fenggu/mark`
 *    切换标记。Host 侧不激活 Agent，只读状态与写标记。
 *
 * 约束（照 `dsh-doc` 的 UI 插件规范）：
 * - 不 import 任何 Harness Client 包，只用浏览器模块表里的 `react`；
 * - 不用 JSX，全部 `React.createElement`；
 * - 不直接写 DOM、不把节点追加到文档根；所有副作用都注册在 `apply` 里并交给 `ctx.effect`。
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
      },
      en: {
        'menu.add': 'Add to off-peak scheduling',
        'menu.remove': 'Remove from off-peak scheduling',
        'menu.pausedSuffix': ' (paused at peak)',
        'menu.unavailable': 'Off-peak scheduling unavailable (host not responding)',
        'toast.added': 'Added to off-peak scheduling: the session pauses at peak and resumes off-peak',
        'toast.removed': 'Removed from off-peak scheduling',
        'failure': 'Action failed: check that the peak/off-peak scheduler plugin is enabled',
      },
    }

    /**
     * 半月图标：16×16，`currentColor`，装饰性（`aria-hidden`）。
     * @returns {object} React 元素。
     */
    function MoonIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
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
      },
    }
  },
})
