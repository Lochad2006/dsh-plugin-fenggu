# 峰谷计价自动调度（fenggu）

[English](README.md) | **中文**

DeepSeek API 的峰时价格是谷时的两倍。本插件让你**手动标记**需要省钱的会话：被标记的会话在峰时自动暂停（连同它的子代理一起），谷时自动恢复继续干活；**没有被标记的会话完全不受影响**。

- 插件类型：Host 插件 + Web Client 半体（无第三方依赖、无构建步骤、纯 ESM）
- 插件版本：`0.2.1`
- 运行版本：DeepSeek Harness `0.2.3-alpha.3`（`engines.dsh: ^0.2.3-alpha.3`）
- 入口：`/fenggu` 命令 + `fenggu` 工具 + Web 左栏会话「…」菜单（三者共用同一份发动机实现）
- 许可证：[MIT](LICENSE)

## 功能要点

- **按会话打标**：标记是显式、手动、可随时撤销的；未标记的会话不会产生任何 `cancel` / `inject` / `followup`。
- **峰时止损**：命中的根会话及其子代理（沿 `parentSession` 追链）在峰时立即 `cancel({kind:'hook'}, {keepInbox:true})`，队列保留不丢消息。
- **谷时恢复**：只唤醒仍带「暂停标记」的根会话；已完成或已被用户停止的任务不会被无谓唤醒。
- **预步骤门闸**：被管理会话的下一次 `pre-step` 会 await 一道谷时门闸，峰时发来的消息挂起到谷时，而不是被丢弃。
- **两套标记分离**：用户维护「调度标记」，插件维护「暂停标记」，语义与生命周期互不相同。
- **三入口一致**：`/fenggu` 命令、`fenggu` 工具、Web 左栏菜单都走同一份实现。
- **可配置**：峰时窗口、节假日、时区、子代理/目标行为、tick 间隔全部可改，且改动下一轮 tick 即生效。
- **持久化**：标记、暂停记录、暂停标记写入 storage 的 KV 单元，重启后按当前阶段校正。
- **安全的 Web 集成**：侧栏菜单背后的路由要求进程内令牌，令牌只注入同源首页，不落盘、不写日志。

## 峰谷口径

默认配置**严格等于 DeepSeek 官方峰时**（<https://api-docs.deepseek.com/quick_start/pricing/>）：

| 项 | 官方表述 | 本插件默认值 |
| --- | --- | --- |
| 峰时 | UTC 01:00–04:00、06:00–10:00，周一至周五，排除中国法定节假日 | `Asia/Shanghai` 周一至周五 `09:00–12:00`、`14:00–18:00` |
| 谷时 | 其余时间（含周末、节假日整天） | 同上之外的全部时间 |
| 价差 | 谷价 = 峰价一半 | — |

`holidays` 默认值是国务院办公厅 2026-11-05《关于2027年部分节假日安排的通知》（国办发明电〔2026〕10号）逐日展开的 **29 天**：

- 元旦 2027-01-01 ~ 01-03（3 天）
- 春节 2027-02-05 ~ 02-13（9 天）
- 清明 2027-04-03 ~ 04-05（3 天）
- 劳动节 2027-05-01 ~ 05-05（5 天）
- 端午 2027-06-09（1 天）
- 中秋 2027-09-15（1 天）
- 国庆 2027-10-01 ~ 10-07（7 天）

**调休补班日**（2027-01-31、2027-02-14、2027-05-08、2027-09-26、2027-10-09）本就落在周末，按官方「周一至周五」的字面规则仍算谷时，本插件**不额外实现补班逻辑**。节假日表只覆盖 2027 年，跨年后请自行更新（插件不会因为节日表过期而报错，只是会把工作日都当作可能存在峰时）。

## 安装

插件通过 DeepSeek Harness 的插件管理器安装。三种方式任选其一：

### 1. 从本目录安装（开发 / 本地链接）

用 `plugin_manager` 工具把绝对路径作为安装目标：

```json
{ "action": "install_bundle", "target": "/path/to/dsh-plugin-fenggu" }
```

等价的手工方式：在 profile 的 `package.json` 里加

```json
{
  "dependencies": { "dsh-plugin-fenggu": "link:/path/to/dsh-plugin-fenggu" },
  "dsh": { "profile": { "bundles": ["...", "dsh-plugin-fenggu"] } }
}
```

然后让 DSH 重载 profile。本插件是纯 ESM、无构建步骤，因此 `link:` 安装不需要 `allowBuilds` 批准。

### 2. 从 GitHub 安装

```json
{ "action": "install_bundle", "target": "github:Lochad2006/dsh-plugin-fenggu" }
```

