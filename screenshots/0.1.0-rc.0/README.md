# 工具准入 0.1.0-rc.0 界面现状

这一组截图是插件**当前实现**的真实界面，未做任何标注或改动，用于讨论 issue #5「更多按钮放哪」。

## 环境

| 项 | 值 |
| --- | --- |
| DSH | 0.2.2-rc2（Desktop 内置 runtime/cli） |
| DSH_HOME | `X:\dsh_plugin\isolation`（隔离配置，不碰默认配置） |
| profile | `wtweb`（web + tool-admission，`dsh-tool-admission` link 到 `worktrees/dsh-tool-admission/feat/ts-packages`） |
| 插件版本 | 0.1.0-rc.0 |
| 代码 | `origin/master` 78f25db |
| 视口 | 1920×1080，headless Edge，CDP 截图 |

隔离实例：`dsh --profile wtweb --no-open --port 59901`。

## 各图

- `01-chat.png` — 会话页空态。输入框卡片**左外侧**那个盾形按钮就是插件的切换器（收起态）。
- `02-panel-user.png` — 面板「用户配置」标签。左栏每行：✎ 改名、名字、候选开关；底部是「拒绝话术」框。未选中任何配置时中栏空、右栏「未选中配置」。
- `03-config-selected.png` — 选中「配置 1」之后：中栏按层给引用卡片（演示 / 只读 / 只委托子ai），右栏按来源列工具（含 44 个「其他」工具），左栏底部露出该配置的拒绝话术。
- `04-panel-external.png` — 「外部配置」标签。组头一行带「不工作」总开关，配置没有铅笔/删除/候选/话术框。
- `05-panel-rules.png` — 「子代理规则」标签。上排名字输入 + 配置下拉 + 新增/刷新，下面是规则表（checker、scout）。
- `06-new-config.png` — 点「新建配置」后立刻进入改名态（输入框预填 `配置 1`），同时该行被选中。
- `07-switcher-open.png` — 切换器展开：当前只有「未启用 / 演示」两项，**这是 issue #5 说要被 DSH 原生权限切换取代的那个自定义切换 UI**。

## 与「更多」相关的位置

左栏一行的宽度约 294px，内部是 `✎(21px) + 名字 + 候选开关(32px)`，见 `02`、`03`。
底部「拒绝话术」框占 5 行，只在选中用户配置时出现，见 `03`。
DSH 自带的权限切换在输入框上方（`标准模式 ▾`），见 `01`、`07`。

具体「更多」放在哪个位置，等设计确认后再动手。
