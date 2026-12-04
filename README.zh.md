# dsh-dingo 2.8

[English](README.md) | **中文**

> **2.8.1（2026-12-04）一枚书签就够了**
>
> - 去掉标记卡片上的「✓ 完成」按钮：它和点实心书签做的是同一件事，标记后两个图标并排
>   反而像两种状态。现在实心书签既是"已标记"的指示，也是"再点一下移出"的开关；
>   右键菜单「移出待处理」保留，归档/删除仍会自动清理。
>
> **2.8.0（2026-12-04）待处理标记搬到宿主：Chrome、Lite、手机浮层共享同一份**
>
> - 待处理表不再跟着浏览器 profile 走：宿主持有权威副本
>   （`~/.dsh/dsh-dingo/pending.json`，临时文件 + rename 原子写，上限 50，坏文件备份成
>   `pending.json.corrupt-<ts>`），客户端统一走新端点 `/dingo pending`
>   （`list / set / clear / update / migrate`）。
> - 于是标记跟着**你**走，而不是跟着浏览器：Chrome、DSH-Lite 的 WKWebView（它有自己的
>   localStorage）、手机浮层读写同一份状态，随折叠条每秒 poll 同步。
> - 升级后首次运行是一次性迁移：宿主为空且 `migrated=false` 时，客户端把旧的
>   `localStorage['dsh-dingo.pending.v1']` 上交一次；之后 localStorage 只作首屏缓存，
>   不会再覆盖宿主状态。
> - 写操作宿主优先：宿主不可达时**不**落本地，界面提示「同步失败，稍后再试」——
>   不会再出现"看起来标上了、其实没写进去"。
> - `markedAt` 由宿主盖章，排序与 50 条上限在所有客户端一致。
> - 测试 130 → **156**（待处理 core/store/client、`/dingo.pending` RPC 与校验）。
>
> **2.7.0（2026-12-04）待处理：显式标记，排在草稿之后**
>
> - 新增「待处理」状态：会话头部书签按钮、卡片悬停书签、卡片右键菜单三处都能标记/取消；
> - 排序 `异常 > 疑问 > 待阅读 > 草稿 > 待处理 > 等待后台 > 中间输出 > 执行中 > 正常`。
>   已标记会话若自身还有草稿或升到待阅读/疑问/异常，仍按更高档位显示（书签保留），
>   那些状态清掉后自动回到「待处理」区块——不会因为标记了就把红卡藏起来；
> - 面板单开「待处理 · N」区块（草稿卡之后），标记卡片悬停出现「✓ 完成」；
> - 打开会话**不会**自动移出，只有完成、取消标记、归档或删除才结束；
> - 标记存在 `localStorage['dsh-dingo.pending.v1']`，跨标签页同步，上限 50 条；
> - 折叠条加书签计数（手机面板不显示，宽度不够）；
> - 测试 121 → **130**（待处理排序/归桶、存储解析与上限）。
>
> **2.6.1（2026-12-03）归档会话不再留幽灵卡**（未单独发布，随 2.7.0 一起上线）
>
> - DSH 的「归档」不是删除：宿主只把 id 记进 `workspaceRegistry.archivedSessionIds`，会话日志、
>   投影缓存和 `sessionIds` 槽位（取消归档要原位恢复）全都留着，也**不发 `session/disposed`**。
>   客户端 store 里仍有这个 id，于是只要还残留一个 `dsh.conversation.<id>` 草稿，就会永远补出
>   一张草稿卡；而草稿卡排位高于「待阅读」和执行中，这张幽灵卡会长期钉在清单第一位
>   （`×` 只能压 5 分钟）。
> - `/dingo.feedback` 快照回传 `archivedSessionIds`，`cardViews()` 在唯一出口处过滤——
>   事件卡、seed 卡、当前会话卡一视同仁：归档 = 「不想再被它提醒」。取消归档时同一张卡原地
>   复活，不需要补事件。
> - 客户端合成卡跳过归档会话，并加了保守的草稿 GC：连续两次会话清单盘点都认不出这个会话
>   才删 `dsh.conversation.*` 键，归档会话和你正在写的会话永不清。
> - 测试 116 → **121**（归档过滤 + 取消归档复活、失效草稿集合）。
>
> **2.6.0（2026-11-30）跟随宿主主题**
>
> - 卡片 / 胶囊 / 面板 / 自动命名按钮 / 工作区标签的结构色全部改走宿主主题契约 token
>   （`--dsw-alias-label-primary`、`bg-layer-1/2`、`bg-overlay`、`border-l1/l2`、`state-*-primary` 等），
>   浅色、深色与第三方主题（如 Bloom）切换时自动适配，不再写死暗色玻璃。
> - 宿主没有 token 的私有语义色（草稿紫、等待青、中间输出水蓝）按解析后的明暗各取一档字面色；
>   文字对比度用 WCAG 测试兜底（主文字 ≥7:1、次要 ≥4.5:1，语义色作图标 ≥3:1）。
> - 明暗探测优先 `ctx.theme.getTheme().active.colorScheme`，旧宿主降级看
>   `body[data-ds-dark-theme]` 与系统偏好；只读宿主状态，不写主题属性、不读其他插件私有变量。
> - 新增 `appearance: auto | light | dark` 配置（默认 `auto`）：宿主配色异常时可强制插件自身明暗档位。
> - 测试 102 → **116**（主题色板 token/字面分流、两档对比度、SSR 渲染挂载变量）。
>
> **2.5.1（2026-11-19）上架插件市场的展示材料**
>
> - 新增 `icon.svg`（顶层 `icon`，同时导出 `./icon`）与市场用的 180px PNG 图标；
> - 新增 `locale/en.json`、`locale/zh.json`（`meta.title` / `description` / `detail`），
>   以及 `docs/DETAIL.md`、`docs/DETAIL.zh.md` 与配图；
> - 新增 `screenshots.json`（3 张市场截图），`files` 收录 `locale`、`docs`、`icon.svg`、`screenshots.json`；
> - 修正 `@deepseek-ai/*` 的 peer 范围：原来匹配不到宿主 0.2.2-rc.5 与 schemastery 3.19.0；
> - README 补「可选集成」表：明确不依赖任何其他插件，其余服务全部可选。
>
> **2.5.0（2026-11-15）可用性与交互大修（基于 DSH 0.2.2 实测）**
>
> - **自动命名恢复**：0.2 已移除 `apiProxy`，按钮 / `/dingo rename` / `rename_current_session`
>   三条入口改为优先走 `sessionController.rename` / `events`，旧 `apiProxy.sessions` 仅作兜底
>   （见 `src/session-api.ts`）；宿主调用统一带 15s 超时，不再永久转圈。
> - **提示音不再丢**：`speaking` 可见窗口下限从 0.8s 提到 4s（客户端 1s 轮询需要足够宽的窗口），
>   并在 `visibilitychange` / `focus` 时立即补查一次（后台标签页定时器会被浏览器节流）。
> - **静音时段结束后真的补播**：之前只有入队时判定，没有唤醒源；现在会按 `quietHours` 结束点
>   定闹钟，到点自动 `requeueDeferred()` + 播报。
> - **系统通知深链端口不再写死 3080**：空配置时取宿主自述地址（`webApp.getAdvertisedUrl()` →
>   `webServer.getOrigin()`），0.2 的随机端口也能点开。
> - **`webServer` 降为软依赖**：无 Web 载体的宿主（headless / SDK）只跳过 `/dingo` RPC，
>   提示音、卡片、命令照常；不再因为缺服务导致整个插件不加载。
> - 清理：删除从未生效的 `channelAuthority` 配置、启动调试日志、无用的 `sameReason` / 空 `if` / `if (true)`；
>   `toneStyle` 现在真的控制"其他对话"的档位（当前对话固定 crisp）；`/dingo status` 的
>   `feedback:` 不再硬编码 enabled；投影缓存标题读取加负缓存，避免每秒对无标题会话重复 `stat`。
> - **面板交互重做**：悬停即弹（去掉 700ms 延迟）；关闭节奏变成"点外面立刻收 / 移开 2s / 空闲 5s"三档，
>   并加了图钉锁定（锁定后不自动收起，空心灰 → 实心橙）。
> - **统计规则修正**：当前会话的「执行中/中间输出」照实计入（以前被吞成已读）；优先级改为
>   `异常 > 疑问 > 待阅读 > 草稿 > 等待 > 中间 > 执行中 > 已读`。
> - **草稿全量检测**：不再依赖"本标签页打开过"，直接读宿主自己的
>   `localStorage['dsh.conversation.<id>']`——任意会话留几个字就是紫色草稿，草稿卡还显示那几行字，
>   可以当待办清单用（跨标签页可见、刷新仍在）。
> - **`/dingo.sessions` 端点**：宿主把会话清单（5s 一份、上限 200）发给客户端，手机浮层因此有了
>   完整会话列表与标题，纯草稿会话不再漏。
> - **手机药丸可拖拽 + 全屏**：拖到任意位置并记住（localStorage），面板按落点像素级夹进屏幕
>   （横向夹边、纵向不够就向上弹并限高），药丸最右侧加了全屏开关。
> - 清理：删除从未生效的 `channelAuthority` 配置、启动调试日志、无用的 `sameReason` / 空 `if` / `if (true)`；
>   `toneStyle` 现在真的控制"其他对话"的档位（当前对话固定 crisp）；`/dingo status` 的
>   `feedback:` 不再硬编码 enabled；投影缓存标题读取加负缓存，避免每秒对无标题会话重复 `stat`。
> - 测试 48 → **102**（session-api、rpc-route、会话清单端点、静音唤醒、seed 卡生命周期、
>   播报窗口、分桶排序、草稿解析、面板几何）。

