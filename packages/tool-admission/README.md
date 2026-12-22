# 工具准入（dsh-tool-admission）

> 版本 `0.1.0-dev.0`，**尚未在真机安装验证**。本文的命令、位置与现象来自代码和 0.2.2-rc.2 的宿主文档；装完之后请按第 3 节的验收清单核对一遍，把没对上的地方改掉。

一句话：在每次工具调用执行前，按「组 → 配置」的准入数据判定这次调用放不放行；任何一个**在工作**的组里激活的配置拦下，就用它自己的话术拒绝这次调用。

---

## 1. 它做什么，不做什么

判定发生在工具管线里，位置在审批与沙箱**之前**：允许是常量，审批和沙箱是条件，先问常量省得白跑。

拦下之后，模型看到的是以工具错误形式返回的文本，一条被拦下的配置一段：

```text
配置「user/只读」：
本会话不能使用 bash，请先问用户。
```

多个配置同时拦下时逐段给出，空行分隔；配置没写话术就用引擎兜底的那句（「本会话不能使用 {tool}，请先问用户。」）。

**不做**：

- 不改工具定义，不从工具表里删工具。工具仍然看得见、点得动，只是执行前被拒——这是拦截，不是收窄。
- 不管审批、沙箱、工具自身的报错，也不新增错误码。
- 不写会话事件，不改消息历史。
- 不按参数内容判定，只按工具名（`run_code` 的子工具、MCP 工具各按自己的名字算）。
- 不替代权限预设，也不绕开它。
- 配置是数据不是代码：没有脚本、没有正则、没有模板语言。

## 2. 存储：插件自己开 SQLite（没有外部依赖）

**不需要再装任何东西。** 存储由插件自己用 Node 内置的 `node:sqlite` 打开：自己建目录、自己开库、自己建表、自己读写。`package.json` 里没有 `@deepseek-ai/dsh-storage-sqlite`，patch 里也没有 `storage-domain` 覆盖——宿主的基础存储保持 DSH 默认（`backend: json`），workspace / schedule / 会话缓存那些域照旧用它们自己的后端，**不会被本插件连累**。

库文件：`config.databasePath`，缺省 `dshHomePath('tool-admission','admission.db')`，也就是 `~/.dsh/tool-admission/admission.db`（设了 `DSH_HOME` 就在 `$DSH_HOME/tool-admission/admission.db`）。路径与旧版逐字节相同，**升级不换库**。

打开顺序（任何一步失败都降到内存，见下）：

1. 建父目录（0700）+ 独占创建库文件（0600，已存在则沿用）；
2. `journal_mode = WAL`、`synchronous = NORMAL`、`busy_timeout`（开库 1.5 s，常态 5 s）；
3. 一个事务里建缺表（`u_tool_admission_<表>` 九张 + `admission_meta`）、认领旧库、检查版本；
4. 全量读入内存（Repository 之后只读内存，写才落库）。

**旧库是"认领"不是"迁移"。** 上一版把同一个域落在 `@deepseek-ai/dsh-storage-sqlite` 的 `u_<unit>_<table>` 布局里，本版沿用同一套物理表名与 JSON 行格式：打开旧库只补缺表 + 写自己的版本标记（`admission_meta`），**行一个字节不动**；`PRAGMA user_version` 与旧后端的 `units` 表也不改写，所以回滚到旧版仍能打开同一个文件。

只有两种库会被**拒绝**打开：版本比插件新（例如 `admission_meta.schema_version = 3`，本插件支持 2），或者 `databasePath` 指到一个**别人的 SQLite 库**（有表，但一张本插件的表都没有）。拒绝 = 降级到内存 + 面板提示，宁可本次不落盘，也不写坏更高版本的数据、不在别人的库里加表。

**一行坏数据只丢那一行。** 读入时逐行 `JSON.parse` + zod 校验；坏行跳过、计数、留一条 warn，`degraded` 保持 false。旧版是整库读不出来就降级，代价太大。

