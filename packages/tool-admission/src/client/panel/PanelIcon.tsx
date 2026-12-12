/**
 * 侧栏入口图标。
 *
 * 面板列表的每个 id 对应一个主面板 key；这里只画图标，尺寸与选中态由 sidebar 给。
 * 图标是自己画的盾 + 勾（"准入"），不依赖宿主的任何图形包。
 */

import * as React from 'react'

interface PanelIconProps {
  readonly size?: number
  readonly active?: boolean
}

export function PanelIcon(props: PanelIconProps): unknown {
  const size = props.size ?? 16
  return React.createElement('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': true,
    style: { display: 'block' },
  },
  React.createElement('path', {
    d: 'M8 1.7 12.9 3.4v4.1c0 3-2 5.2-4.9 6.3-2.9-1.1-4.9-3.3-4.9-6.3V3.4L8 1.7Z',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinejoin: 'round',
    opacity: props.active === false ? 0.8 : 1,
  }),
  React.createElement('path', {
    d: 'm5.7 7.6 1.6 1.6 3.1-3.1',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  }),
  )
}