> **2.4.0（2026-11-13）适配 DSH 0.2.2**
>
> - **能装进 0.2 了**：宿主 `apiProxy` 在 0.2 已被拆掉，改为 `ctx.get()` 软取；`/dingo` RPC 改用 `webServer` 作用域上下文注册（无 webserver 的宿主静默跳过）；客户端 inject 去掉已删除的 `dsh-client-runtime`，补 `dsh-client-ui-workspace` / `dsh-api-session-controller`。
> - **跨项目**：每 5 秒读一次宿主 `sessionController.list()`（全量、活跃度序、与 GUI 侧栏同源），把别的工作区里在跑的 / 10 分钟内刚结束的会话补进药丸（上限 40 张）。
> - **手机**：视口 ≤ 900px 时药丸从侧栏 footer 切成**右上角固定浮层**（ReactDOM 自建 fixed 容器，不依赖槽位），点开是同一份跨项目卡片列表；点卡片优先走 `uiWorkspace.openSession`，可跨工作区跳转。宽屏/窄屏两个实例互斥挂载，不会重复轮询、重复放提示音。
> - **标题与跳转**：跨工作区的会话标题不在当前客户端 store 里，宿主改从 `~/.dsh/storages/session_projcache/sessions/<id>.json` 的 `record.rows.title.val` 读（带 mtime 缓存）；点击卡片改为**每次现取** `uiWorkspace`（apply 时它常常还没就绪，闭包捕获会永久失效），并同时尝试 `openSession(id)` / `openSession({sessionId})` 两种形状，全失败会打 `[dsh-dingo]` 告警而不是静默。
> - **RPC 自注册**：本版 DSH 的 `connection.rpc.handle` 不可用（其 `owner.webServer` 锚定在 connection 服务自己的 fiber 上，永远解析不到 `webServer`，调用必抛 `cannot get property "webServer" without inject`）。改成插件自己 `ctx.webServer.register({kind:'prefix', path:'/dingo'})` 并按 dsh-client-connection 的线上协议手写信封（见 `src/rpc-route.ts`），客户端 `connection.rpc.call` 一行不改。