**打不开就降级，绝不让插件起不来。** 权限、磁盘满、`node:sqlite` 不存在、版本太新、路径指错库——全部退到同接口的内存实现，`degraded.active = true`，面板顶部提示「存储不可用，这次的改动不会保存」，日志里一条 warn。准入判定照常工作，只是本次进程内的改动不落盘。

### 2.1 子代理库（`subagents.db`，独立文件）

子代理权限的数据**不跟准入配置共用一个库**，便于单独备份/删除：

- 路径：`config.subagentDatabasePath`，缺省 `dshHomePath('tool-admission','subagents.db')`（`~/.dsh/tool-admission/subagents.db`；设了 `DSH_HOME` 就在 `$DSH_HOME/...`）。主库的 `databasePath` 不影响它。
- 表：`subagent_rules(name PK, config, note, updated_at)`、`subagent_sessions(session PK, name, config, exempt, updated_at)`、`subagent_meta(key, value)`；版本号在 `subagent_meta.schema_version`（当前 1）。
- 打开参数与主库同一套（动态 `import('node:sqlite')`、WAL、`busy_timeout`、0600 文件）；**版本比插件新** → 拒绝打开并降级，日志一条 warn。
- 打不开就降级：**规则为空、新的绑定不生效**（已有投影按上次回放保留），但绝不让插件装配失败；本次进程里对规则的修改只进内存。
- 权威数据在新库；`admission.db` 的 `session_state` 只是准入判定要同步读的**投影**（豁免投影是 `config:null` 的行）。启动时按新库回放：新库有、投影没有就补；新库没有的豁免投影就清掉。投影写失败只 warn，不回滚新库，下次启动回放补上。

### 2.2 备份、进程被杀、多实例
- **WAL 三件套**：进程运行时 `admission.db` 旁边还有 `admission.db-wal` 与 `admission.db-shm`（实测：打开并写一行后三件套齐全，`-wal` 约 20 KB）。**只拷 `.db` 会缺最近的提交**，甚至拷到一个不一致的中间态。要备份就：停掉 DSH 后拷 `admission.db*`（正常关闭会 checkpoint 并删掉 `-wal`/`-shm`，那时只剩 `.db`），或用 `sqlite3 admission.db "VACUUM INTO 'backup.db'"`（在线、单文件、完整）。反过来，删库也要三件一起删，否则残留的 `-wal` 会让旧数据"复活"。
- **进程被杀 / 崩溃**：WAL + `synchronous = NORMAL` 下，**已提交的事务不会因为进程被杀而丢**，库始终一致；只有掉电 / 内核崩溃可能丢最后几条提交。要更强就改 `FULL`，代价是写入慢 2–5 倍，对配置数据不值。
- **两个进程开同一个库**：不会损坏，靠 `busy_timeout` 排队（超时就报保存失败，不静默丢弃）；但两个进程各自持有一份"打开时读入"的内存镜像、互相看不到对方的写入——**后写的覆盖先写的**，被删掉的配置也可能被另一个进程的整组重投写回。插件检测到别的连接写入时会 warn 一次。同一个 `DSH_HOME` 只跑一个 DSH 进程是使用前提。
- **两个 profile 共用同一个库**：路径基于 DSH 的**共享 home**（profile 在 `$DSH_HOME/profiles/<name>`，`dshHomePath()` 不随 profile 变），所以两个 profile 默认共用一份准入配置，面板里会看到同一批组与配置。这是有意的：按 profile 分目录会让已有用户的库"消失"、配置看着像丢了。插件会在 `admission_meta.last_profile` 记下上次打开的 profile 名，变了就 warn 一次；真要隔离，给其中一个 profile 显式配 `config.databasePath`。

## 3. 装

**前置：先自己构建。** `lib/` 与 `lib-test/` 都是产物、不入库；本地目录安装走 link 语义，不会替你编译。

```powershell
cd packages/tool-admission
npm ci                  # 或 npm install
npm run build           # tsc → lib/，并执行 build:client → lib/client.js
npm run build:client    # 只重跑 esbuild → lib/client.js
```

`npm run build` 已包含 host 编译与客户端构建；漏掉它，`main` 指向的 `lib/index.js` 和页面加载的 `lib/client.js` 都不存在。

