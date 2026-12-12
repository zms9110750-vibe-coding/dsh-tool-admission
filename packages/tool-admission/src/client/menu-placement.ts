/**
 * 菜单的落点与可用宽度：纯函数，不碰 DOM，方便 `node --test` 直接断言。
 *
 * 菜单是 `position: fixed` 且 portal 到 `document.body`，所以这里全部用**视口坐标**：
 * `right`/`bottom` 是"距视口右边/底边的距离"，菜单宽度本身由 CSS 的
 * `max-content` 决定（内容多宽就多宽），这里只给**上限**，不给像素宽度。
 *
 * 两种展开方式：
 * - `left`：默认，菜单在开关左侧，右边缘贴开关左边缘、底边贴开关底边；
 * - `up`：左侧可用宽度不足 `MENU_MIN_LEFT_ROOM` 时，菜单在开关上方，右边缘贴
 *   开关右边缘、底边贴开关顶边（设计稿的窄窗降级）。
 */

/** 左侧可用宽度小于它就不再向左展开，改向上。 */
export const MENU_MIN_LEFT_ROOM = 160

/** 菜单与它贴着的边界之间留的空隙。 */
export const MENU_EDGE_GAP = 8

/** 只取用到的矩形字段；`DOMRect` 天然满足。 */
export interface MenuRect {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

/** 视口尺寸；传 `document.documentElement.clientWidth/clientHeight`。 */
export interface MenuViewport {
  readonly width: number
  readonly height: number
}

/** 菜单的落点。 */
export interface MenuPlacement {
  readonly mode: 'left' | 'up'
  /** 距视口右边缘的距离（px）。 */
  readonly right: number
  /** 距视口底边的距离（px）。 */
  readonly bottom: number
  /** 菜单宽的上限（px）；实际宽度由 `max-content` 决定。 */
  readonly maxWidth: number
}

/**
 * 算菜单该落在哪、最宽能到多少。
 * @param button - 开关按钮的视口矩形（`getBoundingClientRect()`）。
 * @param columnLeft - 对话滚动列的左边缘（`[data-conversation-scroll]` 的 `rect.left`）；
 *   菜单不越过它，就不会压到侧栏。拿不到时传 0。
 * @param viewport - 视口尺寸。
 */
export function placeMenu(button: MenuRect, columnLeft: number, viewport: MenuViewport): MenuPlacement {
  const leftRoom = Math.max(0, button.left - columnLeft - MENU_EDGE_GAP)

  if (leftRoom >= MENU_MIN_LEFT_ROOM) {
    return {
      mode: 'left',
      // 菜单右边缘 = 开关左边缘；底边 = 开关底边。
      right: viewport.width - button.left,
      bottom: viewport.height - button.bottom,
      maxWidth: leftRoom,
    }
  }

  // 向上展开：右边缘贴开关右边缘，所以菜单是"右锚、向左长"的。
  // 真正被它占用的是「视口左 → 开关右」这一段（`growRoom`）；
  // 设计口径给的「视口右 → 开关右」（`rightRoom`）作为第二道上限一起取小，
  // 保证两边都不越界——只取后者会在 1200 宽这种窄窗上让长名字冲出视口左边。
  const rightRoom = viewport.width - button.right - MENU_EDGE_GAP
  const growRoom = button.right - MENU_EDGE_GAP
  return {
    mode: 'up',
    right: viewport.width - button.right,
    bottom: viewport.height - button.top,
    maxWidth: Math.max(0, Math.min(rightRoom, growRoom)),
  }
}