包内**没有** `build` / `prepare` 脚本，从 Git 安装时不会触发构建脚本审批（不需要 `allowBuilds`）。

### 3. 手动安装

打开 Web 界面 → **Plugins** → **Add plugin** → 选择本目录（或填 GitHub 地址）。装好后在插件列表里启用 `dsh-plugin-fenggu`。

### 卸载

用插件管理器的移除操作（`plugin_manager` 的 `remove_bundle`，或 Plugins 页面）。卸载会复位所有门闸，挂起中的消息会在原回合自行继续；`storages/fenggu.json` 里的三张表（`marks` / `paused` / `pause_marks`）不会被删除，重新安装后仍可读回。

## 用法

### 侧栏菜单

Web 界面里，左栏每个会话行右侧的「…」菜单（`ctx.contextMenus` 的 `session` 目标菜单）里多了一项**谷时调度**：

| 会话状态 | 菜单项 | 点击后 |
| --- | --- | --- |
| 未标记 | 「加入谷时调度」 | 标记该会话；峰时自动暂停（含子代理），谷时自动恢复 |
| 已标记 | 「移出谷时调度」 | 取消标记；峰时若有暂停记录会立即放行 |
| 已标记且峰时暂停中 | 「移出谷时调度（峰时暂停中）」 | 同上，并清除暂停标记与暂停记录 |
| Host 未响应 / 插件停用 | 「谷时调度不可用（Host 未响应）」 | 灰色不可点，提示插件在但会话侧不可用 |

- 菜单项 order 是 `500`，排在固定 / 重命名 / 分叉（100–300）之后、归档（600）之前。
- 点击不会打开或激活该会话：Host 只按 `sessionId` 读写标记，不触碰 Agent。
- 操作成功会弹一条 toast：「已加入谷时调度：峰时自动暂停，谷时自动恢复」或「已移出谷时调度」；失败时菜单框架显示「操作失败：请确认峰谷调度插件已启用」。
- 菜单文案跟随界面语言（中文 / English）；图标是 16×16 的半月，颜色继承菜单文本。

**生效方式**：

- **首次安装 / 升级插件**后，打开或**刷新页面**即可看到菜单项（Client 半体带 `dsh.client.immediately`，页面启动时会执行注册）。
- 插件重载（如 `plugin_manager` 的 `set_plugin`）后，已打开的页面通过 Client HMR 更新 bundle；**重载会轮换进程内令牌**，刷新页面才能拿到新令牌（未刷新时菜单项显示不可用）。
- 插件停用或 Host 断开时，菜单项显示「谷时调度不可用」，不会静默消失。

### 命令 `/fenggu`

| 输入 | 行为 |
| --- | --- |
| `/fenggu` | 切换**当前会话**的标记，并输出完整状态 |
| `/fenggu status` | 输出完整状态 |
| `/fenggu list` | 列出已标记会话 |
| `/fenggu mark [会话ID]` | 标记（省略 ID 表示当前会话） |
| `/fenggu unmark [会话ID]` | 取消标记（省略 ID 表示当前会话） |
| `/fenggu hold` | 手动强制峰时：立即暂停已标记且运行中的会话，并对被管理会话布上门闸（**进程内生效、不持久化**） |
| `/fenggu release` | 手动强制谷时：立即释放门闸、结算暂停记录，并用**手动释放专用文案**唤醒根会话（**进程内生效、不持久化**） |
| `/fenggu auto` | 清除手动覆盖，回到按真实时间判定（**进程内生效、不持久化**） |

三个手动动作只改**内存里的生效阶段**（`override`），不写 store；重启或卸载后自然回到自动判定。`status` 头部里的「当前 峰时/谷时」是**生效阶段**，而「下次自动切换」始终展示**真实时间**的下一次阶段切换，避免与手动覆盖混淆。

状态文本示例（`Asia/Shanghai`）：

```
峰谷调度：已启用 · 当前 谷时 · 下次自动切换 2026-12-10 09:00（峰时，约 14 小时 11 分钟后）
标记：2 个会话（session-3 运行中；session-7 空闲）
暂停标记：1 个会话（session-3）
本会话：已标记
```

### 工具 `fenggu`

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `action` | `status` / `mark` / `unmark` / `list` | 必填 |
| `session_id` | string | `mark`/`unmark`/`status` 的目标会话 ID；`list` 忽略；省略表示当前会话 |

返回 JSON（`ok`、`action`、`phase`、`enabled`、`dryRun`、`timeZone`、`nextBoundary`、`nextBoundaryLocal`、`nextPhase`、`marked[]`、`currentSession`、`currentMarked`、`currentManaged`、`paused`、`pauseMarked`、`waiting`、`changed`、`target`、`text`），模型侧只需读 `text` 即可。

