# AGENTS.md

本文档用于约束本项目中的 AI / 自动化开发行为。开发时优先遵循本文件，其次遵循用户当前消息。

## 基本原则

- 先读现有代码，再动手修改，优先沿用项目已有结构和写法。
- 写代码保持最少行数，能简单实现就不要引入复杂抽象。
- 标准格式、协议、解析、压缩、加密、日期等通用能力优先使用成熟稳定的库，不要手写底层实现，除非用户明确要求或项目已有实现必须沿用。
- 不要为了“兼容更多场景”写大量分支，只实现当前明确需要的功能。
- 项目尚未上线，不需要兼容旧数据；表结构或字段调整时直接按新设计修改，不写旧字段兼容、数据迁移兜底或删除旧表的清理逻辑，除非用户明确要求。
- 每次写完代码，需要执行与改动相关的语法检查和测试；涉及可运行应用时，默认执行 `docker compose -f .\docker-compose.local.yml up -d --build` 完整构建并启动，再验证容器状态、关键接口和页面。若受环境或外部依赖阻塞，需要记录实际错误和已完成的验证。
- 不要改无关文件，不要顺手重构。
- 如果工作区已有用户改动，不要回滚，不要覆盖；只在必要范围内追加修改。

## 反复提醒沉淀

- 如果开发过程中总是遇到某个问题，或者用户反复提醒同一个注意事项，需要把该注意事项补充到本文件。
- 补充时写成明确、可执行的规则，避免只写模糊描述。
- 新规则应放到最相关的章节；找不到合适章节时放到“项目注意事项”。

## 后端规范

- 后端使用 Go + Gin + GORM。
- `handler/` 只处理 HTTP 入参、调用 service、返回 `OK` / `Fail`。
- `service/` 放业务逻辑、默认值、校验、时间、ID、鉴权等处理。
- `repository/` 只做数据库访问和 GORM 查询。
- `model/` 只定义数据结构、枚举和简单模型方法。
- 列表接口优先沿用 `model.Query`、`Normalize`、分页和标签筛选方式。
- 业务接口保持 `{ code, data, msg }` 的响应结构。
- 新增数据表时同步更新 `docs/backend-database.md`。

## 前端规范

- 前端使用 Next.js App Router、React、TypeScript、Ant Design、Tailwind、Zustand。
- 编写 Ant Design 相关代码时，参考 https://ant.design/llms-full.txt 理解组件 API、示例和设计规范，并优先结合项目当前 antd 版本与既有写法。
- API 请求统一放在 `web/src/services/api/`。
- 全局或跨页面状态优先放在 `web/src/stores/`。
- 已经放在全局 store 或全局 hook 中的状态/动作，组件需要时直接使用对应 store/hook，不要为了“纯组件”层层透传 props；避免一个组件传递过多参数。
- 全局组件、全局常量、全局配置等全局性质的内容不要作为 props 或参数层层传递；哪里需要就在哪里直接从对应全局入口获取。
- 多个页面重复出现的 UI 副作用动作，例如复制文本并提示、下载并提示、统一确认弹窗，优先抽成 `web/src/hooks/` 下的全局 hook；不要放进 store，除非它确实是需要共享/订阅的状态。
- 画布相关状态和组件放在 `web/src/app/(user)/canvas/` 内部。
- 页面里只有一个主业务组件时直接写在 `page.tsx`，不要单独拆 `Manager` 组件再传一堆 props。
- 不要新增只做简单转发的组件，例如只 `return <X>{children}</X>` 或只换个名字透传 props；直接在使用处使用真实组件或把逻辑写进当前文件。
- 页面私有 hook 放在对应页面目录下，例如 `admin/assets/use-admin-assets.ts`；只有多个页面真实复用的 hook 才放到外层 `hooks/`。
- 管理后台页面私有组件放到各自页面目录的 `components/` 下，例如 `admin/assets/components/`、`admin/prompts/components/`；不要为了单页面使用放到 `admin/components/` 共享目录。
- 管理后台主题、背景、卡片阴影、表格配色等统一在 `web/src/lib/app-theme.ts`、`AppProviders` 或必要的全局 CSS 作用域中配置；页面私有组件不要自己写 `dark ? ...` 主题分支。
- Ant Design 的 Dropdown、Menu、Select、Cascader、TreeSelect 等弹层背景、悬停态和选中态颜色统一通过 `web/src/lib/app-theme.ts` 的全局 Alias Token 与组件 Token 配置；不要在业务组件内为单个弹层覆盖颜色。
- 组件优先使用函数组件和现有 hooks，不新增大型状态管理方案。
- UI 图标优先使用 `lucide-react` 或项目已经使用的 Ant Design 图标。
- 页面文案保持中文。
- 不要在组件里堆太多无关逻辑；复杂逻辑优先抽成同目录工具函数或小组件。
- 样式优先由组件自己管理；组件私有样式优先使用 Tailwind className 或少量内联 style，不要为单个组件新增大量全局 CSS。
- 全局 CSS 只放基础变量、全局重置、跨页面通用样式和少量第三方组件必要覆盖；不要在 `globals.css` 堆页面私有样式。
- 代码尽量短小直接，少拆不必要组件，少做多层 props 传递，避免为了抽象堆出更多代码。
- 前端业务数据需要浏览器本地持久化时，默认使用 `localforage`；`localStorage` 只用于极小的简单配置，不要用来保存业务列表、生成记录、图片、base64 或大 JSON。

