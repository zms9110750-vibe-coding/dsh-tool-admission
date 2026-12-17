# 工具准入 0.1.0-rc.0 界面现状

这一组截图是插件**当前实现**的真实界面，未做任何标注或改动，用来记录 issue #5 的每一步。

## 环境

| 项 | 值 |
| --- | --- |
| DSH | 0.2.2-rc2（Desktop 内置 runtime/cli） |
| DSH_HOME | `X:\dsh_plugin\isolation`（隔离配置，不碰默认配置） |
| profile | `wtweb`（web + tool-admission，`dsh-tool-admission` link 到 `worktrees/dsh-tool-admission/issues/5`） |
| 插件版本 | 0.1.0-rc.0 |
| 视口 | 1920×1080，headless Edge，CDP 截图 |

隔离实例：`dsh --profile wtweb --no-open --port <port>`。

## 各图

<details>
<summary>01 会话页空态</summary>

输入框卡片左外侧那个盾形按钮是插件的切换器（收起态）。

![01 会话页空态][s01]

</details>

<details>
<summary>02 用户配置</summary>

左栏每行：✎ 改名、名字、候选开关；底部是「拒绝话术」框。未选中任何配置时中栏空、右栏「未选中配置」。

![02 用户配置][s02]

</details>

<details>
<summary>03 选中配置</summary>

选中之后：中栏按层给引用卡片，右栏按来源列工具（含 44 个「其他」工具），左栏底部露出该配置的拒绝话术。

![03 选中配置][s03]

</details>

<details>
<summary>04 外部配置</summary>

组头一行带「不工作」总开关；外部配置没有铅笔/删除/候选/话术框。

![04 外部配置][s04]

</details>

<details>
<summary>05 子代理规则</summary>

上排名字输入 + 配置下拉 + 新增/刷新，下面是规则表。

![05 子代理规则][s05]

</details>

<details>
<summary>06 新建即改名</summary>

点「新建配置」后立刻进入改名态（输入框预填 `配置 1`），同时该行被选中。

![06 新建即改名][s06]

</details>

<details>
<summary>07 切换器展开（旧）</summary>

插件自己的切换器：只有「未启用 / 演示」两项。按设计，注册给 DSH 的配置不再出现在这里。

![07 切换器展开][s07]

</details>

<details>
<summary>08 行内「更多」入口</summary>

用户配置行在候选开关右边多了折角箭头；已登记的会高亮。

![08 行内更多][s10]

</details>

<details>
<summary>09 旧浮层（已废弃）</summary>

最早的版本是 portal 出去的浮层，后来改成了行内卡片。留档看当时的形态。

![09 旧浮层][s11]

</details>

<details>
<summary>10 展开为行内卡片</summary>

箭头转 90° 朝下，卡片插在这条配置和它下面一条之间；卡片里是沙箱模式 / 审批策略两个下拉 + 保存 / 取消。

![10 行内卡片][s15]

</details>

<details>
<summary>11 收起</summary>

再点一次收起，卡片消失，箭头回到朝右。

![11 收起][s16]

</details>

<details>
<summary>12 标题行的注册开关（开）</summary>

「注册为 DSH 权限项」这一行右边是开关。打开时按当前两个下拉写入登记，下方下拉可用。

![12 开关打开][s19]

</details>

<details>
<summary>13 注册开关（关）</summary>

关掉开关：登记被撤销，两个下拉变灰，行尾箭头不再高亮。

![13 开关关闭][s20]

</details>

<details>
<summary>15 权限项作为说明携带拒绝话术</summary>

展开 DSH 自己的权限菜单，选中注入项之后，输入框上方的触发器 `title` 就是该配置的拒绝话术：「本会话只能委托子 ai 执行任务。」——issue 正文要求的“作为内置权限切换时提供当前拒绝话术”就落在这里。

![14 权限菜单][s27]

</details>

<details>
<summary>14 注入结果：出现在 DSH 自己的权限列表里</summary>

这是关键证据。输入框上方「工作区内修改」是 DSH 自己的权限切换；展开后四项：`仅可查看` / `工作区内修改` / `完全权限` / **`只委托子ai`**。最后一项是插件在激活时合并进权限表的，证明「注册给 DSH」这条路通。

![14 DSH 权限列表][s18]

</details>

## 与「更多」相关的位置

左栏一行约 294px，内部是 `✎(21px) + 名字 + 候选开关(32px) + 折角箭头(约 20px)`。
底部「拒绝话术」框占 5 行，只在选中用户配置时出现。
DSH 自带的权限切换在输入框上方。

[s01]: 01-chat.png
[s02]: 02-panel-user.png
[s03]: 03-config-selected.png
[s04]: 04-panel-external.png
[s05]: 05-panel-rules.png
[s06]: 06-new-config.png
[s07]: 07-switcher-open.png
[s10]: 10-row-more.png
[s11]: 11-more-popover.png
[s15]: 15-card-inline.png
[s16]: 16-card-closed.png
[s18]: 18-permission-open.png
[s19]: 19-card-switch-on.png
[s20]: 20-card-switch-off.png
[s27]: 27-permission-menu.png

<details>
<summary>16 切换器在权限项生效时变只读</summary>

会话当前生效的是已注册配置时，插件切换器显示「由 DSH 权限控制」并禁用（`aria-disabled`），点击不弹菜单——判定已经由 DSH 权限项接管，这里再给一个能点的控件只会误导。

![16 切换器只读][s29]

</details>

<details>
<summary>17 端到端：被拦的实机记录</summary>

选中注入项后让模型调用被排除的 `read`，被拦并把拒绝原文贴回对话。

![17 拦截][s30]

</details>

<details>
<summary>18 撤销成功</summary>

没有会话占用时关开关：登记撤掉、两个下拉变灰、无报错。

![18 撤销成功][s31]

</details>

[s29]: 29-switcher-pinned.png
[s30]: 30-enforce-denial.png
[s31]: 31-revoke-ok.png