**注意**：峰时对**正在运行**的会话执行 `mark` 会立即中止它当前的回合——如果这次调用是从那个会话发起的，发起调用的回合本身也会被中止，这是预期行为（`cancel({kind:'hook'}, {keepInbox:true})`，队列保留）。

## 设置界面

除了命令与配置文件，插件还在 Web 的 **Settings** 面板里注册了自己的设置页：

- **入口一**：Settings → 左侧导航「峰谷调度」（带半月图标）。
- **入口二**：Settings → **Plugins** → `dsh-plugin-fenggu` → 行 `fenggu` 的 **Configure**（Plugins 页不会在 bundle 卡片上直接渲染表单，Configure 会打开同一个设置页）。

设置页覆盖全部 9 个字段，并按用途分组：

| 分组 | 字段 |
| --- | --- |
| 调度 | `enabled`、`dryRun`、`pauseSubagents`、`pauseGoals`（开关） |
| 时间 | `timeZone`（IANA 时区）、`tickMs`（1000–3600000 毫秒） |
| 峰时窗口 | `peakWindows`：每条窗口可勾选 1 = 周一 … 7 = 周日，编辑 `HH:MM` 起止时间，增删窗口 |
| 节假日 | `holidays`：`YYYY-MM-DD` 列表，可增删 |
| 谷时恢复 | `resumePrompt`：谷时唤醒根会话时发送的提示词 |

**保存行为**：

- 保存只写入当前 profile 的 `cordis.patch.yml` **用户层**（`configForms.mutate` → Host `settings.mutate` → `configEditor.edit`）。
- 9 个字段全部是 volatile：保存成功后**下一轮 tick**（默认 20 秒内）或下一次 `pre-step` 立即生效，**不需要重启插件**。
- 只有发生变化的字段会提交；「恢复默认」对单个字段或全部字段发 `unset`，让该字段重新继承组合层默认值。
- 保存前做本地校验（时区、`tickMs` 范围、窗口时间与星期、日期真实存在、提示词非空），有错误时不会提交。
- 字段被用户覆盖过时，标签旁显示「已覆盖」徽标与「恢复默认」按钮。

**状态**：

- 当前 profile 的设置为只读时，所有输入禁用并提示只读；Host 不提供该配置命名空间时页面显示「不可用」。两者都不影响 `/fenggu` 命令与侧栏菜单。
- 在裁剪掉 `configForms` / Settings 的部署里，设置页不会出现，侧栏菜单与图标照常工作。

设置界面与 `/fenggu` 命令、手写 `cordis.patch.yml` 是**等价的**：三者最终都落到同一份 volatile 配置上；界面只是把用户层写入流程做成可视表单，界面优先（无需记忆字段名与格式）。

## 建议搭配 dsh-client-auto-continue 使用

