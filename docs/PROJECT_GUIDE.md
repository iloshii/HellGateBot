# 地狱之门挂机项目说明

本文档根据仓库当前源码整理，面向需要运行、维护、排障或扩展项目的开发者。项目同时包含 Electron 桌面端和 Android WebView 版本，两者复用 bot/parse.js、bot/core.js、bot/dungeons.js 与 dashboard.html 的主要逻辑。

## 1. 项目定位

项目是一个针对《地狱之门》H5 游戏的多账号挂机程序。它不通过游戏服务端 API 直接执行战斗，而是在游戏页面内读取 Egret 画布中的文本节点和可点击节点，再合成鼠标事件完成操作。

每个账号拥有独立的运行上下文。桌面端为每个账号创建一个本地镜像端口和一个 Electron 游戏窗口，Android 端为每个账号创建一个游戏 WebView。机器人通过本地控制接口获取配置、上报状态和日志，并由控制台统一管理账号。

## 2. 技术栈与入口

| 类别 | 实现 | 说明 |
| --- | --- | --- |
| 桌面宿主 | Electron 33 | 创建控制台窗口和账号游戏窗口 |
| 控制中枢 | Node.js http | 提供仪表盘、账号 API、配置存储和日志 |
| 游戏镜像 | Node.js http | 回源游戏资源、共享缓存、注入机器人脚本 |
| 页面机器人 | 浏览器 JavaScript | 采集画布文本、点击、滚动、规则和挂机循环 |
| Android 宿主 | Java WebView | 承载仪表盘和多个游戏 WebView |
| Android 构建 | aapt2、javac、d8、zipalign、apksigner | 不依赖 Gradle |
| 测试 | Node.js node:test | 覆盖解析器、核心循环、Hub、镜像和生命周期 |

常用命令如下。

    npm install
    npm start
    npm test
    npm run dist:win
    npm run dist:mac
    npm run dist:android

dist:mac 需要在 macOS 上运行。dist:android 默认查找 D:/jiaoben/.android 下的 JDK 17 和 Android SDK，也可以通过 DYBOT_JDK、DYBOT_SDK 覆盖。

## 3. 目录结构

    根目录
    ├─ main.js                    Electron 主进程和账号生命周期
    ├─ hub.js                     控制中枢、HTTP API、配置存储、日志
    ├─ mirror.js                  每账号本地镜像和 API 转发
    ├─ dashboard.html             多账号控制台，包含全部前端交互
    ├─ bot/
    │  ├─ parse.js                屏幕文本解析器
    │  ├─ core.js                 页面机器人主循环、点击、规则、拾取、战斗
    │  └─ dungeons.js             副本流程定义和步骤工具
    ├─ rules.default.json         默认方案、默认挂机设置和内置规则
    ├─ android/
    │  ├─ java/local/dybot/MainActivity.java
    │  ├─ assets/                 Android 内置的 Hub、桥接脚本和机器人资源
    │  ├─ build.mjs               Node.js Android 打包流程
    │  └─ build.sh                shell 版构建流程
    └─ test/                      Node.js 测试文件

dist/、android/dist/ 和 android/build/ 是构建产物或中间产物。node_modules/ 是依赖目录，不参与应用源码说明。

## 4. 桌面端启动流程

桌面端的入口是 main.js。应用启动后依次执行以下流程。

1. 请求 Electron 单实例锁。第二个实例启动时只聚焦已有控制台窗口。
2. 调用 startHub() 创建本地控制中枢。Hub 监听 127.0.0.1 的随机端口。
3. 将持久化账号全部设为停止，避免应用重启后自动重新运行账号。
4. 创建控制台 BrowserWindow，打开 Hub 提供的 dashboard.html。
5. 调用 reconcile()，根据账号状态同步需要停止或运行的游戏窗口。

账号启动时，main.js 会先占位生命周期状态，避免并发点击造成重复窗口，然后执行以下步骤。

1. 启动该账号的 mirror.js。
2. 创建账号专属的 Electron BrowserWindow。无头账号创建窗口但不显示。
3. 访问镜像根地址，并由镜像将游戏 index.html 注入机器人脚本。
4. 页面加载完成后将账号状态设置为 running，并记录镜像地址。
5. 监听主页面加载失败、渲染进程崩溃、窗口关闭、显示和隐藏事件。