2.0 把原来的“事件驱动小卡片”升级为**会话 1:1 常驻卡片**：每个活跃对话一张卡片，实时反映状态，并支持自动命名。

---

## 功能一览

- 会话 1:1 卡片（常驻，状态实时更新）
- 多状态颜色/图标区分
- 紧凑统计胶囊 + 悬浮详细面板
- 全量草稿检测（任意会话，可当待办清单用）
- 待处理标记（书签：低于草稿、高于等待后台）
- 等待后台/子任务/蜂群状态识别
- 当前工作区名称标签
- 后台任务数量显示
- 自动命名（按钮 / 对话内自然语言 / 命令）
- 声音提醒 + 系统通知 + 深链直达（1.x 能力保留）

---

## 状态与优先级

![状态优先级](docs/assets/priority.svg)

| 优先级 | 状态 | 含义 | 颜色 |
|---|---|---|---|
| 1 | 异常 | 任务失败 / 异常结束 | 红 |
| 2 | 疑问 | 需要你回答 | 橙 |
| 3 | 待阅读 | 已完成且需要阅读 | 绿 |
| 4 | 草稿 | 任意会话（非当前）输入框里有未发送内容 | 紫 |
| 5 | 待处理 | 你手动标记「等一下要做」的会话（书签） | 无（沿用自身状态色 + 实心书签） |
| 6 | 等待后台/子任务/蜂群 | 主对话完成，但后台/子任务/蜂群仍在跑 | 青 |
| 7 | 中间输出 | 执行中且已有部分内容 | 浅蓝 |
| 8 | 执行中 | 正在执行 | 蓝 spinner |
| 9 | 正常 | 已完成且已看过 | 灰 |

