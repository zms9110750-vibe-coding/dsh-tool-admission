/**
 * 面板与切换器的全部样式，以及把它们装进页面的那一次注入。
 *
 * `apply` 时调用一次 `injectStyles()`：`<style>` 落在 `document.head`，整个插件
 * 共用一份（面板与切换器不各注一次），卸载时由返回的释放函数移除。
 *
 * **不在组件里渲染 `<style>`**：那会往聊天栏的槽位容器里多塞一个非按钮子节点，
 * 改变 `:first-child`、`childElementCount` 这类宿主可见的 DOM 形状（实测 360
 * 浏览器里出现弹层错位）。
 *
 * 不引 `@deepseek-ai/dsh-client-ui-primitives`（未随安装附带，且平台明令禁止
 * 把别的 Client 包当模块加载），也不走 CSS Modules（要多一套构建插件）。
 * 颜色只用宿主的 `--dsw-alias-*`；数值沿用 `demo/` 的 Blazor 原型。
 */

export const STYLES = `
.ta-root {
  box-sizing: border-box; display: flex; flex-direction: column; height: 100%; min-height: 0;
  padding: 16px 20px 12px; gap: 12px; color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13px;
}
.ta-root * { box-sizing: border-box; }
.ta-root button { font: inherit; color: inherit; }

.ta-head { display: flex; align-items: baseline; gap: 12px; flex: none; }
.ta-title { font-size: 20px; font-weight: 650; line-height: 1.2; }
.ta-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); }

.ta-banner {
  display: flex; align-items: center; gap: 10px; flex: none;
  padding: 7px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2); font-size: 12px;
}
.ta-banner.warn { border-color: var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-state-warn-tertiary); }
.ta-banner.error { border-color: var(--dsw-alias-state-error-primary); }
.ta-banner-text { flex: 1; min-width: 0; }
.ta-banner-detail { color: var(--dsw-alias-label-secondary); }

.ta-link {
  border: none; background: transparent; cursor: pointer; padding: 0 2px;
  color: var(--dsw-alias-brand-primary); font-size: 12px;
}

.ta-body {
  flex: 1; min-height: 0; display: grid; gap: 12px;
  grid-template-columns: clamp(200px, 24%, 320px) minmax(0, 1fr) clamp(180px, 22%, 300px);
}
/* 会议没覆盖的窄屏：纵向堆叠，整页滚动（不做缩放/拖拽）。 */
@media (max-width: 959px) {
  .ta-root { height: auto; min-height: 100%; }
  .ta-body { display: flex; flex-direction: column; min-height: 0; }
  .ta-body > .ta-col { max-height: none; }
  .ta-col.ta-mid { min-height: 320px; }
}

.ta-col {
  display: flex; flex-direction: column; min-width: 0; min-height: 0;
  background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px; padding: 12px; overflow: hidden;
}

/* ── 左栏 ─────────────────────────────────────────────────────────────── */
.ta-tabs { display: flex; gap: 6px; margin-bottom: 10px; flex: none; }
.ta-tab {
  flex: 1; height: 32px; border-radius: 7px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
  font-size: 13px;
}
.ta-tab.on { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-foreground); }

.ta-bar { display: flex; gap: 8px; margin-bottom: 10px; flex: none; }
.ta-btn {
  height: 30px; padding: 0 12px; border-radius: 7px; cursor: pointer;
  border: 1px solid transparent; font-size: 12px; background: transparent;
}
.ta-btn.primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.ta-btn.primary:hover { background: var(--dsw-alias-button-primary-hover); }
.ta-btn.ghost { background: var(--dsw-alias-bg-layer-1); border-color: var(--dsw-alias-border-l3); }
.ta-btn.ghost:hover { background: var(--dsw-alias-interactive-bg-hover); }
.ta-btn.danger { background: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary-foreground); }
.ta-btn:disabled { opacity: .5; cursor: default; }

.ta-confirm {
  display: flex; align-items: center; gap: 8px; margin: -4px 0 10px; padding: 8px 10px;
  border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
}
.ta-confirm-text { flex: 1; font-size: 12px; line-height: 1.4; }

.ta-list { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 6px; }
.ta-group {
  display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2); cursor: pointer; user-select: none;
}
.ta-group-name { flex: 1; font-size: 13px; }
.ta-group-sub { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.ta-caret { width: 12px; color: var(--dsw-alias-label-tertiary); font-size: 10px; }

.ta-row {
  display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1); cursor: pointer;
}
.ta-row.nested { margin-left: 14px; }
.ta-row.sel { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-interactive-bg-active); }
.ta-row.broken { flex-direction: column; align-items: flex-start; padding: 8px 10px; gap: 2px; }
.ta-row-main { display: flex; align-items: center; gap: 8px; width: 100%; }
.ta-row-bad { font-size: 11px; color: var(--dsw-alias-state-error-primary); }
.ta-icon {
  border: none; background: transparent; cursor: pointer; padding: 2px 4px; font-size: 13px;
  color: var(--dsw-alias-label-secondary); border-radius: 4px;
}
.ta-icon:hover { background: var(--dsw-alias-interactive-bg-hover); }
.ta-name { flex: 1; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ta-rename {
  flex: 1; min-width: 0; height: 26px; border-radius: 5px; padding: 0 6px;
  border: 1px solid var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-1);
  color: inherit; font-size: 13px;
}
.ta-check { width: 16px; height: 16px; flex: none; accent-color: var(--dsw-alias-brand-primary); }

.ta-switch {
  width: 32px; height: 18px; border-radius: 9px; flex: none; position: relative;
  background: var(--dsw-alias-border-l3); cursor: pointer; border: none; padding: 0;
}
.ta-switch.on { background: var(--dsw-alias-brand-primary); }
.ta-switch::after {
  content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px;
  border-radius: 50%; background: var(--dsw-alias-label-primary-foreground);
}
.ta-switch.on::after { left: 16px; }
.ta-switch:disabled { opacity: .5; cursor: default; }

/* 候选开关右边的「›」：登记 DSH 权限项的入口。
   外壳 span 只负责"已登记"的高亮，按钮本身沿用 .ta-icon，
   所以行宽只多一个图标按钮的宽度，不改变现有布局。 */
.ta-more { display: inline-flex; flex: none; }
.ta-more .ta-icon { display: inline-flex; align-items: center; justify-content: center; padding: 2px 4px; }
/* 折角箭头：收起朝右，展开转 90° 朝下。内联 SVG，线宽和尺寸不跟字体走。 */
.ta-more-glyph { display: block; width: 15px; height: 15px; transition: transform .12s ease; }
.ta-more-glyph.open { transform: rotate(90deg); }
.ta-more.on .ta-icon { color: var(--dsw-alias-brand-primary); font-weight: 700; }

/* 权限项卡片：行内一块，插在这条配置和它下面一条之间。
   不 portal、不定位，所以跟着列表滚动；上下各留一点间距，看起来像插进去的一张卡。 */
.ta-preset-card {
  box-sizing: border-box;
  display: flex; flex-direction: column; gap: 8px;
  margin: 4px 2px 8px; padding: 10px; border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px;
}
.ta-preset-card * { box-sizing: border-box; }
.ta-preset-warn { font-size: 10px; color: var(--dsw-alias-state-error-primary, #c0392b); line-height: 1.5; }
/* 标题行：左边标题、右边「注册」开关。 */
.ta-preset-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ta-preset-title { font-size: 12px; font-weight: 600; }
.ta-preset-sub {
  font-size: 11px; color: var(--dsw-alias-label-tertiary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ta-preset-field {
  display: flex; flex-direction: column; gap: 4px;
  font-size: 11px; color: var(--dsw-alias-label-secondary);
}
.ta-preset-select {
  height: 28px; border-radius: 7px; padding: 0 6px; font: inherit; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1);
  color: inherit;
}
.ta-preset-select:disabled { opacity: .6; }
.ta-preset-actions { display: flex; gap: 8px; }

.ta-msg { margin-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 10px; flex: none; }
.ta-msg-title { font-size: 12px; color: var(--dsw-alias-label-secondary); margin-bottom: 6px; }
.ta-textarea {
  width: 100%; resize: none; border-radius: 7px; padding: 8px; font: inherit; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1); color: inherit;
}
.ta-textarea:disabled { opacity: .6; }

.ta-empty { padding: 10px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }

/* 子代理规则：一行是"名字 / 指向的配置 / 在线数 / 删除"，顶部是新增表单。 */
/* 规则行不响应点击，所以不借用 .ta-row 的指针光标。 */
.ta-row.static { cursor: default; }
.ta-rule-bar { flex-wrap: wrap; }
.ta-rule-input {
  flex: 1; min-width: 90px; height: 30px; border-radius: 7px; padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1);
  color: inherit; font: inherit; font-size: 12px;
}
.ta-rule-input:disabled { opacity: .6; }
.ta-rule-select {
  max-width: 160px; height: 30px; border-radius: 7px; padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1);
  color: inherit; font: inherit; font-size: 12px;
}
.ta-rule-select:disabled { opacity: .6; }
.ta-rule-target {
  flex: 1; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-secondary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ta-rule-target.idle { color: var(--dsw-alias-label-tertiary); font-style: italic; }
.ta-rule-online {
  flex: none; font-size: 11px; padding: 1px 6px; border-radius: 9px;
  color: var(--dsw-alias-label-tertiary); background: var(--dsw-alias-bg-layer-2);
}
.ta-rule-online.on { color: var(--dsw-alias-label-primary-foreground); background: var(--dsw-alias-brand-primary); }
.ta-rule-notice {
  flex: none; margin: -2px 0 8px; padding: 6px 10px; border-radius: 7px; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}

/* ── 中栏 ─────────────────────────────────────────────────────────────── */
.ta-grouptabs { display: flex; gap: 6px; margin-bottom: 8px; flex: none; flex-wrap: wrap; }
.ta-grouptab {
  height: 30px; padding: 0 12px; border-radius: 7px; cursor: pointer; font-size: 13px;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
}
.ta-grouptab.on { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-foreground); }
.ta-count {
  display: inline-block; margin-left: 6px; min-width: 16px; height: 16px; line-height: 16px;
  text-align: center; border-radius: 8px; background: var(--dsw-alias-bg-layer-3); font-size: 11px;
}
.ta-subtabs { display: flex; gap: 6px; margin-bottom: 10px; flex: none; flex-wrap: wrap; }
.ta-chip {
  height: 26px; padding: 0 10px; border-radius: 13px; cursor: pointer; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
}
.ta-chip.on { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }

.ta-canvas {
  flex: 1; min-height: 0; overflow: auto; display: flex; align-items: flex-start;
  padding: 8px 4px; gap: 0;
}
.ta-lane { position: relative; display: flex; flex-direction: column; gap: 12px; min-width: 150px; margin-right: 16px; }
.ta-lane.has-gap { margin-right: 0; }
.ta-lane-head { font-size: 11px; color: var(--dsw-alias-label-tertiary); letter-spacing: .04em; padding-left: 2px; }
/* 双竖实线：16px 空隙被这个元素整段占住，不新增宽度；高度绑定画布可视区。 */
.ta-sep {
  flex: none; width: 16px; height: 100%; align-self: flex-start;
  background-image:
    linear-gradient(var(--dsw-alias-border-l4), var(--dsw-alias-border-l4)),
    linear-gradient(var(--dsw-alias-border-l4), var(--dsw-alias-border-l4));
  background-size: 2px 100%, 2px 100%;
  background-position: 4px 0, 10px 0;
  background-repeat: no-repeat;
}

.ta-card {
  position: relative; width: 160px; min-height: 56px; padding: 10px 12px; border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);
  cursor: pointer; display: flex; flex-direction: column; justify-content: center; gap: 2px;
  text-align: left;
}
.ta-card:hover { background: var(--dsw-alias-interactive-bg-hover); }
.ta-card.ref { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-interactive-bg-active); }
.ta-card.broken { border-color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2); }
.ta-card-name { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ta-card-bad { font-size: 11px; color: var(--dsw-alias-state-error-primary); }
.ta-card-tick { position: absolute; right: 8px; top: 6px; font-size: 12px; color: var(--dsw-alias-brand-primary); }
.ta-card-dirty {
  position: absolute; right: 6px; bottom: 6px; width: 20px; height: 20px; padding: 0;
  border-radius: 5px; cursor: pointer; font-size: 11px; line-height: 18px;
  border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-state-warn-primary);
}
.ta-card-dirty:hover { border-color: var(--dsw-alias-state-warn-primary); }

.ta-cycle {
  margin-top: auto; padding: 8px 10px; border-radius: 6px; font-size: 12px;
  border: 1px solid var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-state-error-primary); flex: none;
}
.ta-cycle-chain { display: block; margin-top: 4px; color: var(--dsw-alias-label-secondary); word-break: break-all; }

/* ── 右栏 ─────────────────────────────────────────────────────────────── */
.ta-modebar { display: flex; gap: 6px; flex: none; margin-bottom: 8px; }
.ta-mode {
  flex: 1; height: 30px; border-radius: 7px; cursor: pointer; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
}
.ta-mode.on { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-foreground); }
.ta-mode:disabled { opacity: .55; cursor: default; }
.ta-mode-note { font-size: 12px; color: var(--dsw-alias-label-tertiary); line-height: 30px; }

.ta-tools { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 2px; }
.ta-tool-group {
  display: flex; align-items: center; gap: 8px; margin: 10px 0 2px; padding: 0 8px;
  font-size: 11px; color: var(--dsw-alias-label-tertiary); cursor: pointer; user-select: none;
}
.ta-tool-group-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ta-tool-group-count { font-size: 10px; }
.ta-tool { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 8px; border-radius: 6px; cursor: pointer; border: none; background: transparent; text-align: left; }
.ta-tool:hover { background: var(--dsw-alias-interactive-bg-hover); }
.ta-tool.disabled { cursor: default; opacity: .75; }
.ta-tool-name { flex: 1; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ta-box {
  display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px;
  border-radius: 4px; border: 1.5px solid var(--dsw-alias-border-l4); flex: none;
  background: var(--dsw-alias-bg-layer-1); font-size: 11px; line-height: 1;
}
.ta-box.data { border-color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.ta-box.white { border-color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2); }
.ta-box.black { border-color: var(--dsw-alias-state-success-primary); background: var(--dsw-alias-bg-layer-2); }
.ta-box.inherited { border-style: dashed; border-color: var(--dsw-alias-label-tertiary); }
.ta-box.off { opacity: .6; }
.ta-mark.ok { color: var(--dsw-alias-state-success-primary); }
.ta-mark.bad { color: var(--dsw-alias-state-error-primary); }
.ta-mark.inherited { opacity: .65; }

.ta-filter { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 10px; display: flex; flex-direction: column; gap: 8px; flex: none; }
.ta-search {
  height: 30px; border-radius: 7px; padding: 0 8px; font: inherit; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1); color: inherit;
}

.ta-error { font-size: 11px; color: var(--dsw-alias-state-error-primary); }

/* ── 切换器 ───────────────────────────────────────────────────────────── */
/* 座位是 conversation.input.overlay：宿主把它渲染在卡片内部一个零高、绝对定位的
   锚点（[data-composer-overlay]，inset: 0 0 auto; height: 0）里，所以这里的
   绝对定位相对的是那个锚点，不是卡片：
   - left: -46px 恰好等于「卡片左边缘 - 46」（锚点横向撑满卡片，卡片无左右 padding）；
   - 垂直不能用 bottom: 0（零高锚点的底边在卡片顶边），改由 --ta-card-h 算 top，
     贴在卡片底边；--ta-card-h 由 ResizeObserver 观察卡片写出，没量到时 top: 0。
   不写视口坐标、不量自己的位置。别给这里加 transform/filter/contain —— 那会劫持
   position: fixed 后代的包含块（虽然菜单已经 portal 出去了）。 */
.ta-switcher {
  position: absolute; left: -46px; top: 0; z-index: 1;
  display: block; width: 40px; height: 40px;
}
.ta-switcher.anchored { top: calc(var(--ta-card-h) - 40px); }
/* 挂载后第一帧还没量到卡片高度：先藏起来，避免在卡片顶边闪一下。 */
.ta-switcher.pending { visibility: hidden; }
/* 更窄时卡片几乎贴住对话滚动列的左缘，-46 会被宿主的滚动区裁掉；退到 -16 保住按钮。 */
@media (max-width: 1083px) {
  .ta-switcher { left: -16px; }
}

.ta-sw-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 40px; height: 40px; padding: 0; border-radius: 10px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}
.ta-sw-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.ta-sw-btn[aria-expanded="true"] { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }

/* 菜单走 createPortal(document.body) + position: fixed，父级是不是 positioned 与它
   无关（fixed 的包含块是视口）。也因此它不在 .ta-root 里：box-sizing / font / color
   的全局重置盖不到它，必须在这里显式写全。
   宽度 max-content（最宽的那一项决定），上限由 placeMenu() 用内联 max-width 给；
   内容超长时在 .ta-sw-item-name 上截断。8 项为上限，多出来滚动：
   max-height = 8×30 的行高 + 12 的上下 padding + 2 的边框（box-sizing: border-box）。 */
.ta-sw-pop {
  position: fixed; z-index: 60; box-sizing: border-box;
  width: max-content; max-height: calc(8 * 30px + 14px);
  overflow-x: hidden; overflow-y: auto;
  padding: 6px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  box-shadow: 0 8px 24px rgba(0, 0, 0, .18); font: inherit; font-size: 12px;
}
.ta-sw-pop button { box-sizing: border-box; font: inherit; color: inherit; }
.ta-sw-item {
  display: flex; align-items: center; gap: 8px; width: 100%; height: 30px; padding: 0 8px;
  border: none; background: transparent; border-radius: 6px; cursor: pointer; text-align: left;
}
.ta-sw-item:hover, .ta-sw-item:focus-visible { background: var(--dsw-alias-interactive-bg-hover); outline: none; }
.ta-sw-item[aria-checked="true"] { color: var(--dsw-alias-brand-primary); }
.ta-sw-item-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ta-sw-tick { flex: none; width: 12px; text-align: center; }
`