渲染进程崩溃后会尝试自动重建窗口。相同账号 60 秒内只允许重建一次，停止账号或应用退出会取消排队的恢复任务。

## 5. 控制中枢 Hub

### 5.1 主要职责

hub.js 是桌面端和 Android 端共同遵循的控制接口。桌面版本将数据存储在文件中，Android 版本在 android/assets/hub.js 中使用 localStorage 保存等价数据。Hub 负责以下内容。

- 账号增删改、启停和窗口显示控制
- 方案创建、更新、删除、应用、导入和导出
- 账号有效配置计算
- 机器人状态和拾取记录聚合
- 日志内存缓冲和按天写入文件
- 暂停、继续和重新加载页面控制
- 副本房间学习记录保存
- 本地来源校验和接口权限限制

### 5.2 配置合并

每个账号的有效配置由方案和账号覆盖项深合并得到。

    有效配置 = profile(farm, rules, settings) 深合并 account.overrides

对象递归合并，数组整体替换。因此 rules、route 等数组不会逐项合并。将账号切换到方案时，账号的 overrides 会被清空。删除方案时，仍使用该方案的账号会自动切换到 default。default 方案受到保护，不能删除。

### 5.3 文件存储

桌面数据位于 Electron 的 app.getPath('userData')。主要文件如下。

| 文件 | 内容 |
| --- | --- |
| accounts.json | 账号信息、启用状态、方案 ID、账号覆盖配置 |
| profiles.json | 方案列表和方案配置 |
| serverCfg.json | 游戏服务器表缓存 |
| pickups.json | 跨页面和跨重启累计的拾取统计 |
| cache/ | 游戏资源共享缓存 |
| logs/<账号>-YYYY-MM-DD.log | 按账号和日期保存的日志 |

配置写入采用临时文件加重命名。涉及多个文件的写入会保留回滚副本，遇到损坏的 JSON 会保留原文件并复制为带 .corrupt-... 后缀的恢复文件。

### 5.4 Hub API

所有 API 只接受本机来源。机器人接口通过 X-Account 请求头绑定账号，仪表盘接口直接使用账号 ID。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | /api/accounts | 获取账号列表和聚合状态 |
| POST | /api/accounts | 新增或更新账号，可提交登录链接 |
| GET | /api/accounts/:id | 获取单个账号完整记录 |
| DELETE | /api/accounts/:id | 删除账号并停止运行实例 |
| GET | /api/accounts/:id/config | 获取有效配置和账号覆盖项 |
| PUT | /api/accounts/:id/config | 修改 farm、rules、settings 覆盖项 |
| POST | /api/accounts/:id/apply-profile | 应用方案并清空覆盖项 |
| POST | /api/accounts/:id/snapshot | 将当前有效配置保存为新方案 |
| POST | /api/accounts/:id/control | start、stop、restart、pause、resume、show、hide、focus |
| GET | /api/profiles | 获取方案摘要列表 |
| POST | /api/profiles | 新建方案 |
| GET/PUT/DELETE | /api/profiles/:id | 查询、修改或删除方案 |
| GET | /api/export?acct=:id | 导出账号有效配置 |
| POST | /api/import | 导入配置为账号覆盖项 |
| GET | /api/log?acct=:id&since=:seq | 增量拉取日志 |
| GET/POST | /api/state | 机器人状态读取和上报 |
| POST | /api/log | 机器人批量上报日志 |
| GET | /api/control | 机器人读取运行控制状态 |
| POST | /api/self/control | 机器人自身暂停或继续 |
| PUT | /api/dungeon/learned | 保存副本房间学习记录 |

添加账号时可以提交带 uid、pwd、ser 的链接。代码同时识别 _uid/_pwd/_ser、u/p/s、user/pass 等别名。服务器未填写时使用 ser21。相同 UID 不允许重复添加。通行证链接会先请求页面，从页面内的进入游戏链接提取真实凭据。

## 6. 游戏镜像与资源缓存

mirror.js 为每个账号创建一个随机端口的本地 HTTP 服务。它的核心目的有两个。