> 当前对话正在输入内容属于正常状态，不触发顶部草稿提醒；切到其它对话后原对话草稿会恢复紫色提醒。
>
> 当前对话的「执行中 / 中间输出」**照实计入**统计（spinner 会 +1，"正在跑"是事实不是提醒）；
> 只有「异常 / 疑问 / 草稿 / 待阅读 / 等待后台」这些提醒类状态对当前对话不生效——你正看着它。
>
> **任何会话**只要输入框里还有没发出去的内容，就算「草稿」（紫），不需要你曾经打开过它。
> 草稿强于"已读/执行中"，弱于"待阅读/疑问/异常"。
>
> 草稿读的是宿主自己的持久化（`localStorage['dsh.conversation.<sessionId>']`），所以跨标签页可见、
> 刷新页面仍在；但 DSH 每次启动的 Web 端口会变（等于换了 origin），重启后 DSH 自己也不保留草稿，
> 这里同样读不到。
>
> **当成待办清单用**：暂时不做的会话，随便在输入框里留几个字（例如"TODO 继续"），它就一直是紫色草稿
> 挂在面板里；草稿卡会把这几行字直接显示出来（`✎ TODO 继续`），等别的事做完，从面板里点进去接着干。
>
> **待处理（🔖）** 与草稿的区别：草稿是"输入框里已经写了东西"，待处理是"还没写，但不想忘"。
> 它低于草稿、高于等待后台；标记后卡片仍然按自己的真实状态显示图标，只多一枚实心书签。
>
- **手机上可以直接拖动胶囊**：按住药丸拖到任意位置（松手即落位），位置存在 localStorage、刷新后仍在；
  面板会按落点**自动夹进屏幕**：左右边缘按像素夹紧（拖到中间也不会两边出界），下方空间不够就向上弹
  并把高度限制在该侧可用空间内。药丸里不显示「N 个活跃会话」文字（手机宽度紧张），只保留状态点与计数。
  默认位置在右侧、与对话头部的「对话 / 轨迹」tab 同一行（`PILL_DEFAULT_TOP`，想上下挪改这个常量）。
- **药丸最右侧有全屏按钮**：点一下进入全屏、再点退出（浏览器 Fullscreen API，`fullscreenchange` 同步图标）。
  iPhone Safari 不支持非 video 元素全屏，这种情况下按钮自动隐藏——不是坏了，是浏览器没这能力。
- 手机上的浮动胶囊是插件自己挂的 ReactDOM 实例，拿不到侧栏槽位的 `useSessions`；宿主因此额外提供
> `/dingo.sessions`（`sessionController.list()` 的紧凑清单，5s 一份、上限 200 条），浮层靠它补会话、
> 补标题，所以手机面板同样能看到纯草稿会话。

---

## 待处理（🔖）

给"还没开始、但不想忘"的会话一个显式标记——比草稿低一档，比等待后台高一档。

| 想做的事 | 在哪里点 |
|---|---|
| 标记 / 取消标记 | 会话头部的书签按钮、卡片悬停后的书签、卡片右键菜单 |
| 移出待处理 | 再点一次实心书签，或右键「移出待处理」 |

- 面板里单独一段「待处理 · N」，位置在草稿卡之后、等待/执行分组之前；没有标记时整段不出现。
- 打开会话**不会**自动移出——"看一眼"不等于"做完了"；只有完成、取消、归档或删除才结束。
- 标记存在宿主（`/dingo pending`，`~/.dsh/dsh-dingo/pending.json`），Chrome / Lite / 手机浮层
  共享同一份，最多 50 条；localStorage 只作首屏缓存。
- 已标记的会话如果本来就有草稿，或升到待阅读/疑问/异常，会先按那些更高档位显示（书签保留），
  处理完自动回到待处理段。