安装入口两条：

- **插件管理的「本地目录安装」**（推荐）。它建的是指向本地目录的链接，改源码即时生效；同时也意味着 `files` 白名单不生效——目录里有什么就读什么，产物漏了没人替你拦。
- 命令行等价入口，写法以你所装版本的 `dsh plugin --help` 为准。

装完**重启 host 再刷新页面**：`dsh.client` 清单与 `lib/client.js` 的版本标识只在启动时读，改完不会热更。

验收清单（三条都过才算装上）：

1. 左侧导航栏多一行「工具准入」，点开是三栏、有数据，不是「加载失败」。
2. 任意会话的输入区出现「工具 ▾」按钮。
3. 新建会话的预设列表里有「工具准入编辑」。

## 4. 装完看哪里

**面板**：左侧导航栏的一行，图标 +「工具准入」（侧栏折叠时只剩图标）。点开占主区域，三栏并排，副标题是「选配置、连引用、勾工具」。

- 左栏：`用户配置` / `外部配置` 两个标签。用户配置页顶部有「新建配置」「多选删除」，每行是铅笔 + 名字 +「候选」开关，底部是「拒绝话术」框（5 行）。
- 中栏：上排组 tab（带跨组引用计数），下排次级组 chip，画布按层分列，列头写层号。
- 右栏：顶部「白名单 / 黑名单」占满一条；工具清单按来源分组、可折叠、右侧带数量；底部是搜索框与四个筛选开关。

![工具准入面板：左栏配置列表、中栏引用卡、右栏三态工具边](docs/preview.svg)

（线框示意，不是实机截图。）

**切换器**：输入框卡片左外侧、贴着卡片底边的 40×40 盾形开关。点开后在左侧（放不下时在上方）弹出候选菜单，第一行是「未启用」，下面是你「用户」组里的候选配置，勾子表示当前生效。菜单里只有可点的项，没有标题/说明。**外部组不在这里切换。**

**编辑预设**：新建会话时在预设列表里选「工具准入编辑」（id `tool-admission-config-edit`，order 10）。它只在会话创建时生效，任务中途换不了。

**子代理规则**：host 侧维护一张「子代理名字 → 准入配置」的登记表（数据在独立的 `subagents.db`，见 2.1）。模型用 `delegate({ rules })` 批量写规则——**它只定义规则、不派发子代理**；派发仍用原生 `subagent`。原生 `subagent` 建立子会话时（`subagent/start`），按名字查表：命中带配置的规则 → 写该会话的会话级覆盖；命中 `config: null` / 未命中 / 嵌套名字（`父/子`）→ 写**整体豁免**（组默认的配置也不套）；`lead` 自己的会话永远不豁免。改/删规则对在线同名子代理立即生效；配置被删除或改名时，指向它的规则自动改成「未激活」并对在线同名子代理重绑。`delegate` 只 upsert 提交的名字，不会删除其它规则；名字用 DSH 的规则（小写、1–32 位、字母开头、字母/数字/连字符，不能是 `lead`）。HTTP：`rules` / `setRules` / `addRule` / `removeRule`。

**数据在哪**：`~/.dsh/tool-admission/admission.db`；设了 `DSH_HOME` 就在 `$DSH_HOME/tool-admission/admission.db`。备份记得连 `-wal` / `-shm` 一起（第 2.1 节）。

## 5. 概念