1. 浏览器只访问本机地址，绕过桌面 Chromium 对上游站点的加载限制。
2. 为每个账号提供独立 origin，使 localStorage、会话和注入脚本互不串号。

镜像会从 http://dy.dygame.net/h5/ 按需回源资源，并写入共享缓存目录。相同资源在同一进程内通过 inflight 去重，临时文件名包含进程号和随机串，避免多个账号同时写缓存发生冲突。

index.html、manifest 和服务器配置等关键资源在每个进程首次访问时强制回源，其余资源优先使用缓存。资源路径经过目录穿越校验，未知的 /bot/ 文件不会被暴露。镜像只开放机器人所需的 API，并将请求转发到 Hub 时补上当前账号的 X-Account。

注入内容为以下顺序。

    window.__DYBOT = { acct, label }
    bot/parse.js
    bot/dungeons.js
    bot/core.js

## 7. 页面机器人核心

bot/core.js 在游戏页面内运行，并通过 window.__DYBOT_STARTED 保证同一页面只启动一次。主循环由定时器驱动，默认每 800 毫秒执行一次。

### 7.1 状态采集

机器人遍历 Egret stage 的子节点，收集文本、坐标、尺寸和 touchEnabled 信息。状态会交给 DYParse.parseLines() 解析，并补充以下运行时信息。

- 当前房间、当前面板和可点击标签
- 角色生命、魔力、等级、经验和金币
- 当前敌人、战斗中的自身生命和魔力
- 怪物、玩家、掉落物和出口
- 安全提示、背包已满、拾取面板、VIP 和掉线标记
- 机器人暂停原因、规则命中和拾取统计

状态按账号上报到 /api/state。Hub 会保留最近状态，并将拾取记录合并为总数和最近日志。

### 7.2 点击与坐标

机器人根据画布的实际尺寸和 Egret stage 尺寸换算点击坐标，依次派发 mouseover、mousemove、mousedown、mouseup 事件。对于带 scrollRect 的节点，会尝试修正滚动偏移，并支持 auto、render、local 三种坐标模式。

点击前经过统一闸门。闸门检查运行状态、暂停 epoch、两次操作的最小间隔、随机抖动以及每分钟最大操作数。默认最小间隔为 250 毫秒，抖动为 0 到 150 毫秒，每分钟最多 120 次。

farm.blocked 中的文本永远不会被机器人点击。默认方案拦截商城、拍卖、购买、充值、VIP、挂机、交易、邮件、删除、丢弃和出售等标签。

### 7.3 普通挂机循环

普通模式的决策顺序由当前页面状态决定。

1. 处理启动入口、弹层和安全提示。
2. 处理人物面板和技能默认设置。
3. 如果正在战斗，按阈值补血或补魔，并周期性点击“察看”刷新战况。
4. 如果发现目标，按群攻或单体模式打开攻击入口。
5. 按拾取设置选择掉落物并执行拾取。
6. 房间清理完成后按 farm.route 选择出口。
7. routeMode=loop 到达路线末尾后从头开始，routeMode=once 到达末尾后停止在最后一个房间。

关闭 farm.fight 只影响房间决策。机器人不再主动点怪和拾取，但已经开始的战斗会继续等待服务端结束。

### 7.4 三种停止状态

| 状态 | 作用范围 | 行为 |
| --- | --- | --- |
| 账号停止 | 进程和窗口 | 关闭游戏窗口和镜像端口 |
| 会话暂停 | 当前机器人会话 | 停止后续自动操作，继续上报状态和日志 |
| farm.enabled=false | 长期配置 | 只监控不操作，仍会点击进入世界以保持画面 |

机器人还会在未知画面、VIP 限制、副本材料失败、规则 stop 动作等情况下触发本地自动暂停。显式点击继续会清除自动暂停。

## 8. 文本解析器

bot/parse.js 是 UMD 模块，浏览器中挂载为 window.DYParse，Node 测试中通过 require 或 ES 模块导入。解析器只处理纯文本和可点击文本列表，因此与具体页面 DOM 解耦。