---

## 卡片怎么用

> 位置说明：DSH 是三栏布局——**左侧边栏**（工作区/会话列表、设置）｜**中间会话列**｜**右侧详情列**。
> 统计胶囊（全宽条）位于**左侧边栏的底部**，是 footer 区最上面的一行独立横条：在**底部功能按钮**（如 Cordis 面板图标）的**上方**、**设置按钮**（齿轮）的**上方**。

- 左侧边栏底部会看到一条**独立全宽横条**（统计胶囊）：**独占一行**，位于底部功能按钮（Cordis 面板等，换行排在它下面）与设置按钮之上；显示当前活跃会话的状态统计——
  - 异常红点+数量 / 疑问橙点+数量 / 执行中 spinner+数量 / 中间输出 / 等待后台 / 正常计数（图标紧贴数字，单元间留空隙）；
  - 有需要处理的状态时整条呼吸/辉光闪烁（异常最快最猛）；
  - 右侧显示「N 个活跃会话」。
  - **空态补位**：没有任何活跃会话（如刚重启、事件还没产生）时横条常显，显示灰点 + `0`，点开面板显示「暂无活跃会话」——不会凭空消失。
  - **加载即显示**：无需等新事件——执行中 / 待你回答 / 已完成未读 / 草稿 / 后台任务等状态由客户端从会话快照直接判定，host 事件到达后自动合并去重。
  - 会话头部操作行保留：工作区名称标签、`Rename` 按钮（自动命名）。
- **鼠标一进入统计胶囊就立即展开**详细卡片面板（面板从横条向上弹出，没有悬停延迟）：
  - 第一行：工作区名（如有未完成后台任务，会显示小 spinner + 数量）；
  - 第二行：对话名；
  - 不同状态不同颜色；
  - 点击卡片直达对应对话；
  - × 关闭仅移除本次卡片；
  - 面板右上角有图钉按钮：空心灰 = 未锁定，实心橙 = 已锁定。
- **关闭节奏**（未锁定时）：
  - 鼠标离开胶囊/面板约 2s 后收起（给手滑留缓冲）；
  - 面板里连续 5s 没有任何动作（不移动、不点击）自动收起；
  - **点面板外的任何地方立刻收起**——点侧栏的账号 / 设置时不会再被卡片面板挡住；
  - 点卡片跳转到对应对话后收起。
- **锁定**：点面板右上角「锁定」后不再自动收起（移开、空闲、点外面都不收），方便连着点几个会话来回切；
  再点一次「取消锁定」或点统计胶囊即恢复自动收起。
- 横条常驻侧边栏底部，**新开 DSH / 空白首页（hero）时同样可见**；侧边栏收起为 56px rail 时压成紧凑小图标；
- 子代理 / Worker 会话不会出现在卡片清单里。

![统计胶囊](docs/assets/stats-pill.svg)

![详细卡片面板](docs/assets/card-panel.svg)

---

## 自动命名

| 入口 | 方式 |
|---|---|
| `Rename` 按钮 | 独立调用 DeepSeek V4 Flash 生成标题 |
| 对话内自然语言 | 主 LLM 在当前上下文生成标题后调用 `rename_current_session` 工具改名 |
| `/dingo rename` | 兜底命令，走独立 Flash 逻辑 |

生成规则：

- 只取最近 5 条用户消息；
- 中文 6~20 字 / 英文 3~12 词；
- 标题要有区分度，避免“帮我/优化/请问”等雷同前缀；
- 只输出标题本身。

---

## 可选集成

**dsh-dingo 不依赖任何其他插件。** 装上 DSH 本体就能用：`package.json` 没有 `dependencies`，
所有 `@deepseek-ai/*` peer 都是可选的。

除了 `inject` 里声明的两个服务（`connection`、`tools`），其余能力全部用 `ctx.get()` 软取，缺了只降级、不报错：

| 服务 | 用途 | 缺失时 |
|---|---|---|
| `jobs` | 后台任务结束触发提醒 | 跳过 jobs 事件源 |
| `userQuestions` | “需要你回答”状态 | 跳过 questions 事件源 |
| `llm` | 自动命名（一次独立模型调用） | `Rename` 与 `/dingo rename` 提示命名不可用 |
| `commands` | `/dingo on\|off\|status\|dnd\|rename` | 不注册斜杠命令 |
| `webServer` | 手机浮层用的 `/dingo.sessions` | 不挂 RPC 路由；卡片、声音、命令照常 |
| `taskswarm` | 会话的蜂群/等待状态 | 卡片回退到宿主状态 |