峰谷调度负责「峰时停、谷时起」，但不负责**回合本身失败后的恢复**。建议同时安装 [`dsh-client-auto-continue`](https://github.com/HsiangNianian/dsh-auto-continue)：它在回合因网络错误、超时、max-tokens 或无可见输出而中断时自动续跑，与本插件互补。

两者可以安全共存：

- 本插件的峰时暂停产生 `turn/end: aborted(hook)`，`dsh-client-auto-continue` 不会把它当作可恢复中断，因此**不会在峰时唤醒被暂停的会话**；
- 它在峰时排入的续跑消息会被本插件的 `agent/pre-step` 门闸拦住，只在谷时执行；
- 谷时本插件检测到会话仍在门闸等待中时，会按该会话 inbox 里是否还有待处理消息决定是否补发唤醒：还有就不重复发送，没有了（说明放行的只是一个通知回合）才补一次，避免任务停在半路。

安装：

```bash
dsh plugin --profile web add dsh-client-auto-continue
```

也可以在 Web 的 **Settings → Plugins** 里安装。注意它的自主循环 `resumeCompletedTurns` 默认关闭；开启后正常完成的回合也会继续，这是独立于本插件的行为。

## 配置

除直接编辑 `cordis.patch.yml` 外，也可以在上文介绍的**设置界面**里修改这些字段。在 profile 的 `cordis.patch.yml` 里覆盖 `fenggu` 行的 `config`。所有字段都是 schemastery 的 `.volatile()` 字段：**改完不需要重启插件**，下一轮 tick（默认 20 秒内）或下一次 `pre-step` 就会用新值。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。停用时立即释放所有门闸、不再暂停或唤醒，但保留标记。 |
| `dryRun` | `false` | 演练模式：只记录「本应暂停/恢复什么」并写日志，不真正 `cancel` / `goal.pause` / `inject` / `followup`，也**不布门闸、不置暂停标记**。 |
| `timeZone` | `'Asia/Shanghai'` | 窗口与节假日的 IANA 时区。非法值回退为 `Asia/Shanghai`。 |
| `peakWindows` | 官方的两个工作日窗口 | 峰时窗口数组，元素为 `{ weekdays, start, end }`。`weekdays` 用 ISO 编号 1=周一 … 7=周日；`start`/`end` 是当日本地 `HH:MM`；区间为 `[start, end)`；`end < start` 表示**跨午夜并归属起始日**；同一天重叠的窗口自动合并；`end == start` 视为非法并被丢弃。 |
| `holidays` | 2027 官方 29 天 | 命中的**本地日期**整天没有峰时（跨午夜窗口按起始日判断）。非法项被忽略。 |
| `pauseSubagents` | `true` | 是否连子代理一起暂停：开启时，被标记会话的后代（沿 `session.header.parentSession`）也进入管理范围。 |
| `pauseGoals` | `true` | 峰时是否暂停会话上处于 `active` 的 goal，并在谷时用记录的 `{id, revision}` 恢复。 |
| `resumePrompt` | 见下 | 谷时唤醒根会话时发送的提示词。 |
| `tickMs` | `20000` | 峰谷对账间隔（毫秒），范围 1000–3600000。每轮重新读取。 |

默认 `resumePrompt`：

```
（峰谷调度）谷时已开始，峰时暂停已解除。请从中断处继续完成原任务；已完成的步骤不要重做，任务已无必要时简要说明即可。
```

示例：

```yaml
- insert:
    - id: fenggu
      name: 'dsh-plugin-fenggu'
      config:
        enabled: true
        timeZone: Asia/Shanghai
        peakWindows:
          - weekdays: [1, 2, 3, 4, 5]
            start: '09:00'
            end: '12:00'
          - weekdays: [1, 2, 3, 4, 5]
            start: '14:00'
            end: '18:00'
        holidays:
          - '2027-01-01'
        tickMs: 20000
```

## 两种标记

插件维护**两套互不相同的标记**：

| | 调度标记（`marks`） | 暂停标记（`pause_marks` 表） |
| --- | --- | --- |
| 谁设置 | 用户：`/fenggu mark` / `unmark`（或工具 `mark`/`unmark`） | 插件：峰时真正冻结会话时**自动**置位 |
| 作用 | 决定会话是否纳入峰谷调度 | 决定**谷时是否唤醒**该会话 |
| 何时置位 | 用户主动标记 | 峰时为一个**需要恢复**的会话登记/刷新 `paused` 记录（`hadRunning` 或 `hadQueued`）且非 `dryRun`；门闸等待中的会话、未管理会话不置位 |
| 何时撤销 | 用户 `unmark` | ① `turn/end` 且 `reason.kind === 'completed'`；② `turn/end` 且 `aborted` 的 `reason.reason.kind === 'user'`（用户点停止）；③ 用户 `unmark` 调度标记；④ 会话已不存在/归档（`session/not-found`）；⑤ 启动时 `markedAt` 早于 24 小时 |
| 手动设置 | 是 | **否**（不可手动置位；会随 `unmark` 一起清除） |

**唤醒规则**：谷时结算根会话的暂停记录时，只有**仍带暂停标记**、`(hadRunning || hadQueued)`、当前未运行且不在门闸等待集合里的根才会收到一次 `followup`；门闸等待集合里的根虽不走这条常规路径，但门闸放行后若 `agent.inbox.nextTurn` 为空（放行的只是一个通知回合）且暂停标记仍在，会补发一次 `followup`，仍有待处理消息时则不重复发送；没有暂停标记说明任务已完成或用户已停止，只删记录、不唤醒。这样避免唤醒已经完成任务的会话、也避免漏掉只被通知回合放行的会话。`turn/end` 的 `aborted(hook)`（插件自己的峰时暂停）、`parent`、`disposed`、`blocked`、`error` **不撤销**暂停标记，谷时仍会重试。`dryRun` 下不布门闸、不置暂停标记。

## 行为契约

1. **管理范围**：会话本身被标记，或（`pauseSubagents !== false` 时）沿父链能追到某个被标记的根。祖先链来自 `agent/created` 的同步记账与 `session.header.parentSession` 兜底，暂停根会话时再用 `subagents.listDescendants()` 与 `ctx.agents.list()` 交叉验证，并对环做过防护。
2. **峰时开始**（含插件启动时已在峰时）：对每个被标记的根枚举后代 → 对 `status === 'running'` 或队列非空的会话登记 `paused` 记录（`{sessionId, rootId, pausedAt, hadRunning, hadQueued, attempts, goal?}`）并 `agent.cancel({kind:'hook', reason:'fenggu:peak'}, {keepInbox:true})` → 为这些需要恢复的会话置位内存暂停标记（`state.pauseMarks`） → 暂停 `active` 的 goal → 向根 `agent.inject()` 一条中文说明（只入 next-step，不唤醒）。`dryRun` 时只记日志、不布门闸、不置暂停标记。队列是否非空取自真实的被动会话状态（`sessionController.state(request, signal)`，`signal` 是引擎的生命周期信号），不依赖 `agent.inbox` 回退。
3. **峰时期间**：`agent/pre-step` 对被管理的会话 `await` 一个「谷时门闸」，**绝不返回 reject 类型的结果**——reject 会让 loop 在 `turn/end` 时把刚认领的 inbox 消息静默丢弃。门闸在「谷时 / unmark 使其不再被管理 / 插件停用 / 插件卸载 / 用户中止」时释放；用户中止时把 `signal.reason` 抛回 loop，由 abort 路径 `returnClaims()` 把消息还回队列。
4. **谷时开始**（含启动时已在谷时）：先释放全部门闸并记下「本次仍在等待的会话集合 S」，再逐条结算 `paused` 记录：
   - 会话已不在管理范围 → 直接删记录；
   - 有 `goal` → `goals.resume(agent, {id, revision})`（revision 冲突时告警并丢弃 goal 字段，不影响唤醒）；
   - `sessionId ∈ S` → 门闸放行只保证被拦住的回合继续，不保证任务还能走下去。先读该会话的 `agent.inbox.nextTurn`：**非空**（还有用户/agent 消息会继续）→ 只删记录、**不发 followup**（避免重复回合）；**为空且仍带暂停标记** → 补发一次 `followup`（手动 `release` 触发时用 `MANUAL_RELEASE_PROMPT`，否则用 `resumePrompt`），因为放行的可能只是一个通知回合；为空但已无暂停标记 → 只删记录、不唤醒；
   - 只有**根会话**、且（`hadRunning` 或 `hadQueued`）、且当前未在运行、且**仍带暂停标记** → 发一次 `followup(resumePrompt)`；手动 `release` 触发的结算改用 `MANUAL_RELEASE_PROMPT`；**无暂停标记则不唤醒**（任务已完成/已撤销）；
   - 删记录。
5. **恢复失败兜底**：`resolveAgent()` 失败（会话无 cwd、agent 忙等）时**保留记录**并累计 `attempts`，在下一次 tick 或任意 `agent/created`（谷时）时重试；**前 10 次逐次告警，之后静默继续重试（记录不删）**。唯一例外是错误码 `session/not-found`（会话已删除/归档）：此时丢弃该条暂停记录与暂停标记（**保留调度 marks**）并记 info，不再无限重试。
6. **mark / unmark**：`mark` 幂等写 store，按**生效阶段**决定是否立即走暂停流程；`unmark` 删 store、释放该会话（及其已不再被管理的后代）的门闸、删除暂停标记；峰时若有暂停记录则立即 `followup` 放行并删记录。
7. **未标记会话**：`managed()` 恒 `false`，`pre-step` 立即 `next()`，不产生任何 `cancel` / `inject` / `followup`。
8. **持久化**：调度标记、暂停记录与暂停标记写入 `storage` 的 KV 单元（`name: 'fenggu'`, `version: 1`, 表 `marks` / `paused` / `pause_marks`；**unit version 保持 1**，缺表视为空，向后兼容），启动时加载。**加载后先丢弃 `pausedAt` 或 `markedAt` 早于 24 小时前的陈旧项**（内存与 store 同步删除，marks 不受影响），再按生效阶段校正：峰时重做暂停流程（幂等），谷时清理遗留记录并按上面规则恢复。没有可用 KV 后端时自动退化为内存态（重启丢失），并在日志里说明。
9. **手动阶段覆盖**：`/fenggu hold` / `release` / `auto` 只改进程内的生效阶段（`effectivePhase(now) = override ?? phaseAt(now, cfg)`），不写 store、不持久化，重启/卸载后回到自动判定。`tick()`、门闸、`pre-step`、`agent/created` 与 `status` 都按生效阶段判定；`enabled=false` 时手动动作只改覆盖值，不产生任何 `cancel` / `followup`。
10. **暂停标记生命周期**：`session/event` 的 `turn/end` 里 `completed` 或 `aborted(user)` 会撤销暂停标记并删除对应 paused 记录；插件自己的 `aborted(hook)`、`parent`、`disposed`、`blocked`、`error` 不撤销（谷时继续重试）。该监听是 fire-and-forget 且全程 try/catch，绝不影响会话本身。状态文本与工具返回都会显示暂停标记数量（`暂停标记：N 个会话` / `pauseMarked`）。

## 安全

### 令牌注入与鉴权

浏览器 bundle 只通过两个同源 JSON 路由读写状态（Host 不依赖 typert / Remote 产物）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/fenggu/state?sessionId=<id>` | 返回该会话的菜单状态（`marked` / `managed` / `pauseMarked` / `phase` / `enabled` / `dryRun` / `nextLocal` / `text`） |
| `POST` | `/fenggu/mark` | body `{"sessionId":"<id>","marked":true\|false}`；`true` 调 `mark`、`false` 调 `unmark`，返回同一份状态 |

两条路由都以 `auth: 'anonymous'` 注册在 `webServer` 上，**认证由插件自己的进程内令牌完成**：

- 插件激活时生成一个 `randomUUID()` 令牌，**不落盘、不写日志、不进配置**；
- 通过 `webServer.tapIndex()` 只把令牌注入**首页 HTML**（`window.__DSH_FENGGU__={"token":"…"}`），因此只有同源页面里的浏览器 bundle 拿得到；
- 路由要求请求头 `x-fenggu-token: <当前令牌>`，**缺失或不匹配一律 403**；
- **`x-fenggu-client: 1` 不是凭据**：它是公开常量，任何客户端都能伪造，只保留作诊断标识；
- 令牌随插件重载 / 进程重启轮换；旧页面未刷新时拿旧令牌会得到 403，菜单项显示「谷时调度不可用（Host 未响应）」，刷新页面即可恢复；
- Desktop（`file://` 页面）没有 Host 注入，客户端读不到令牌，直接隐藏菜单项（不显示一个注定失败的项）。

其余防护：

1. 若带 `sec-fetch-site`，其值必须是 `same-origin` / `none` / `same-site`，否则 **403**；
2. 每个路由只接受自己的方法（state 只 GET、mark 只 POST），否则 **405**（带 `allow`）；
3. POST 只接受 `application/json`（含 `+json`），否则 **415**；body 上限 4096 字节，超限 **413**；
4. 响应统一 `content-type: application/json; charset=utf-8` 与 `cache-control: no-store`；
5. 未知路径 **404**；handler 内任何异常都被捕获并返回 **500 JSON**，绝不冒泡到 webserver；
6. `sessionId` 必须是非空字符串，否则 **400**。

自测示例（`<base>` 换成实际 Web 地址，默认 `http://127.0.0.1:3080`）。令牌从首页 HTML 的 `window.__DSH_FENGGU__` 读取；首次取首页需要 DSH 启动日志里的 launch token：

```bash
# 1) 取首页 HTML 并提取注入令牌（复用 cookie，跟着 303 重定向走）
curl -s -L -c /tmp/fenggu.jar -b /tmp/fenggu.jar \
  '<base>/?token=<launch-token>' > /tmp/fenggu-home.html
FENGGU_TOKEN=$(grep -o 'window.__DSH_FENGGU__={"token":"[^"]*"' /tmp/fenggu-home.html | sed 's/.*"token":"//; s/"$//')

# 2) 带上令牌读状态
curl -s -H "x-fenggu-token: $FENGGU_TOKEN" '<base>/fenggu/state?sessionId=session-nonexistent'

# 3) 标记 / 取消标记
curl -s -X POST -H "x-fenggu-token: $FENGGU_TOKEN" -H 'content-type: application/json' \
  -d '{"sessionId":"session-nonexistent","marked":true}' '<base>/fenggu/mark'
# → {"ok":true,"sessionId":"session-nonexistent","marked":true,...}
curl -s -X POST -H "x-fenggu-token: $FENGGU_TOKEN" -H 'content-type: application/json' \
  -d '{"sessionId":"session-nonexistent","marked":false}' '<base>/fenggu/mark'
# → {"ok":true,"sessionId":"session-nonexistent","marked":false,...}

# 4) 不带令牌 / 只带 x-fenggu-client → 403
curl -s -o /dev/null -w '%{http_code}\n' '<base>/fenggu/state?sessionId=session-nonexistent'
curl -s -o /dev/null -w '%{http_code}\n' -H 'x-fenggu-client: 1' '<base>/fenggu/state?sessionId=session-nonexistent'
```

`webServer` 服务不可用时（非 Web profile，如 CLI / Electron）插件跳过路由注册并写一条 info 日志，`/fenggu` 命令与 `fenggu` 工具不受影响。

> **注册非幂等**：`registerFengguRoutes()` 每次调用都会注册两条 exact 路由；webserver 对同一路径的第二次注册会抛 duplicate 错误，本插件不吞掉它。插件卸载时返回的 disposer 会撤销本次注册的全部路由，之后可以重新注册。

**漏洞报告**见 [SECURITY.md](SECURITY.md)；**不要在 issue 里贴任何 token 或会话内容**。

## 架构

```
index.js        Host 入口：Config、服务取用、pre-step 门闸、agent/created|disposed、
                session/event(turn/end) 撤销暂停标记、命令与工具注册、定时器链、
                KV 存储（marks/paused/pause_marks）、Web 路由注册、tapIndex 注入首页令牌、卸载清理
client.js       Web Client 半体：locale（zh/en）、半月图标、session 目标菜单项、
                打开菜单时读 GET /fenggu/state、点击时 POST /fenggu/mark
lib/web.js      菜单路由：令牌鉴权纯函数（authorizeFengguRequest）、首页令牌注入（injectToken）、query/body 校验、
                状态投影（buildMenuState）、两个 handler 与注册/撤销
lib/core.js     纯函数：IANA 本地时间字段、窗口解析/合并、phaseAt、nextBoundary（下一次阶段切换，秒级）、格式化
lib/engine.js   状态机：门闸、暂停、暂停标记（内存 state.pauseMarks）、恢复（幂等 settle）、重试、mark/unmark/命令动作
lib/render.js   状态文本与工具 JSON 渲染（只依赖 core）
```

- `index.js` 通过注入的宿主适配器驱动 `engine`，引擎本身**不 import 任何 DSH 包**，因此可以脱离宿主单测。
- `client.js` 是手写的浏览器 bundle（`window.__ModuleLoader__.load` + `React.createElement`），只 `require('react')`，不 import 任何 Harness Client 包；由 `@deepseek-ai/dsh-client-modules` 按 `package.json` 的 `dsh.client` 声明直接提供，无构建步骤。
- `lib/web.js` 的鉴权与解析都是纯函数，handler 只依赖注入的 `engine` 与 `webServer` 服务；`webServer` 缺失时跳过注册。
- 插件**不声明 `dependencies`**：`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery` 在运行时从 **DSH 安装目录**解析（`process.argv[1]` 的 `bin.js` → `.pnpm/node_modules` 扁平 store），解析不到时退化为内置实现（工具定义改为手写 JSON Schema、user 消息改为等价的内置构造器），插件仍然可用。
- 定时器是一条 `ctx.timeout` 链：每轮结束才排下一轮，并且每轮重新读 `tickMs`；插件卸载时先停链、再 `engine.dispose()`（复位所有门闸），之后不会再有 `cancel` / `followup`。

## 开发与测试

要求 Node.js 20+（CI 覆盖 20 与 22），无第三方依赖、无构建步骤：

```bash
node --test
```

- `test/core.test.js`：官方峰谷边界（`01:30Z/04:00Z/05:59Z/06:00Z/10:00Z`、周六）、2027 元旦与春节的整日谷时与下一次阶段切换、自定义时区与跨午夜窗口（含夏令时缺口）、非法窗口/节假日/时区不崩、窗口重叠合并、`end == start` 丢弃、**重叠/相邻窗口的接缝不算切换点**（`22:00–02:00 + 00:30–05:00 → 周二 05:00`；`09:00–12:00 + 12:00–14:00 → 14:00`）、格式化与相对时间。
- `test/engine.test.js`：峰时根 + 2 个后代全部 `cancel({kind:'hook'},{keepInbox:true})`、未标记会话 0 副作用、门闸未决/释放/`null`、谷时恰好一次 followup 且只发根、门闸放行后按 inbox 决定是否补发唤醒（为空→补一次、有待处理消息→不重复、暂停标记已撤销→不唤醒）、unmark 立即放行、`enabled=false`、`dryRun=true`（含**不布门闸、不置暂停标记**）、持久化读回、同区间重复 tick 幂等、`resolveAgent` 先失败后成功、告警阈值降噪、goal revision 冲突、`agent/created` 谷时补恢复（含**手动 release 文案**）、`agent/disposed` 释放真实门闸、祖先链成环、命令入口、`dispose` 后无副作用、状态读取传入 AbortSignal 且正常路径无告警、陈旧记录 24h 丢弃、`status` 的 `session_id`、`session/not-found` 丢弃记录与暂停标记、`hadQueued` 唤醒、手动 hold/release/auto、**`mark` 双向使用生效阶段**、**`unmark` + hadQueued**、**暂停标记置位/唤醒/撤销（completed、aborted(user)、aborted(hook) 等）**、**暂停标记 stale 与重启往返**。
- `test/index.test.js`：`waitForGate` 的正常放行、已中止立即抛出 `signal.reason`、以及「检查之后/监听生效之前中止」的竞态；`parseCommandInput` 对 hold/release/auto/status/mark/unmark/list/非法参数/默认 toggle 的解析；`buildToolValue` 的 `pauseMarked` 计数。
- `test/web.test.js`：`authorizeFengguRequest`（缺令牌 / 错令牌 / 只带 `x-fenggu-client` / Host 无令牌 / `sec-fetch-site` 三种允许值与 cross-site / 方法 405 + `allow` / 未知路径 404 / 鉴权先于方法）、`injectToken`（`</head>` 前注入 / 大小写与空白 / 恶意令牌转义 / 无 head 时回退 / 不重复注入 / 非字符串不抛）、`readHeaderValue`（普通对象、数组、`Headers`）、`isJsonContentType`、`parseStateQuery`、`parseMarkPayload`、`readJsonBody`（正常 / 413 / 流错误）、`buildMenuState`、两个 handler 的 200/400/403/405/413/415/500 全链路、`registerFengguRoutes` 的注册/撤销/失败回滚/**重复注册抛 duplicate 且首轮路由仍可用**。
- `test/client.test.js`：在 Node 里模拟 `window.__ModuleLoader__` 与最小 Cordis 上下文，验证 bundle id、`inject`、zh/en 字典、半月图标、`session` 目标的 order 500 菜单项，以及 `resolve`（未标记 / 已标记+暂停中 / 非 2xx / 非法 JSON / 缺 sessionId / **读不到注入令牌与 `window` 不存在时隐藏菜单项**）、`run`（POST 载荷、`x-fenggu-token` 头、toast、失败抛错）、**卸载后 locale/图标/菜单全部撤销**、**静态约束（不写 DOM、只 require react）**。
- `test/storage.test.js`：descriptor 的每个表名都匹配 `UNIT_NAME_RE`；**真实 JSON 后端集成**——从 DSH 安装目录解析 `@deepseek-ai/dsh-storage-json`，在 `mkdtemp` 临时目录用插件 descriptor `open`，`putRecord('marks', …)` / `putRecord('pause_marks', …)` / `loadAll` / 关闭后重开往返，并对照旧的非法表名仍被拒绝。解析不到真实后端时显式 skip 并打印原因。

测试不依赖真实时钟：`now` 由 fake host 注入。代码风格约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档

- [docs/DETAIL.zh.md](docs/DETAIL.zh.md)（插件详情页，中文）
- [docs/DETAIL.md](docs/DETAIL.md)（插件详情页，英文）
- [CHANGELOG.md](CHANGELOG.md)

## 已知限制

1. **谷时只唤醒根会话，不单独唤醒子代理。** 父代理的子代理工具调用在峰时已被中止，单独唤醒子代理会把结果回给一个已经停下的父代理，产生孤儿结果。因此子代理的暂停记录只做 goal 恢复与记录清理，不单独 `followup`。
2. **峰时发来的新消息会挂起到谷时，但不会丢。** 消息在 `pre-step` 被门闸挡住（claim 未提交），谷时门闸释放后同一条消息继续进入步骤；用户中止则走 abort 路径归还队列。
3. **峰时对正在运行的会话 `mark` 会立即中止它当前的回合**，包括发起这次 `mark` 的回合（预期行为，见上文）。
4. **调休补班日按官方「周一至周五」字面规则算谷时**，不实现补班逻辑。
5. **节假日表只到 2027**，且只对默认时区口径维护；换时区后请自行核对节假日。
6. **谷时恢复失败会保留记录并继续重试**（由 tick 或会话重新激活触发）：前 10 次逐次告警，之后静默继续重试（记录不删）；会话已不存在/归档（`session/not-found`）时直接丢弃该条记录。
7. **只对会话做暂停，不改模型路由。** 插件不会替你把请求切到别的模型或 provider。
8. **`dryRun` 下不会真的暂停**：峰时仍会写暂停记录并输出状态，但不会 `cancel` / `goal.pause` / `inject`，**也不会布门闸、不会置暂停标记**，谷时也不会 `followup`。
9. **侧栏菜单只在 Web 界面存在**：CLI 与 Desktop 没有左栏会话行，请用 `/fenggu` 命令或 `fenggu` 工具；Host 未提供 `webServer`（非 Web profile）时路由不注册。Desktop 的 `file://` 页面也没有首页令牌注入，客户端读不到令牌时会**隐藏**菜单项（避免显示一个注定 403 的项）。
10. **菜单只操作标记，不激活会话**：点击不会打开、切换或唤醒该会话；峰时标记运行中的会话仍会立即中止其当前回合（与命令/工具一致）。

## 贡献

欢迎提 issue 与 PR，请先读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## License

[MIT](LICENSE) © 2026 Lochad2006