## 画布 UI 规范

- 做 canvas 前端 UI 时必须遵循当前画布主题。
- 优先使用 `canvasThemes`、`useThemeStore` 或 Ant Design `ConfigProvider` token。
- 不要硬编码黑白、stone、slate 等颜色导致浅色/深色主题不一致。
- 全站色值只有 `web/src/lib/design-tokens.ts` 一个来源；新增颜色先加到那里，再通过 CSS 变量、antd token 或 `canvasThemes` 使用，不要在组件里写十六进制色值或 `dark:` 双写。
- 主题语义类统一用 `bg-surface`、`bg-surface-hover`、`bg-subtle`、`bg-accent-solid`、`text-fg`、`text-fg-muted`、`text-fg-faint`、`text-accent-solid-fg`、`border-line`、`border-line-strong`；不要再用 `stone-*`、`neutral-*`、`zinc-*`。
- 状态语义色（成功、警告、错误）可以使用 Tailwind 颜色，例如 `text-emerald-600`、`text-red-600`，这些不属于主题色。
- antd 会注入未分层的 `:where(.css-xxx) a { color: var(--ant-color-link) }`，它优先于 Tailwind 工具类和 `@layer base`；需要改链接颜色时写在 layer 之外，或用 antd token。
- 另有一条未分层的 `input, button, select, optgroup, textarea { color: inherit }`，同样优先于 `@layer utilities`，因此 `<button>` 自身写的 `text-fg`、`text-accent-solid-fg` 这类颜色类**不生效**（背景色 `bg-*` 正常）。按钮或链接样式的按钮需要文字色时，把颜色类写在内层 `<span>` 上，图标色写在内层 `<svg>` 的 className（lucide 直接给 `className`），不要指望 `<button>` 上的 `text-*`。排查时用 `getComputedStyle` 对比 `<button>` 与 `<span>` 的实际 `color`，不要反复调 class。
- 验证主题切换必须在页面加载前写入主题（例如 Playwright 的 `addInitScript`）；页面加载后再改 class 只会改 CSS 变量，antd 组件仍停留在旧主题。
- 新增画布按钮、弹窗、浮层时，尽量复用已有工具栏、节点面板、Modal 的视觉风格。
- 节点设置通过 Portal 挂载的浮层必须标记 `data-canvas-node-panel`，避免被画布的外部点击监听误关闭；修改关闭逻辑时同时验证浮层内部选项可操作和点击空白处可关闭。
- 画布顶部工具栏和状态信息优先采用极简扁平风格：无边框、无阴影、无胶囊背景，融入整体背景，弱化按钮感，仅保留轻微 hover 反馈，保持简洁现代、低视觉重量。
- 图片节点尺寸逻辑要尊重原始比例，除非功能明确要求自由变形。
- 批量生成、多图展示、助手面板等画布交互要尽量简洁，不要占用过多画布空间。

## 文档规范

- README 保持简洁，只放项目介绍、核心功能、快速开始和文档入口。
- `docs/index.md` 放给 AI 使用的文档索引，不要再放到 `docs/content/docs/` 内容目录里。
- 详细功能介绍写到 `docs/content/docs/overview/features.mdx`。
- 后续待办写到 `docs/content/docs/progress/todo.mdx`。
- 已实现但还需要用户测试确认的事项写到 `docs/content/docs/progress/pending-test.mdx`。
- `docs/content/docs/progress/pending-test.mdx` 用来记录这个版本实际做了哪些可测试变更；`CHANGELOG.md` 的 `Unreleased` 只保留对这些变更的版本级归纳，避免逐条照搬实现细节。
- 每次 todo 事项完成后，先从 `docs/content/docs/progress/todo.mdx` 移到 `docs/content/docs/progress/pending-test.mdx`，不要直接写进正式功能说明；用户确认测试通过后再更新 `docs/content/docs/overview/features.mdx`。
- 每次任务完成前，都要根据实际变更检查并更新 `docs/content/docs/progress/todo.mdx` 和 `docs/content/docs/progress/pending-test.mdx`；如果功能或待办没有变化，也要确认无需修改。
- 接口响应规则写到 `docs/content/docs/backend/api-response.mdx`。
- 数据库结构写到 `docs/content/docs/backend/backend-database.mdx`。
- 文档不要写过期日期；除非用户明确要求记录具体时间。

## 发版本流程

- 发版本时，先把 `CHANGELOG.md` 的 `Unreleased` 变更整理成新的版本记录，并保留空的 `Unreleased` 标题。
- 按当前版本号提升一个版本，更新根目录 `VERSION`。
- 将当前未提交的代码全部提交到 Git。
- 提交完成后，给当前提交打最新版本号对应的 tag，例如 `v0.0.5`。
- 发版本流程中不要执行编译、测试或构建，除非用户明确要求。

