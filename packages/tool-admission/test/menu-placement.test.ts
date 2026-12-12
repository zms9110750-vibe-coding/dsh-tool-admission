/**
 * 菜单落点：`placeMenu()` 的纯函数契约。
 *
 * 守的是设计稿的三条对齐 + 新的"按内容量宽、上限取可用空间"：
 * - 向左展开：右边缘贴开关左边缘、底边贴开关底边、宽度不越过对话列左边缘；
 * - 左侧不足 160：改向上，右边缘贴开关右边缘、底边贴开关顶边，且宽度不越出视口。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MENU_EDGE_GAP, MENU_MIN_LEFT_ROOM, placeMenu } from '../src/client/menu-placement.js'
import type { MenuRect, MenuViewport } from '../src/client/menu-placement.js'

const rect = (left: number, top: number, width = 40, height = 40): MenuRect => ({
  left,
  right: left + width,
  top,
  bottom: top + height,
})

const viewport: MenuViewport = { width: 1600, height: 1000 }

test('1600×1000：向左展开，三条对齐都按设计稿', () => {
  // 设计稿参考：卡片 x=498 底边 607，开关 x=452 y=567，对话列左边缘 280。
  const button = rect(452, 567)
  const placement = placeMenu(button, 280, viewport)

  assert.equal(placement.mode, 'left')
  assert.equal(placement.right, 1600 - 452, '菜单右边缘 = 开关左边缘')
  assert.equal(placement.bottom, 1000 - 607, '菜单底边 = 开关底边')
  assert.equal(placement.maxWidth, 452 - 280 - MENU_EDGE_GAP, '宽度上限 = 开关左 - 列左 - 8')
  assert.ok(placement.maxWidth >= MENU_MIN_LEFT_ROOM)
})

test('向左展开时宽度是上限、不是固定值：可用空间随开关位置变化', () => {
  const near = placeMenu(rect(452, 567), 280, viewport).maxWidth
  const far = placeMenu(rect(700, 567), 280, viewport).maxWidth
  assert.equal(far - near, 700 - 452)
})

test('左侧不足 160：向上展开，右对齐开关右边缘、底边贴开关顶边', () => {
  const button = rect(375, 567)
  const viewport1200: MenuViewport = { width: 1200, height: 1000 }
  const placement = placeMenu(button, 280, viewport1200)

  assert.equal(placement.mode, 'up')
  assert.equal(placement.right, 1200 - 415, '菜单右边缘 = 开关右边缘')
  assert.equal(placement.bottom, 1000 - 567, '菜单底边 = 开关顶边')
  // 向上展开是右锚左长：上限不能超过「视口左 → 开关右」，否则长名字会冲出左边。
  assert.equal(placement.maxWidth, 415 - MENU_EDGE_GAP)
  assert.ok(placement.maxWidth <= 415 - MENU_EDGE_GAP)
})

test('160 是"向左"的闭区间下限', () => {
  // 列左 280，left=448 → 448-280-8 = 160，仍向左。
  assert.equal(placeMenu(rect(448, 567), 280, viewport).mode, 'left')
  // left=447 → 159，改向上。
  assert.equal(placeMenu(rect(447, 567), 280, viewport).mode, 'up')
})

test('拿不到对话列（0）时仍按向左展开，宽度不越过视口左边', () => {
  const placement = placeMenu(rect(452, 567), 0, viewport)
  assert.equal(placement.mode, 'left')
  assert.equal(placement.maxWidth, 452 - MENU_EDGE_GAP)
})

test('极端位置不产出负宽度', () => {
  const placement = placeMenu(rect(4, 10), 0, viewport)
  assert.ok(placement.maxWidth >= 0)
  const tiny: MenuViewport = { width: 100, height: 100 }
  assert.ok(placeMenu(rect(4, 10), 0, tiny).maxWidth >= 0)
})