| 词 | 一句话 |
|---|---|
| 组 | 平铺的分类，没有父子；每组最多一条激活配置，也可以一条都不激活。 |
| 配置 | 「模式 + 三态工具边 + 引用 + 拒绝话术」；用户自建的在「用户配置」页，其余在「外部配置」页。 |
| 工具边 | 三态：包含 / 排除 / 无关。无关 = 没有这条边，按模式兜底。 |
| 引用 | 两态：引用 / 不引用；可跨组，能成环。 |
| 模式 | 白名单（默认）或黑名单；决定没提到的工具怎么算——白名单默认排除，黑名单默认包含。 |
| 基线 | 注册方或 provider 给的那份数据。用户自建配置没有基线，所以永远不显示脏标记。 |
| 脏数据 | 你对基线做的一层持久化覆盖；只看「存没存过」，不比对值。 |
| 锁 | 来源把组锁住 → 组内配置只读；脏覆盖仍在、仍可重置，只是不参与解析。 |
| 激活 | 某个组里选中哪条配置。切换器写的是当前会话的覆盖，新会话默认「未启用」。 |
| 豁免 | 子代理会话级：任何配置都不套（连组默认也不套）。权威在 `subagents.db`，判定读 `session_state` 里的 `config:null` 投影。 |
| 不工作 | 组的全局开关，拨掉后它的激活配置在任何会话里都不参与判定。 |
| 候选 | 只有用户配置能开；开了才会出现在切换器里。 |
| 拒绝话术 | 拦下时对模型说的话；认 `{tool}` 与 `{config}` 两个占位，不写就用兜底那句。 |
| 坏图 | 引用成环，或同一层里既包含又排除。坏图不会被静默取其一，编辑会被拒绝。 |
| 编辑会话 | 在「工具准入编辑」预设里创建的会话：主 agent 能改配置，其余项目工具一律被拒。 |

## 6. 常见操作

**建一条配置**：左栏「用户配置」→「新建配置」。自动叫「配置 N」并立刻进入改名状态（和点铅笔是同一个交互）→ 需要出现在切换器里就打开「候选」。

**改工具边**：左栏点一条配置 → 右栏点工具行，三态循环「包含 → 排除 → 无关」，点回「无关」就等于没设过。右栏的框有三副样子，标题栏悬停会说是哪来的：本配置直接设置 / 通过引用生效 / 按模式兜底。

**加删引用**：中栏点某张卡。卡上打勾 = 已引用；再点一下删掉。当前编辑配置自己不出卡，能沿引用走到它的卡也不出卡。

**切激活**：点输入框卡片左外侧的盾形开关 → 选一条，或选「未启用」。注意这是**会话级**的：新会话默认「未启用」，要在每个会话里各切一次。面板里没有「组默认激活」的入口，外部组的激活也没有 UI 入口。

**拨掉一个捣乱的组**：在「外部配置」页，组行右侧的「不工作」。用户组没有这个开关——它自己就是你的地盘。

**重置一条引用覆盖**：中栏卡右下角的 ↺（悬停提示「这条引用改过，点击恢复基线」）。只有外部配置会出这个标记，锁住时也能点：重置删的是你的覆盖层，没动注册方一个字。

**重置工具边覆盖 / 整条配置**：面板没有按钮。进编辑会话，用 `config_edit`：

```
{ "config": "user/只读", "action": "reset" }
```

它把整条配置的脏数据一次清掉（工具边、引用、模式、话术一起回基线）。只清**一条**工具边覆盖的 `clearEdgeOverride` 目前只有接口，没有 UI 入口。

**开编辑会话**：新建会话 → 预设选「工具准入编辑」→ 用 `config_view` 看（组、配置、边、引用、模式、锁、脏数据），用 `config_edit` 改（一次只改一项）。锁住的配置拒绝编辑；会让图成环或同层冲突的编辑被拒绝，并指出冲突的两个配置。

## 7. 已知限制