/** `document.head` 里那个 `<style>` 的标记属性；也是真机验收的查询条件。 */
const STYLE_ATTRIBUTE = 'data-tool-admission'

/** 已插入的那个 `<style>`：全插件唯一，面板与切换器共用。 */
let sheet: HTMLStyleElement | null = null

/** 当前持有者数量；最后一个释放者负责把元素摘掉。 */
let holders = 0

/**
 * 把本插件的样式装进 `document.head`，返回释放函数。
 *
 * 幂等：重复调用只增加持有计数，不会插第二份；释放函数本身也可以重复调用。
 * 在 `apply` 里用 `ctx.effect(() => injectStyles())` 包一次，插件卸载即清理。
 * 若 head 里已有一份（热重载留下的孤儿），直接收养它，不重复插。
 * @param doc - 目标文档；只为将来单测留口，运行时永远用默认值。
 * @returns 释放这一次持有的函数。
 */
export function injectStyles(doc: Document = document): () => void {
  if (sheet === null) {
    const existing = doc.head.querySelector<HTMLStyleElement>(`style[${STYLE_ATTRIBUTE}]`)
    if (existing !== null) {
      sheet = existing
    } else {
      const element = doc.createElement('style')
      element.setAttribute(STYLE_ATTRIBUTE, '')
      element.textContent = STYLES
      doc.head.appendChild(element)
      sheet = element
    }
  }
  holders += 1

  let released = false
  return () => {
    if (released) return
    released = true
    holders -= 1
    if (holders > 0) return
    sheet?.remove()
    sheet = null
  }
}