解析结果主要字段如下。

    {
      room, panel,
      battle: { selfHp, selfMaxHp, selfMp, selfMaxMp, enemyName, enemyHp, enemyMaxHp, prepared },
      stats: { level, exp, gold, hp, hpMax, mp, mpMax },
      drops, dropMore, fullKind, monsters, players, exits, labels, lines,
      modal, sessionLost
    }

怪物识别有一个重要规则。在“遇到”或“遇见”区域中，带 ×N 数量标记的名称被识别为怪物。存在数量标记时，没有数量的名称被视为同房间玩家，机器人不会点击。没有任何数量标记时，解析器退化为将可点击名称都视为怪物。

弹层按优先级识别为安全提示、背包已满、拾取、VIP 或非本人掉落。药囊已满和物品栏已满分别记录为 fullKind=potion 与 fullKind=item。

## 9. 规则引擎

规则位于有效配置的 rules 数组中。每个页面先计算所有命中的规则，再进入普通挂机动作。规则按 priority 从高到低串行执行，同一页面内每条规则最多执行一次。页面签名变化后会重新计算。

规则条件支持以下字段。

- has：页面文本或标签包含指定文本
- missing：页面不包含指定文本
- everyMs：同一规则的最小触发周期
- once：规则只触发一次
- state：对状态字段进行数值比较
- regex：按正则表达式匹配页面文本

规则动作支持点击标签、等待、写日志和暂停挂机。点击动作可以使用 contains、index 和 {room} 等状态模板。控制台保存规则时会检查每条规则至少有一个动作，点击动作必须填写标签。

默认规则包括关闭安全提示，以及可选的时薪面板打开和领取流程。

## 10. 战斗、拾取与技能

战斗由游戏服务端按照人物当前默认技能推进，机器人不会连续点击技能按钮。机器人会按 battleViewMs 周期点击“察看”确认战斗是否结束。

farm.skills 的结构如下。

    {
      auto: false,
      default: "技能名",
      map: [{ monster: "怪物名片段", skill: "技能名" }]
    }

启用自动技能切换后，机器人按怪物名包含匹配选择绑定技能。技能面板中找不到目标技能时会短时间抑制重复尝试。

拾取由 pickup 总开关、关键字、技能书、元素石和背包状态共同决定。药囊已满只会暂时跳过药品。普通物品满时会跳过该物品并记录解禁时间。副本中关键材料无法拾取时会暂停副本，避免继续走到无法恢复的步骤。

## 11. 副本脚本

bot/dungeons.js 将副本表示为步骤数组。一个步骤可以包含以下字段。

| 字段 | 含义 |
| --- | --- |
| go | 完成当前步骤后走的方向或传送入口标签 |
| kill | 需要击杀的怪物名称数组，或 all |
| enter | 需要依次点击的进门按钮 |
| after | 进门后追加击杀的怪物 |
| use | 从背包中查找并使用含该词的物品 |
| done | 副本收尾动作 |
| note | 房间说明和维护备注 |

当前内置脚本包括 mishi 密室和 zhushen 诸神之战前夕试练。密室脚本为 42 步，诸神脚本是一条 57 步路线。actionsOf() 将步骤展开为“打怪、进门、追加打怪、使用物品、收尾”的有序动作。

机器人会把已经确认的房间名写入 farm.dungeon.learned。重新进入副本时，优先用脚本内置房间名匹配当前步骤，再使用学习记录。缺少材料、找不到使用按钮或未确认使用成功都会保留当前步骤并暂停。

## 12. 控制台界面

dashboard.html 是单文件控制台，样式、结构和脚本都在同一文件中。页面通过 fetch 调用 Hub API，定时刷新账号列表和增量日志。主要区域如下。

- 左侧账号列表，显示运行状态、可见性和选中账号
- 中间配置区，包含状态、账号设置、挂机设置、规则和方案
- 右侧日志区，按账号显示最近日志
- 批量启动、隐藏和窗口控制入口

挂机设置可以编辑战斗、路线、拾取、药水、技能绑定和副本模式。规则编辑器支持条件和动作的可视化编辑。方案页支持应用、覆盖、导入、导出、新建和删除。

## 13. Android 版本

Android 入口是 MainActivity.java。Activity 创建一个仪表盘 WebView，并为每个账号创建一个游戏 WebView。游戏 WebView 只显示当前选中的账号，其余 WebView 隐藏但继续执行页面脚本。