1. **右栏非 MCP 工具没有来源分组**——工具目录只填了 MCP 服务器名，没填来源，所以非 MCP 的工具全落进「其他」一个组。
2. **`resetConfig` / `clearEdgeOverride` 没有 UI 入口**——前者只能由编辑会话的 `config_edit action=reset` 触发；后者只能走 HTTP 或服务接口，面板里做不到。
3. **MCP 组还没自建**——外部配置页默认是空的，除非别的 mod 注册了组。
4. **编辑预设没挂常规项目工具**——会议稿的设想是「挂满常规工具、看得见调不动」，当前预设里只有配置工具与技能加载。
5. **`dsh.client.inject` 暂空**——面板挂的三个 slot 由官方包声明，包名依赖还没写进清单。
6. **「用户」组的显示名只有中文**——英文界面下仍显示「用户」。
7. **面板打开不自动选中配置**——右栏停在「未选中配置」，要手动点一条。
8. **隔离 profile 已真机验证**——面板、切换器、子代理规则、按会话权限都在隔离实例上跑过；尚未在用户自己的部署里装过。
9. **子代理库打不开时绑定不生效**——`subagents.db` 拒绝打开（版本太新/权限/磁盘）会降级成"规则为空、绑定不生效"，此时子代理会话回落到组默认，而不是豁免。
10. **子代理会话绑定按会话落库**——`subagent_sessions` 每个子代理会话一行（`subagent_sessions` 不随 `agent/disposed` 删除），resume 时复用；`admission.db` 的 `session_state` 里对应一条投影行。量级是「每个子代理会话一行」。

## 8. 开发

目录分工：

| 位置 | 管什么 |
|---|---|
| `src/host/` | 装配与存储入口（`plugin.ts`）、注册表与判定（`registry.ts`、`registry/`）、执行期拦截（`intercept.ts`）、话术拼接（`messages.ts`）、HTTP 路由（`http.ts`、`api.ts`）、存储（`storage.ts`、`storage/schema.ts`、`storage/sqlite.ts`、`storage/repository.ts`） |
| `src/host/edit/` | 编辑预设半端：`config_view` / `config_edit` 两个工具、编辑会话标记、预设内的工具收窄 |
| `src/host/subagent/` | 子代理权限：独立库（`store.ts`）、规则与绑定（`rules.ts`）、`delegate` 与 `list_agents` 增强（`tools.ts`） |
| `src/client/` | 三栏面板（`panel/`）、输入框卡片外侧的切换器、共用 store、线协议与纯视图计算 |
| `src/shared/` | 纯数据契约（边、模式、引用、判定结果），不依赖 DSH、不做 I/O |

命令：

```powershell
npm run build         # tsc → lib/（host 半端 + 类型）+ build:client
npm run build:client  # esbuild → lib/client.js（浏览器半端，单文件）
npm test              # tsc -p tsconfig.test.json → lib-test/，再 node --test
```

`lib/` 与 `lib-test/` 都是产物、不入库；**装之前必须跑 `npm run build`**（它会同时执行 `build:client`），link 安装不会替你编译。

改动时的三个注意：

- 线协议是手抄的两份：`src/client/protocol.ts` 与 `src/host/api.ts`。改字段两边一起改，`writeBody` 是唯一收敛点。
- `client.js` 的 banner 里 `window.__ModuleLoader__.load({ id: ... })` 的 id 必须严格等于包名，缺了页面会大声失败。
- 改 `cordis.patch.yml` 时记住：覆盖行（`- id:`）是**整体替换** `config`，不是深合并。本包**不写任何覆盖行**——尤其不要给 `storage-domain` 加 `routes`：那会把基础存储绑到本插件身上（第 2 节开头那段历史），要改 `backend` 也请留给 profile 自己的 patch。
- 存储改动只碰 `src/host/storage/`：`schema.ts` 管表与行、`sqlite.ts` 管介质、`repository.ts` 管"先落库再改内存"。`Repository` 的对外接口（`registry.ts` 用的那套）不要动，动了就要改 190+ 个用例。

测试覆盖判定（三态边、引用、层级、坏图）、注册表读写、真 SQLite（重启读回、旧库认领、版本拒绝、坏行跳过、多连接）与内存降级、HTTP 协议、拦截挂载、话术拼接、两个编辑工具，以及面板的纯视图计算。

## 9. 排错