## PR 审查与处理

- 审查 PR 时必须把“需求价值”和“实现质量”分开判断，分别给出结论；实现差不等于需求不需要，需求有价值也不等于当前代码可以合并。
- 需求价值需要单独结合项目方向、用户场景、现有能力和后续规划判断；无法从项目上下文确定是否需要时，必须询问用户，不得仅凭代码质量、作者或改动规模推断需求不需要。
- 实现质量重点检查正确性、安全性、改动范围、重复代码、无关文件、现有结构复用、可维护性、测试与文档以及与最新 `main` 的冲突。改动几十个文件、疑似 AI 批量生成、重复代码多只能作为重点复核或拒绝当前实现的信号，不能单独作为放弃需求的依据。
- 对“需求有价值但实现不合格”的 PR，优先考虑要求作者修改、提取可用思路后自行重做，或把需求保留到 issue/todo；不要直接把需求一起否定。
- 建议关闭 PR 前，必须先向用户分别说明需求价值、实现质量、可保留的思路和建议处理方式，并取得用户明确确认；批量关闭时也要让用户能看清每个 PR 的需求是否仍需保留。
- 可以先在独立分支审查、修复、测试和准备提交；任何合并进 `main` 的操作都必须先说明修复内容、测试结果、风险与冲突，并取得用户明确同意。需要 force-push PR 作者分支时也必须提前说明影响并取得同意。

## 项目注意事项

- 前后端约定的请求包裹结构（例如画布保存的 `{ project: {...} }`）必须在服务端按同样结构解包后再处理；新增或修改写接口时先确认前端实际发的 envelope，不要把包裹结构当成项目字段直接绑定，否则会静默写入零值覆盖真实数据。
- 图片内容拒绝响应可能在外层标记 `outcome: content_refused`，具体原因位于 `result.message/refusal`；解析时先读取具体原因，最后才使用默认拒绝文案，并验证同步与异步路径、原始日志保留及禁止自动重试。

- 新增或调整超时、重试次数、大小限制、并发上限等会改变实际行为的边界值前，必须先向用户说明适用环节、默认值和失败后的处理方式，并取得确认；不要把经验值当成纯内部实现静默加入。
- 当前画布项目和“我的素材”主要保存在浏览器本地，不要在文档中误写成已支持云同步。
- 当前 AI API Key 存在浏览器本地，并由前端直接请求 OpenAI 兼容接口；涉及安全说明时要写清楚。
- Docker 静态资源路径目前仍是待办项，文档中不要过度承诺生产部署已经完全验证。
- Agent 对话消息必须同时按 `threadId`、`turnId` 和 `itemId` 归属；实时事件只用于补充未物化的 turn，历史快照成为权威后不得重复合并同一条消息。
- Agent 通信协议版本与消息存储版本必须独立管理；消息存储格式升级时必须先备份再迁移，遇到未知版本、损坏清单或冲突备份时拒绝覆盖原文件，不得按记录数量或文件大小静默裁剪历史元数据。
- 本地启动或浏览器验收时不要关闭用户已经打开的浏览器窗口或标签页；需要自动化验证时使用独立测试页面，避免打断用户当前页面和对话状态。
- 画布视口（平移/缩放）性能已有实测基线，优化前先确认瓶颈再动手：
  - 常规使用（可见节点 6～42 个）平移中位帧约 16.7～20ms，已经满帧，不要为此重构视口。
  - 极端场景（200 个节点同时可见、缩放到 0.05）中位帧约 51ms，瓶颈是浏览器光栅化（CPU profile 里 `(program)` 占 65%），不是 React 重渲染。
  - 已证伪的方案不要重复尝试：给视口容器加 `contain: paint` 必须配合缩小容器尺寸才有收益，但会裁掉画布外节点导致命中测试失效；容器放大到 10000x10000 反而更慢；给节点加 `content-visibility: auto` 会让可见节点多付判断成本，实测更慢。
  - 画布节点的命中测试依赖完整的绘制区域，任何 `contain`/`content-visibility`/裁剪类优化都必须实测「点击节点能否选中」，用 `document.elementFromPoint` 校验 `closest("[data-node-id]")` 命中，不能只看帧率。

- 用 PowerShell 处理本项目路径时必须加 `-LiteralPath`：Next 的动态路由目录名带方括号（如 `app/api/prompts/resources/[id]/content`），不加 `-LiteralPath` 时 `[id]` 会被当成通配符，导致 `Test-Path`／`Get-ChildItem`／`Remove-Item` 匹配不到真实文件。清理目录前尤其要确认，否则可能把「判定为空」的生产代码目录误删。判断目录是否为空请用 `Get-ChildItem -LiteralPath <路径> -Recurse -File`。

- 验证「写」类接口（PUT/PATCH/DELETE）时，必须使用专门的测试账号，不要用 `admin` 或其他承载真实数据的账号，也不要直接对自己的账号调用会整体覆盖数据的接口（如 `PUT /user/assets` 会把素材库整份替换）。这类接口没有版本回滚，本地库也没有备份与 WAL 归档，误覆盖后无法恢复。确需用真实账号验证时，先导出相关表数据。
