/**
 * 存储描述符与真实 JSON 后端的集成测试。
 *
 * 背景：0.1.3 的 `STORAGE_DESCRIPTOR.tables` 里有一张 `pauseMarks` 表，表名含
 * 大写 `M`，不匹配 `@deepseek-ai/dsh-storage` 的 `UNIT_NAME_RE`
 * （`/^[a-z][a-z0-9_]*$/`）。真实 JSON 后端在 `kv.open` 时逐表校验并抛
 * `malformed-medium: invalid table name`，导致整个 KV 单元打不开、插件静默退化为
 * 内存态；fake store 不校验表名，所以单元测试全绿也没有暴露它。
 *
 * 本文件分两层：
 * 1. 纯单元断言：descriptor 的**每个**表名都匹配 `UNIT_NAME_RE`；
 * 2. 真实后端集成：从 DSH 安装目录解析 `@deepseek-ai/dsh-storage-json`，在
 *    `mkdtemp` 临时目录里用与插件**完全相同**的 descriptor `open`，并完成
 *    `putRecord` / `loadAll` / 关闭后重开 / 清理临时目录的往返。
 *
 * 解析不到真实后端（例如未安装 DSH 的环境）时显式 skip 并打印原因，绝不静默通过。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { STORAGE_DESCRIPTOR } from '../index.js'

/** 与 `@deepseek-ai/dsh-storage` 的 `UNIT_NAME_RE` 完全一致。 */
const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/u

/**
 * 列出解析宿主模块的候选锚点，按可靠性排序：
 * 1. DSH 安装目录（真实 DSH 进程与验收环境都提供）；
 * 2. profile 目录；
 * 3. DSH 家目录；
 * 4. 当前工作目录（插件目录在 DSH 里通过扁平 store 可解析）；
 * 5. 测试文件自身目录。
 * @returns {string[]} 供 `createRequire` 使用的锚点路径。
 */
function resolutionAnchors() {
  const anchors = []
  const env = process.env ?? {}
  for (const key of ['DSH_INSTALL_DIR', 'DSH_PROFILE_DIR', 'DSH_HOME']) {
    const dir = env[key]
    if (typeof dir === 'string' && dir.length > 0) anchors.push(path.join(dir, '.fenggu-storage-anchor.cjs'))
  }
  anchors.push(path.join(process.cwd(), '.fenggu-storage-anchor.cjs'))
  try {
    anchors.push(path.join(path.dirname(new URL(import.meta.url).pathname), '.fenggu-storage-anchor.cjs'))
  } catch {
    /* 非 file: URL 时忽略。 */
  }
  return anchors
}

/**
 * 从 DSH 安装目录解析真实 JSON 后端。
 * @returns {object | undefined} `@deepseek-ai/dsh-storage-json` 模块；解析不到时 `undefined`。
 */
function loadStorageJson() {
  for (const anchor of resolutionAnchors()) {
    try {
      const module = createRequire(anchor)('@deepseek-ai/dsh-storage-json')
      if (typeof module?.JsonStorageBackend === 'function') return module
    } catch {
      /* 换下一个锚点。 */
    }
  }
  return undefined
}

/** 真实 JSON 后端模块；解析不到时为 `undefined`。 */
const storageJson = loadStorageJson()

test('STORAGE_DESCRIPTOR：每个表名都匹配 /^[a-z][a-z0-9_]*$/（真实后端不接受大写）', () => {
  assert.equal(STORAGE_DESCRIPTOR.name, 'fenggu')
  assert.equal(STORAGE_DESCRIPTOR.version, 1)
  assert.equal(STORAGE_DESCRIPTOR.layout, 'single')
  assert.equal(STORAGE_DESCRIPTOR.hasGlobal, false)
  assert.deepEqual([...STORAGE_DESCRIPTOR.tables].sort(), ['marks', 'pause_marks', 'paused'])
  for (const table of STORAGE_DESCRIPTOR.tables) {
    assert.match(table, UNIT_NAME_RE, `表名 ${JSON.stringify(table)} 必须是合法的 KV 表名`)
  }
  assert.equal(
    STORAGE_DESCRIPTOR.tables.some((table) => table.includes('pauseMarks')),
    false,
    '存储表名里不得再出现 pauseMarks（内存结构名 state.pauseMarks 不受影响）',
  )
})

test('真实 JSON 后端：插件 descriptor 可 open，marks / pause_marks 读写与磁盘往返', async (t) => {
  if (storageJson === undefined) {
    const reason = '解析不到 @deepseek-ai/dsh-storage-json（需在已安装 DSH 的环境里运行）'
    console.error(`[storage.test] SKIP：${reason}`)
    t.skip(reason)
    return
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'fenggu-storage-'))
  const descriptor = { ...STORAGE_DESCRIPTOR, tables: [...STORAGE_DESCRIPTOR.tables] }
  let backend
  let reopenedBackend
  try {
    backend = new storageJson.JsonStorageBackend(dir)

    // 与插件相同的 descriptor：open 不得抛（0.1.3 在这里因 pauseMarks 抛 malformed-medium）。
    const unit = await backend.kv.open(descriptor)

    const mark = { sessionId: 'session-a', markedAt: 1_700_000_000_000 }
    const pauseMark = { sessionId: 'session-a', rootId: 'session-a', markedAt: 1_700_000_000_001 }
    await unit.putRecord('marks', 'session-a', mark)
    await unit.putRecord('pause_marks', 'session-a', pauseMark)

    const loaded = await unit.loadAll()
    assert.deepEqual(loaded.tables.marks['session-a'], mark)
    assert.deepEqual(loaded.tables.pause_marks['session-a'], pauseMark)
    assert.deepEqual(loaded.tables.paused, {})
    await unit.close()

    // 磁盘往返：新 backend 重新打开同一目录，数据必须还在。
    reopenedBackend = new storageJson.JsonStorageBackend(dir)
    const reopened = await reopenedBackend.kv.open(descriptor)
    const reloaded = await reopened.loadAll()
    assert.deepEqual(reloaded.tables.marks['session-a'], mark)
    assert.deepEqual(reloaded.tables.pause_marks['session-a'], pauseMark)
    await reopened.close()

    // 文件内容里确实只有合法表名（序列化后的 tables 键）。
    const text = await readFile(path.join(dir, 'fenggu.json'), 'utf8')
    const document = JSON.parse(text)
    assert.deepEqual(Object.keys(document.tables).sort(), ['marks', 'pause_marks', 'paused'])
    assert.equal(text.includes('"pauseMarks"'), false)

    // 对照：旧的非法表名仍会被真实后端拒绝，证明 0.1.3 的失败原因成立。
    await assert.rejects(
      () => backend.kv.open({ ...descriptor, name: 'fenggu_legacy', tables: [...descriptor.tables, 'pauseMarks'] }),
      /invalid table name 'pauseMarks'/u,
    )
  } finally {
    await backend?.close()
    await reopenedBackend?.close()
    await rm(dir, { recursive: true, force: true })
  }
})