Android 版的关键链路如下。

    游戏 WebView
      -> bridge.js
      -> DyBotHostInput.rpc
      -> MainActivity
      -> 仪表盘 WebView 的 __hubRpc
      -> assets/hub.js
      -> 结果回传游戏 WebView 的 __dybotReply

仪表盘的启动、停止、显示、隐藏和状态通知通过 DyBotNative JavaScript 接口进入宿主。仪表盘资源由 appassets.androidplatform.net/assets/ 提供，使用固定 origin 保存 localStorage。

Android 版已设置屏幕常亮和混合内容允许加载。它没有前台服务，应用切到后台或设备锁屏后，WebView 定时器可能被系统暂停。项目当前只在构建产物、签名、清单和 Hub 逻辑层面验证，没有真机或模拟器运行验证。

## 14. 测试覆盖

测试使用 Node.js 内置测试运行器。

| 文件 | 覆盖范围 |
| --- | --- |
| test/parse.test.mjs | 战斗、房间、属性、弹层、怪物、掉落和出口解析 |
| test/dungeons.test.mjs | 副本步数、方向、关键怪、动作展开和房间匹配 |
| test/core.test.mjs | 暂停、继续、路线重试、副本失败恢复 |
| test/hub.test.js | 存储一致性、损坏文件恢复、镜像隔离、控制状态 |
| test/desktop-lifecycle.test.mjs | 窗口生命周期、崩溃重建、停止和旧事件忽略 |
| test/android-hub.test.mjs | Android Hub、桥接 RPC、配置版本和本地存储 |

运行完整测试使用 npm test。

## 15. 常见排障路径

### 控制台无法连接 Hub

检查 Electron 是否成功启动，以及控制台地址是否仍为 127.0.0.1。Hub 端口是随机分配的，不应硬编码。

### 日志出现“回源失败”

说明 Node.js 无法访问 dy.dygame.net，或者上游请求超时。检查网络、代理和上游地址。已有缓存的资源可能仍能继续加载，但首次访问或强制刷新的资源会失败。

### 窗口黑屏但状态仍更新

说明页面脚本可能仍在运行，问题更可能出在 GPU 渲染或窗口显示路径。桌面端已启用 ignore-gpu-blocklist 和 enable-unsafe-swiftshader。应先查看日志中的加载状态和渲染进程事件。

### 机器人暂停在未知状态

机器人会记录屏幕签名和前若干行文本。先查看当前 panel、labels 和 lines，再通过规则或挂机配置补充对应状态。

### 误点玩家

检查画面中的名称是否带 ×N。解析器把带数量的名称视为怪物，没有数量的名称视为玩家。

### 副本无法继续

优先检查背包是否已满、材料是否存在、是否出现“使用”按钮，以及使用后是否真的出现成功画面。副本脚本会保留当前步骤，确认条件满足后再继续。

## 16. 扩展时的建议顺序

新增页面状态时，先在 bot/parse.js 增加解析字段，再在 bot/core.js 使用该字段。新增普通挂机行为时，放入核心循环的明确阶段，避免与规则动作和副本动作互相抢占。

新增副本时，在 bot/dungeons.js 增加脚本并补充副本测试。若副本需要新的页面交互，再在 core.js 的副本动作执行部分增加最小逻辑。

新增配置字段时，需要同步修改默认方案、控制台表单、桌面 Hub 校验、Android Hub 兼容逻辑和对应测试。

修改 Hub API 时，需要同时检查桌面镜像允许列表、Android bridge.js 转发逻辑、控制台调用方以及机器人页面调用方。

## 17. 当前边界

- 账号启动状态不会跨桌面应用重启自动恢复。
- 同一个 UID 只能添加一个账号，服务端互踢不被程序规避。
- 桌面端依赖上游游戏资源可访问，镜像只缓存资源，不提供离线游戏。
- Android 端依赖前台 WebView 执行定时器，没有后台服务保证。
- 机器人通过文本和可点击节点推断画面，页面文案或布局变化可能需要更新解析器和点击定位。
- 自动操作受限速、点击黑名单和暂停机制约束，扩展动作时应继续复用这些入口。