### 与 TaskSwarm（蜂群）配合

dsh-dingo 可以和 [dsh-taskswarm](https://github.com/february2015/dsh-taskswarm) 配合：

- TaskSwarm 通过标准 Cordis 服务暴露 `ctx.get('taskswarm')`；
- dsh-dingo 会读取其中的活跃批次；
- 如果某个主对话发起的蜂群还在跑，即使主对话已经完成，卡片也会显示**等待后台/子任务/蜂群**状态；
- 这样你在卡片面板里就能看到“主对话已完成，但蜂群还在跑”的未完成状态。

两个插件可以独立使用，也可以组合使用。

---

## 命令

```
/dingo on|off        # 开/关提醒
/dingo status        # 查看开关、DND、队列状态
/dingo dnd [on|off]  # 免打扰
/dingo rename        # 自动命名当前对话（兜底）
```

---

## 安装

```bash
# 本地源码安装（开发）
dsh plugin --profile web add /path/to/dsh-dingo

# 或 npm 安装（发布后）
dsh plugin --profile web add dsh-dingo
```

DSH profile 通过 `link:/path/to/dsh-dingo` 指向本仓库时，重启 DSH 后生效。

---

## 配置

```yaml
- id: dsh-dingo
  config:
    enabled: true
    feedback:
      toneStyle: soft          # 其他对话的提示音档位（当前对话固定 crisp）
      dnd: false
      dedupeWindowMs: 10000
      quietHours: { start: '', end: '' }   # 静音时段，结束后自动补播
    # systemNotify: true
    # systemNotifyBaseUrl: ''  # 留空 = 自动取宿主地址（0.2 的端口是随机的）
    appearance: auto           # auto 跟随宿主主题；light/dark 为逃生口，强制插件自身明暗
```

> `/dingo on|off` 只影响运行时（重启回默认），目前不写 settings；`off` 时统计胶囊也一起隐藏。

### 配色跟随宿主主题

- 卡片/胶囊/面板的结构色全部走宿主契约 token（`--dsw-alias-label-primary`、`bg-layer-1/2`、`bg-overlay`、`border-l1/l2`、`state-*-primary` 等），浅色、深色和第三方主题（如 Bloom）切换时自动跟着变，不需要写死两套样式。
- 宿主没有 token 的三类私有语义色（草稿紫、等待青、中间输出水蓝）按解析后的明暗各取一档字面色；文字用 `#1f2937`/`#e8e8e8`、次要文字 `#5b6472`/`#9aa3b2`，测试里用 WCAG 对比度兜底。
- 明暗探测优先 `ctx.theme.getTheme().active.colorScheme`，旧宿主降级看 `body[data-ds-dark-theme]`；插件不写宿主的主题属性、不读别的插件私有变量。
- `appearance: light|dark` 时插件完全改用自身字面色（不引用宿主 token），用于宿主主题配色异常时临时固定显示。

---

## 开发

```bash
npm install
npm run typecheck
npm test
npm run verify
```

更多实现细节见 [docs/v2-features.md](docs/v2-features.md) 和 [docs/dsh-plugin-dev-tips.md](docs/dsh-plugin-dev-tips.md)。

### 打包与插件展示元数据

npm 包里带着市场展示需要的文件：`icon.svg`（顶层 `icon`，同时导出 `./icon`）、
`locale/en.json` + `locale/zh.json`（`meta.title`、`meta.description`、`meta.detail`）、
`docs/` 下的两份详情文档与配图，以及 `screenshots.json`。图标要 ≤256 KiB；详情文档只有一行图片、
≤1 MiB，图片与其同目录。

`@deepseek-ai/*` 的 peer 范围按已发布的预发布线逐条枚举。node-semver 只允许宿主预发布版本命中
“比较符元组与它 `major.minor.patch` 完全一致且自带预发布标签”的范围，所以宽泛的
`>=0.1.0-rc.6 <0.3.0` 会静默排除 `0.2.2-rc.5`；宿主发新预发布线时补一个分支即可。
所有 peer 都是可选的，范围不匹配不会让 `npm install` 失败。

## License

MIT
