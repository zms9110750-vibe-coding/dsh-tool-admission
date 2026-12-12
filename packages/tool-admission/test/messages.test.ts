import { test } from 'node:test'
import assert from 'node:assert/strict'
import { joinMessages, renderMessage } from '../src/host/messages.js'

test('占位替换：{tool} 与 {config} 都换成实际值', () => {
  assert.equal(
    renderMessage('{config} 不给 {tool}', { tool: 'bash', config: '全局' }),
    '全局 不给 bash',
  )
})

test('未知占位原样保留', () => {
  assert.equal(
    renderMessage('{tool} / {space} / {config} / {Group}', { tool: 'bash', config: '全局' }),
    'bash / {space} / 全局 / {Group}',
  )
})

test('同一占位多次出现全部替换', () => {
  assert.equal(
    renderMessage('{config} 收回 {tool}：{tool} 现在不可用，{config} 说的', {
      tool: 'write',
      config: '任务板',
    }),
    '任务板 收回 write：write 现在不可用，任务板 说的',
  )
})

test('没有占位时原样返回', () => {
  assert.equal(renderMessage('本会话不能使用该工具。', { tool: 'bash', config: '全局' }), '本会话不能使用该工具。')
})

test('多段拼接：顺序与责任链一致，两段之间两个换行，每段标明配置', () => {
  const text = joinMessages(
    [
      { config: '全局', message: '甲：{tool}' },
      { config: '全局/读写', message: '乙：{config}' },
    ],
    'bash',
    '兜底',
  )
  assert.equal(
    text,
    '配置「全局」：\n甲：bash\n\n配置「全局/读写」：\n乙：全局/读写',
  )
  assert.ok(text.includes('\n\n'), '段落之间必须是两个换行')
  assert.ok(!text.includes('\n\n\n'), '不得多出空行')
})

test('配置没写话术用兜底；空串与纯空白同样算没写', () => {
  const text = joinMessages(
    [
      { config: '甲' },
      { config: '乙', message: '   ' },
      { config: '丙', message: '丙自己的话' },
    ],
    'bash',
    '兜底：{config} 不给 {tool}',
  )
  assert.equal(
    text,
    '配置「甲」：\n兜底：甲 不给 bash\n\n配置「乙」：\n兜底：乙 不给 bash\n\n配置「丙」：\n丙自己的话',
  )
})

test('空责任链返回空串：没人拦就没有话术', () => {
  assert.equal(joinMessages([], 'bash', '兜底'), '')
})