| 现象 | 含义 | 先看哪里 |
|---|---|---|
| 面板只有「加载失败」和重试 | 读快照的路由没装上 | 日志里找 `failed to install the HTTP route` |
| 顶部「连接中断，正在重试」 | 轮询失败（host 重启、断线） | 等它自己退避重试，或刷新页面 |
| 顶部「存储不可用，这次的改动不会保存」 | 存储降级到内存，仍能用但不落盘 | 日志里那条 `storage is degraded` 的 `detail`：库太新、路径指错、权限/磁盘，或运行时没有 `node:sqlite` |
| 日志「库里有 N 行读不懂，已跳过」 | 个别坏行被跳过，其余照常 | 不用处理；若要清理，按日志里的 `表:键` 删掉那几行 |
| 日志「另一个进程刚刚写入过同一个数据库」 | 两个 DSH 进程开了同一个库 | 关掉一个；内存镜像不会自动同步（第 2.1 节） |
| 日志「这个库上次由 profile X 打开」 | 两个 profile 共用一份准入配置 | 有意的（第 2.1 节）；要隔离请配 `databasePath` |
| 顶部「工具目录不可用」 | 工具目录读不到 | 右栏没有工具；重启 host 再看 |
| 右栏「此配置被来源锁定」 | 组被注册方锁住 | 内容只读；引用覆盖仍可重置 |
| 工具有了拒绝但看不到话术 | 拒绝是以工具错误返回的 | 话术在错误文本里；配置没写就是兜底句 |
| 装了、什么都没发生 | 主入口整行没激活（`tools` 没到 / 行被 `disabled` / 包没装上） | 插件页看那一行是否启用；日志里找 `tool admission failed to assemble` |

## 10. 给外部 mod 用

主入口 `ctx.provide('toolAdmission', ...)`。用 `ctx.inject(['toolAdmission'], scope => ...)` 拿，别绕开 inject 直接 `ctx.get`。

**只读面**（同步，读内存）：`listGroups` / `listConfigs` / `candidates` / `activeConfigs` / `dirtyState` / `resolveScope` / `evaluate`，另有 `degraded`（`active` 为真表示存储降级、改动不落盘）。

**写面（进程内）**：`registerGroup`、`registerProvider`、`setActive`、`setWorking`、`setEdge`、`setRef`、`setMode`、`setPrompt`、`resetConfig`。写方法都是异步的，先落库再改内存；注册方法是给外部 mod 建组用的入口。

**事件**：`tool-admission/changed`，一次成功写发一条；载荷里有 `kind`（`group-registered` / `config-edited` / `activated` / `locked` 等）、`group`、`config`、`session`、`field`、`target`。

**只走 HTTP 的那半**（`/api/tool-admission`，面板用）：`addConfig`、`setListed`、`renameConfig`、`removeConfig`、`clearRefOverride`、`clearEdgeOverride` 这六个只在 HTTP 面上，进程内服务没有对应方法；子代理规则的 `rules` / `setRules` / `addRule` / `removeRule` 同样只在 HTTP 面上（`setRules` 按提交的键 upsert，不删未提交的）。反过来，`registerGroup`、`registerProvider` 与加锁（`registerGroup` 返回的句柄上的 `lock`）**不暴露在 HTTP 上**。

注册组时给 `id` 与多语言 `display`，返回的句柄可以 `addConfig` 和 `lock`；`registerProvider` 用一个同步 `provide()` 提交整组数据，没提到的工具/引用一律算「无关」。

## 11. 延伸

- `docs/DETAIL.zh.md`：应用内插件详情页用的单图文档。`locale/zh.json` 与 `locale/en.json` 的 `meta.detail` 都指向它，所以详情页显示的是那张图和 `meta.description`，不是本 README——介绍能力的话写在 locale 里，本 README 只对读代码仓库的人负责。
- `docs/plugin-conventions.md`：打包与发布的调研结论（单包双半、`dsh.client` 语义、构建产物格式）。
- `meetings/`：配置策略、执行期拦截、面板与切换、编辑接口的方案稿；本包是这些方案的一份实现，冲突时以代码为准。
- `skills/tool-admission-editing/SKILL.md`：随编辑预设发布的技能，给模型看的操作说明。
11. **多进程不同步**——两个 web 实例共用同一个 home 时，一个实例里改的规则/绑定，另一个实例要**重启**才看得到。这与 DSH 自身一致：全仓只有凭据文件用 chokidar 监听，会话、设置、存储都不做跨进程同步。我们不额外加轮询或文件监听。
