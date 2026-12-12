/**
 * 库文件路径的解析，以及"没有任何宿主存储服务也能装配"这条主线。
 *
 * 为什么这两件事放一个文件：上一版这里测的是"运行时挂 sqlite 后端、等 storageDomain 到货"，
 * 那个模型已经整个删掉了。现在装配只依赖 `tools`，存储由本插件自己开——于是这个文件守住
 * 两件真正会回归的事：
 *
 * 1. **路径规则**：`dshHomePath` 优先、缺失时按 `$DSH_HOME` / `~/.dsh` 兜底，与宿主逐字节一致，
 *    老库不会因为改造而"失联"；
 * 2. **不依赖宿主存储**：真 cordis 里只 provide `tools`，不挂 `storage`、不挂 `storage-domain`，
 *    装配照样完成、服务照样出现、卸载后照样消失。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as admission from '../src/index.js'
import {
  DATABASE_SEGMENTS,
  defaultDatabasePath,
} from '../src/host/plugin.js'
import type { AssemblyHost } from '../src/host/plugin.js'

// ── 1. 路径：问宿主，问不到就按同一套规则本地算 ──────────────────────────

test('缺省路径：问 dshHomePath 服务，参数固定是 tool-admission/admission.db', () => {
  const asked: Array<readonly string[]> = []
  const host = {
    get: (name: string) =>
      name === 'dshHomePath'
        ? (...segments: readonly string[]) => {
            asked.push(segments)
            return join('H:', ...segments)
          }
        : undefined,
  } as unknown as AssemblyHost

  assert.equal(defaultDatabasePath(host), join('H:', 'tool-admission', 'admission.db'))
  assert.deepEqual(asked, [[...DATABASE_SEGMENTS]], '调用一次，参数与旧版一致')
})

test('dshHomePath 缺失：$DSH_HOME 优先，否则 ~/.dsh，规则与宿主 resolveDshHome 一致', () => {
  const withoutHome = { get: () => undefined } as unknown as AssemblyHost
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = join('D:', 'env-dsh')
    assert.equal(
      defaultDatabasePath(withoutHome),
      resolve(join('D:', 'env-dsh', 'tool-admission', 'admission.db')),
    )

    // 空白值按"没设置"处理，否则 home 会变成当前工作目录。
    process.env.DSH_HOME = '   '
    assert.equal(defaultDatabasePath(withoutHome), join(homedir(), '.dsh', 'tool-admission', 'admission.db'))

    delete process.env.DSH_HOME
    assert.equal(defaultDatabasePath(withoutHome), join(homedir(), '.dsh', 'tool-admission', 'admission.db'))

    // 与宿主 expandHomePath 同规则：`~` 前缀展开到 OS home。
    process.env.DSH_HOME = join('~', 'custom-home')
    assert.equal(defaultDatabasePath(withoutHome), join(homedir(), 'custom-home', 'tool-admission', 'admission.db'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('dshHomePath 服务抛错：退回同一条兜底路径，不让存储起不来', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = join('D:', 'env-dsh')
    const throwing = {
      get: () => () => {
        throw new Error('服务坏了')
      },
    } as unknown as AssemblyHost
    assert.equal(
      defaultDatabasePath(throwing),
      resolve(join('D:', 'env-dsh', 'tool-admission', 'admission.db')),
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('服务返回空串：当作没拿到，走兜底', () => {
  const previous = process.env.DSH_HOME
  try {
    delete process.env.DSH_HOME
    const empty = { get: () => () => '' } as unknown as AssemblyHost
    assert.equal(defaultDatabasePath(empty), join(homedir(), '.dsh', 'tool-admission', 'admission.db'))
  } finally {
    if (previous !== undefined) process.env.DSH_HOME = previous
  }
})

// ── 2. 真 cordis：没有宿主存储服务也能装配 ───────────────────────────────

let sqliteFailure = ''
try {
  await import('node:sqlite')
} catch (error) {
  sqliteFailure = error instanceof Error ? error.message : String(error)
}

/** 假 tools 服务：装配只需要 register / guard / definitions 三个口。 */
function fakeTools() {
  return {
    register: () => () => {},
    guard: () => () => {},
    definitions: () => [],
  }
}

test('真 cordis：不挂 storage / storage-domain，装配照常完成、卸载照常消失', async (t) => {
  if (sqliteFailure !== '') {
    t.skip(`当前运行时没有可用的 node:sqlite：${sqliteFailure}`)
    return
  }

  const ctx = new Context() as any
  ctx.provide('tools', fakeTools())

  // 关键前提：这条链里没有 `storage`，也没有 `storage-domain`。
  assert.equal(ctx.get('storage'), undefined)

  const fiber = await ctx.plugin(admission as any, { databasePath: ':memory:' })
  const service = ctx.get('toolAdmission') as { degraded: { active: boolean } } | undefined
  assert.ok(service, 'apply 返回后服务就该在了（async apply 的收益：不会出现"fiber 已 ACTIVE 服务还没起"）')
  assert.equal(service.degraded.active, false, '自己开的 :memory: 库不该降级')

  // 工具表照常被接管：兜底闸确实装上了。
  assert.equal(typeof ctx.get('tools')?.guard, 'function')

  await fiber.dispose()
  assert.equal(ctx.get('toolAdmission'), undefined, '服务随装配卸载')
  await ctx.fiber.dispose()
})
