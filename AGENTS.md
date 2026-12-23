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

## 生成任务与计费测试策略

- 改「任务终态 / 点数结算 / 调度选择 / 计费解析 / 下载与取消」这类逻辑时，不能只靠容器手工构造时序验证，也不能只测纯函数：必须补可重复执行的自动化用例。本项目已发生三轮外部复核都在同一处挑出问题（修了主路径后，同一函数里另一条分流分支仍漏结算），根因就是这些分支当时无法在测试里复现。
- 结算类逻辑用内存 SQLite 跑真实 SQL：`internal/service/memory_db_harness_test.go` 的 `openMemoryDB` 提供独立内存库（每个用例唯一 DSN，避免 `file::memory:` 在同进程共享导致「单独跑通过、全量跑失败」）。断言要落在 `status`、`refunded`、`settled_success`、余额和退款流水条数上，不要只断言函数返回值。
- 调度类逻辑要断言「谁被认领、谁没被认领」，而不是只测辅助函数：`dispatchOnce` 的正确性在 SQL 的 `Where`/`NOT IN`/`Order`/`Limit` 组合里，纯函数测试覆盖不到写错层级这类问题。
- 计费解析用两张表驱动：一张「畸形输入必须拒绝」（重复不一致字段、非法/冲突/超界值、地址与请求体不一致），一张「正常输入必须通过」（同值重复、单一合法值、缺省值、imageSize 计价上下文），防止收紧校验时误伤正常调用。
- 下载/取消类逻辑用 `httptest` 起真实上游验证时序：取消必须中断、空内容必须失败、私网地址与重定向目标必须拒绝。
- 有些限制是编译期常量（如 `MaxRemoteMediaBytes = 500MB`），测试里改不了也不要去改：改为验证判定函数本身，或在需要大内容的场景说明覆盖方式，不要写「改了常量才能跑」的用例。
- 内存夹具不要依赖 PostgreSQL 专有语法（`::jsonb`、`ON CONFLICT`、`config_json::text`）：Settings 写入走的是 PG 专有 SQL，测试里改用直接注入缓存，而不是放宽产品 SQL 去兼容 SQLite。
- 本环境 `CGO_ENABLED=0`，`go test -race` 无法运行；不要因为跑不了 race 就跳过并发相关用例，改用「真实 SQL + 真实 HTTP 时序」覆盖。

## 项目注意事项

- 前端测试（`web/tests`）不在 `tsconfig.json` 的 `include` 里，`npx tsc --noEmit` **覆盖不到**，改接口前缀、改类型字段、删模块时都必须手动同步测试：① 接口路径以 `/go-api` 开头（Next rewrite 转发到 Go），不要再写 `/api/...` 断言；② `ChannelModel` 的能力字段是数组 `capabilities`，不是单数 `capability`；③ 删除 `web/src` 下的模块后必须全仓搜 `web/tests` 的 import；④ 不要用 `test.skipIf` 把引用已删除模块的用例永久挂起——那种用例设了环境变量也必然在 import 阶段崩溃，属于僵尸测试，应直接删除；⑤ 跑完 `npx --yes bun test` 必须 0 失败，不要用「与基线一致」当借口留下失败用例。
- 候选渠道重试只允许发生在「生成任务还没提交成功」阶段：提交阶段失败（凭据不可用、429 待处理超限、后端 5xx、用户模型无对应分组）才换下一个候选；任务一旦提交（服务端已扣点，失败会退点）后的失败（执行超时、排队超时、上游报错、内容拒绝）一律不换候选重跑，否则用户要白等一整轮。快速创作页的图片、局部修改、记录内重试、视频、音频、文件，以及画布图片/视频节点都必须遵循同一语义。
- 计费参数绝不能用「兜底值」静默通过：时长冲突（`seconds` 与 `duration` 不一致）、超限、非法、地址查询参数与请求体不一致时必须报错拒绝；模型要以实际路由来源为准（Gemini 用 URL 路径里的模型），请求体另写不同模型就是冲突。兜底成 1 秒或采信请求体模型会让上游实际执行与扣费脱节，用户可据此少扣点数。
- 计费上下文字段必须与真实档位来源同步：Gemini `generationConfig.imageConfig.imageSize` 命中时，必须同时把图片计价上下文标为真，否则计价函数会跳过「清晰度|质量」档位价退回基础价，正常的高清出图就会少扣费。改这类解析后要用真实渠道协议做一次端到端扣费核对，而不是只跑单元测试。
- 扣点必须与「业务实体落库」在同一个事务里：创建生成任务时，扣点流水、余额更新与 `generation_jobs` 插入要一次提交，分两次写会留下「扣了点、没有任务」的孤立消费——重启没有任务可恢复，也没有入口补偿。实现方式：`CreditService` 保留事务外的 `Charge*` 供其它调用方使用，另提供 `ChargeForGenerationInTx(tx, ...)`，内部的价格查询、候选校验、扣款全部走同一个 `tx`（不要在外层事务里再调会自己开事务的方法，那等于没合并）。入队失败时不要再用「补退款」兜底，事务回滚本身就是补偿。回归用例要注入 `generation_jobs` 插入失败，断言「无消费流水 + 余额不变」，只断言返回错误会漏掉。
- 退款与产物清理必须能跨重启补偿：退款在事务里提交，产物删除在事务之外，删失败只留日志的话，任务已是终态、恢复流程只扫 `queued`/`running`，残留就永久留在素材库里（退款了还能拿到结果）。因此任务落失败/取消时要在**同一事务**里写 `cleanup_pending` 标记，启动恢复先按标记重试清理（按 `job_id` 反查产物），全部删除成功才清标记；仍失败则保留标记等下次启动，绝不重复退款。回归用例用 SQLite 触发器挡住 `DELETE FROM user_files`，验证「首次退款成功但删不掉 → 再次启动清空且只退一次」。
- 恢复流程里「查询失败」不得等同于「查不到」：按 `job_id` 反查产物、校验产物是否齐全这两步，数据库报错时返回的必须是错误，不能退化成 `nil` / `false`。否则恢复会把「可能存在的产物」当成「没有产物」去退款，或把完整结果当成「不完整」去删除。正确做法是查询失败就保持 `running`、不退款不清理，等下次启动重试；只有查询成功且结果为空/确实缺键，才允许走退款分支。清理阶段要用退款前已经查到的产物清单，不要在退款之后再查一次——那次查询失败就再也拿不到键。回归用例要注入 `user_files` 查询错误，断言任务仍为 `running`、无退款流水、产物未被删除。
- 「产物已保存」必须自带可重启查询的任务归属：产物键是在结算前才写的，靠它兜底仍有一个窗口——产物已落库、产物键还没写就崩溃或在写库时失败，重启就找不到任何产物凭据，只能退款，已保存的文件却仍能被用户取走。因此 `user_files` 必须同时写入 `job_id`（与文件内容同一个事务，见 `SaveInput.JobID`），重启按 `job_id` 反查：查得到但无法确认完整时，退款并把这批产物一并删除；查得到且产物键齐全时按第七轮规则补成功结算。新增任何保存生成产物的路径都要传 `JobID`，否则这条兜底对该路径无效。
- 重启恢复必须优先补成功结算，且产物键要在结算前持久化：产物已经保存、结算事务却回滚时，若不在结算前把产物键落库，重启就拿不到任何「产物已存在」的凭据，只能把任务判失败退款——变成「点数退了、结果还在」。正确顺序是先落库产物键再结算；重启时按产物键校验存储里每个键是否都在，齐全就补成功结算（不退款、结果照常交付），缺失才按失败退款并清理残留；结算写入仍失败时保持 `running` 等下次启动重试，不要用退款或删除来收尾。异步任务若已有持久化产物，恢复时不得重新轮询下载，否则同一结果会被再存一遍。回归用例要覆盖三种判定：产物齐全、产物缺失、结算仍失败。
- 结算事务失败不能等同于「结算未生效」：成功结算用条件更新，事务因数据库错误回滚时任务仍是 `running`——此时既没结算成功也没退点。绝不能把它当作「已被其它路径裁决」去清理产物，那会让用户既拿不到结果又损失点数。正确做法是按终态分流：`succeeded` 保留产物；`failed`/`cancelled` 清理产物；`running` 补一次失败结算把点数退回，确认真的落到终态后才清理；补结算多次仍失败时保留产物并记录，不要用删除来「收尾」。回归用例要注入数据库错误（一次性错误与持续错误两种），断言终态、退款流水条数与产物去留。
- 同一份产物只能转存一次：需要按语义角色（`primary_url` / `zip_url`）解析结果的任务，必须在通用「按下标取地址」循环之前分流，不要先跑通用循环再跑角色转存——那会把同一份产物下载保存两遍，第二批覆盖结果列表后第一批存储键丢失（失败/超时退款或主动取消清理时清不掉），上游地址只能用一次时还会把已成功取得的主文件判为失败。本项目已发生：文件任务成功时留下 4 条文件记录而任务只登记 2 份。回归用例要断言「每个地址的下载次数」和「落库条数」，只断言终态发现不了重复转存。
- 失败/自动超时退款后，或用户主动停止（不退点）后，必须清理「已经保存下来的产物」，清理点要放在**终态裁决之后**，不能只放在保存函数内部：保存函数的 ctx 检查通过之后、`runJob` 决定退款退出之前，产物已经写进 `user_files` / `user_resources`，任务却判为已取消（不退点）/失败并退点，用户仍能从素材库拿到这份内容。本项目已连续两轮在同一处返工：第一轮只修了保存函数内部，第二轮才补上「裁决为取消/失败时按结果条目统一清理」，并以「成功结算后复核最终状态、只有真的 succeeded 才保留产物」保证不误删正常结果。
- 多产物任务要单独验证「部分成功」的清理：逐个转存结果时，如果第一个已保存、第二个下载期间被取消，循环顶部的 ctx 检查已经过去，转存失败只会 `continue`，于是已保存的那部分被留下。必须在单次转存失败后补一次 ctx 判断，命中取消/超时就清理已保存条目并返回。这条是靠真实端到端（上游返回一快一慢两个结果地址）才暴露出来的，单元测试没有覆盖。
- 生成任务的取消必须贯穿整个执行链：排队取消要用「status 仍是 queued」的条件更新，命中失败说明已被调度认领，必须回落到取消执行上下文；执行中取消必须同时写 `cancelled` 终态并与成功结算的条件更新互斥（只调 context cancel 改不了数据库 `running`，结算前必须同时检查 `ctx.Err()`）；下载/转存必须一路传任务 context（`Import`→`Download`→`NewRequestWithContext`）。否则会出现「已取消但未正确核销消费/仍按成功扣费」或「取消状态与产物、结算不一致」。
- 上传/下载类限制不要只用 `io.LimitReader(上限)`：读满上限会正常 EOF，无法区分「刚好读完」与「被截断」。必须多读 1 字节判断超限并明确失败，否则截短的媒体仍能通过校验被当成功保存。
- 调度排队任务时，候选窗口必须在 SQL 里先排除已达单用户并发上限的用户，不能「先取 N 条再跳过满额用户」：否则队首全属于某个满额用户时，后面本该能跑的用户永远进不了窗口，全站有空闲槽位却只跑一个任务。
- 前端等待上限必须按服务端可配置上限取值（排队 24h + 执行 12h），且「前端不再等」绝不等于「任务失败」：任务可能仍在服务端排队/执行并最终结算，判失败会清掉 jobId、页面长期显示失败、用户重新生成还会二次扣费。超时到期要带独立标识保留 jobId 与可恢复状态，与「后端明确返回终态失败」严格区分。
- 前端「任务查询失败」不等于「任务生成失败」：任务已在服务端扣点执行，一次网络抖动/5xx 就判失败会清掉 jobId，页面显示失败而后台照样出图扣费且刷新无法续查。只能由后端明确返回终态才算失败，查询异常要保留 jobId 继续重试；新增的恢复入口也必须复用带重试的轮询，不要先自己直接查一次。
- 画布任务的候选解析、参考图校验等异步准备完成后，以及真正建任务前，必须复查停止信号。POST 发出前先保存 `generationOperationId` 与 `generationSubmissionPending`；`handoff.requestStarted` 只能在真正 fetch POST 前、且 `savePendingGeneration` 已完成并复查 `signal.aborted` 后的 `onPostStarted` 回调标记，不能在调用 `request()` 前或仅进入 `createGenerationJob` 时提前置 true（否则异步准备参考图/请求体或保存快照期间停止会被误判为已发出并进入取消待确认）；异步生成回执通过同一页实例共享的 handoff（`projectId/nodeId/operationId/jobId`）供新画布实例接管。停止后的取消确认必须保留任务 ID 与 `generationCancellationPending`，直到服务端明确终态；只有同一操作版本可应用取消结果。正常等待、手动刷新、恢复轮询和切页回传必须在节点更新时核对 `jobId` 与 `generationOperationId`，外层不得再次无条件写回。回归须覆盖旧刷新晚于新动作、连续查询失败后恢复、POST 回执前切页、取消确认中切页以及新操作开始后旧回执迟到。
- 删除画布节点和切页卸载必须分开处理：删除时释放该节点的保存等待并中断未提交的请求，不得用共享控制器误停同批其它目标。回归同时验证候选未返回、保存未完成和已取得任务 ID 三个时机。
- 用户主动停止（`cancelled`）不退点，只有 `failed`（含自动超时、上游失败）才退款；`cancelled` 必须在同一结算事务里把消费流水标记 `settled_success=true`，后续恢复/补偿不能再退款。成功与取消竞态时，成功结算先落库则保留结果并正常扣费；取消先落库则终态为 `cancelled`、不退点，已保存但尚未完成成功结算的中间产物按未交付清理（`cleanup_pending`），不能沿用「取消必退款」。取消意图持久化在 `generation_jobs.cancel_requested`：先记意图再中断上下文，queued 被抢跑成 running 后仍须补 cancelled 结算；取消结算事务失败保持 running+意图待恢复，绝不能交给执行协程或 panic recover 降级成 failed 退款，`recoverInterrupted` 优先补 cancelled。对应回归见 `generation_job_artifact_settlement_test.go`、`generation_job_discard_test.go`、`generation_job_file_discard_test.go`。
- 执行上下文结束要区分「用户取消」和「自动超时」：用户取消由取消接口先落 `cancelled` 终态并保留消费（不退款），执行协程不该重复结算；自动超时（`context.DeadlineExceeded`）不经过任何接口，若执行协程只是 `return` 就会把任务永久留在 `running` 且不退点。凡是「拿到 ctx 错误就返回」的分支，都必须对超时补一次带 `expectStatus=running` 的失败结算。另外注意有些收尾步骤（如 `storage.Save`）不接收 ctx，超时可能恰好在它们内部发生，不能只在发起请求前检查。
- multipart 等可重复的表单字段必须消除歧义：原始请求体是原样转发给上游的，上游可能按首值或末值解析。同一字段出现多个不同取值时必须直接拒绝，不要「取第一个」或「取最后一个」——无论取哪个都可能与上游实际执行的模型/参数不一致（曾出现 `model=expensive` 后接 `model=cheap` 让计费按 cheap、执行按 expensive）。
- BYOK 免平台扣点不等于免授权：`/api/ai-proxy` 的 BYOK 写请求也必须校验 `um`、用户模型启用状态与「密钥 + 模型」候选，与生成任务共用同一校验实现；GET/HEAD 查询类请求才可跳过。代理入口自己缓存的 multipart/计费字段必须与 service 的 `ParseBillingParams` 保持同一规则（重复 `model` 首值保留、不同值拒绝），并补 handler 级回归，不能只测 service 层解析器。
- JSON 请求体不只校验 `model`：`seconds`、`duration`、`durationSeconds`、`size`、`resolution`、`vquality`、`quality`（顶层与 `parameters.*`）、Gemini `generationConfig.imageConfig.imageSize` 都要做路径级重复 key 校验（不同值拒绝、相同值可接受、`null`/空与具体值不同也拒绝）；在代理与生成任务共用的解析入口接入，不能只靠 `json.Unmarshal` 的末值覆盖。已发生第八轮复核只修 `model` 漏掉其它计费字段的返工。**跨路径同义字段也要一致**：顶层与 `parameters` 的 `size`/`resolution`/`vquality`、`quality`，以及 Gemini `imageSize` 与其它分辨率字段，两边都有值时不同即拒绝（同值、`null`/空串视为未设置接受）；**非法 JSON**（语法错误、截断、尾部逗号、尾部多余内容）必须返回 400/`ErrJobInvalid`，不能让计费解析回退 1 秒后继续转发；非计费字段重复保持宽松。已由用户确认按此策略执行。
- 生成任务入口必须校验「渠道协议 ↔ 目标接口」匹配（MJ 原生只允许原生创建/动作、MJ II 只允许 `/mj/submit/*`、Gemini 只允许 Gemini 模型动作；其余协议拒绝 MJ/Gemini 专用接口），动作任务先回源到源任务协议再校验，不能只依赖前端按协议拼 URL。上游返回的 `operation` 等计费字段属于信任边界，必须能用 `customId`/标签二次校验；提示用户「保留任务号」时必须真的把任务号返回（错误文案 + `reviewTaskId`）；读取关键配置失败必须拒绝任务，不得静默降级（例如 MJ 速度读取失败不能当成 Relax 提交）。
- MJ 原生速度不再配置在渠道密钥：由每次生成/预估请求的 `speed=relax|fast` 决定，任务落库 `generation_jobs.midjourney_mode` 并在视图返回 `midjourneyMode`；Fast 价格 = 现有 Relax 价格（基础价/档位/HD/动作价/按秒） × 用户模型 `mj_fast_multiplier_bps / 10000`（默认 2.00，范围 1.00–10.00，向上取整），不再让管理员建两把密钥/两个用户模型。动作任务继承源任务速度、不采信客户端对动作传的 speed；BYOK 不扣平台点但上游仍写 mode；提示词里的 `--fast/--relax/--turbo` 与 body `mode` 不可信（服务端剥离/覆盖）；非原生协议传 `fast` 必须拒绝。不要再把「MJ 速度」字段加回渠道凭据或后台密钥表单。
- 多产物任务不能靠数组下标推断语义角色：解析上游响应时把 `primary_url`/`zip_url` 这类字段角色一并保留，缺少必需产物时按失败退点。曾出现上游只回 `zip_url`、ZIP 成为 index 0 被标成 primary 并按成功收费。
- 前后端约定的请求包裹结构（例如画布保存的 `{ project: {...} }`）必须在服务端按同样结构解包后再处理；新增或修改写接口时先确认前端实际发的 envelope，不要把包裹结构当成项目字段直接绑定，否则会静默写入零值覆盖真实数据。
- 图片内容拒绝响应可能在外层标记 `outcome: content_refused`，具体原因位于 `result.message/refusal`；解析时先读取具体原因，最后才使用默认拒绝文案，并验证同步与异步路径、原始日志保留及禁止自动重试。

- 删除或回退某项功能后，必须全仓搜索该功能的**所有描述性文字**（CHANGELOG、docs、AGENTS.md、代码注释）并同步清理。只删代码、留下“该功能已支持”的文字，会让后续 AI 审查者据此得出错误结论（本项目已发生：密钥脱敏删除后，CHANGELOG 仍写着「用户自填密钥的渠道也能提交后端任务」，导致外部审查 AI 误判存在本地密钥渠道）。
- AI 密钥已是服务端托管：真实密钥只存在 `channels` / `channel_credentials` 加密列，`/api/shared-config` 下发给浏览器的 `apiKey` 永远是占位符 `__CANVAS_MANAGED_KEY__` 且 `managedKey: true`；不要在任何文档里写“AI API Key 保存在浏览器本地 / 前端直连”。用户侧也没有「自填渠道密钥」入口，BYOK 只走「绑定 MOAI 账号」这一条路径。历史文档中这类旧描述属于遗留错误，遇到应直接改成托管口径，不要再照抄。
- 新增或调整超时、重试次数、大小限制、并发上限等会改变实际行为的边界值前，必须先向用户说明适用环节、默认值和失败后的处理方式，并取得确认；不要把经验值当成纯内部实现静默加入。
- 当前画布项目和“我的素材”主要保存在浏览器本地，不要在文档中误写成已支持云同步。
- Docker 静态资源路径目前仍是待办项，文档中不要过度承诺生产部署已经完全验证。
- Agent 对话消息必须同时按 `threadId`、`turnId` 和 `itemId` 归属；实时事件只用于补充未物化的 turn，历史快照成为权威后不得重复合并同一条消息。
- Agent 通信协议版本与消息存储版本必须独立管理；消息存储格式升级时必须先备份再迁移，遇到未知版本、损坏清单或冲突备份时拒绝覆盖原文件，不得按记录数量或文件大小静默裁剪历史元数据。
- 本地启动或浏览器验收时不要关闭用户已经打开的浏览器窗口或标签页；需要自动化验证时使用独立测试页面，避免打断用户当前页面和对话状态。
- 画布视口（平移/缩放）性能已有实测基线，优化前先确认瓶颈再动手：
  - 常规使用（可见节点 6～42 个）平移中位帧约 16.7～20ms，已经满帧，不要为此重构视口。
  - 极端场景（200 个节点同时可见、缩放到 0.05）中位帧约 51ms，瓶颈是浏览器光栅化（CPU profile 里 `(program)` 占 65%），不是 React 重渲染。
  - 已证伪的方案不要重复尝试：给视口容器加 `contain: paint` 必须配合缩小容器尺寸才有收益，但会裁掉画布外节点导致命中测试失效；容器放大到 10000x10000 反而更慢；给节点加 `content-visibility: auto` 会让可见节点多付判断成本，实测更慢。
  - 画布节点的命中测试依赖完整的绘制区域，任何 `contain`/`content-visibility`/裁剪类优化都必须实测「点击节点能否选中」，用 `document.elementFromPoint` 校验 `closest("[data-node-id]")` 命中，不能只看帧率。

- 用脚本批量改写源文件时，禁止 `io.open(path, "w")` 之后直接 `write(list)` 这类「先截断再可能失败」的写法：一旦 write 参数或断言出错，文件已被截成 0 字节，未提交的改动全部丢失（本项目已发生：AGENTS.md 被清空，只能从 git 回到旧版本，本轮新增规则需手工重建）。正确做法是先在内存里完成全部替换、校验通过后再一次性写回，或先写临时文件再 `os.replace` 原子覆盖；批量改写前确认目标文件是否已跟踪，未跟踪的文件没有 git 兜底。
- 用 PowerShell 处理本项目路径时必须加 `-LiteralPath`：Next 的动态路由目录名带方括号（如 `app/api/prompts/resources/[id]/content`），不加 `-LiteralPath` 时 `[id]` 会被当成通配符，导致 `Test-Path`／`Get-ChildItem`／`Remove-Item` 匹配不到真实文件。清理目录前尤其要确认，否则可能把「判定为空」的生产代码目录误删。判断目录是否为空请用 `Get-ChildItem -LiteralPath <路径> -Recurse -File`。
- 浏览器上传文件走 `/go-api/storage/files`，实际经过 Next 16 的 rewrite 代理：`experimental.proxyClientMaxBodySize` 默认只有 10MB，超出会被 Next 截断并告警（前端上传进度 100% 后一直等不到响应）。改上传大小限制时必须同时检查 Next 代理上限与 Go 上传入口：Go `StorageHandler.Upload` 使用通用 `MaxUploadBytes=500MB`，不能再拿参考图 15MB 的 `MaxReferenceImageBytes` 去 `LimitReader` 所有上传（会把视频静默截断）；参考图 15MB 校验只针对 reference 来源的图片。回归至少用 >15MB 的视频通过 Next 端口（的 `/go-api/storage/files`）上传并核对数据库 bytes 与下载哈希，不能只测 Go 直连或小文件。
- 视频上传必须在服务端做浏览器兼容归一化，不能把 iOS 的 HEVC/H.265 原文件直接交给 `<video>`：`NormalizeVideoForUpload` 解析 MP4 `stsd`（`avc1`/`avc3` + `mp4a`/无音轨才原样保留），HEVC/其他编码/非 MP4 用镜像里的 ffmpeg 转 H.264/AAC MP4（veryfast CRF20、yuv420p、High、AAC 128k、faststart），原文件存 `original:<key>`（仅 `user_files`），节点元数据带 `originalStorageKey/originalBytes/originalMimeType/videoCodec/transcoded`；画布下载取原文件，预览/参考取规范化文件。前端上传后视频必须用服务端 URL（不能用本地 Blob 对象 URL，否则仍是黑屏），并把 `videoUnsupported` 传进节点；浏览器不支持视频编码不会触发 `error`，需用 `videoWidth===0 && readyState>=2` 检测后显示明确提示。转码失败要回退原文件并标记，不要阻断上传；server 运行镜像必须安装 ffmpeg（Alpine 3.21.3 的 `ffmpeg` 包带 libx264/ffprobe；本地 `alpine:3.21` tag 曾实际指向 3.20 并出现包不匹配，改 base 到 3.21.3）。
- 后台「渠道管理」和「用户模型」列表默认全部收缩；标题栏拖拽把手（`startPointerReorder`，用标题栏中点而不是整张卡片中点，避免展开的大卡片拖不动）在收缩状态也必须可拖拽排序，渠道/分组松手后把新顺序写回 `sortOrder`。折叠只卸载正文，不要把标题栏的编辑/批量操作/拖拽把手一起隐藏；用户模型组内模型行的拖拽排序与原有分组上下移按钮继续保留。
- 后台列表里用 `draft-*` 临时 id 的未保存行，任何依赖父级 id 的操作都必须先等待/复用保存结果并替换成真实 id，不能拿 draft id 调子资源接口；用户模型「新建分组→输入名称→立刻批量加模型」曾因批量弹窗持有 draft 分组而提示成功却写出孤儿模型。新建分组后要自动滚到新分组并聚焦名称输入框；后端 `SaveModel`/`SaveBatch` 必须校验 `groupId` 存在，禁止孤儿模型。分组创建 Promise 要复用，点击瞬间的 onBlur 与按钮 onClick 不能并发创建两个分组。

- 端到端验证「取消/退款/产物清理」这类会写真实数据的时序，必须在专用测试账号上做，禁止用 `admin` 或其他承载真实数据的账号：本项目已发生为复现取消时序而在真实库反复 `DELETE` 测试产物，误删管理员 1 个 `user_files` 与 2 个 `user_resources`（无备份、`archive_mode=off`，无法恢复）。做法是先注册一个专用账号（必要时临时给 admin 角色，以便通过「普通用户只能访问渠道 baseUrl 之下地址」的限制），验证完连同其 `user_files`、`user_resources`、`generation_jobs`、`credit_transactions` 一并删除。
- 清理测试数据禁止用「按数量保留」的写法（如 `DELETE ... WHERE key NOT IN (SELECT key ... ORDER BY updated_at DESC LIMIT 37)`）：`updated_at` 会被 upsert 刷新，真实数据也会排进保留区，顺序假设一错就会删掉真实记录。必须按「本次验证产生的具体 key / job id / 时间窗」精确限定删除范围，删除前先 `SELECT` 出来核对。
- 端到端验证「取消胜出后清理产物」时，必须用日志或数据证明清理分支真的执行了，不能只看「表里没数据」：取消若发生在保存之前，`Import` 会在保存前就被 context 检查拦住，保存从未提交，表自然也是空的——这种结果无法区分「修复有效」与「压根没走到那条路径」。清理分支要打日志（本项目已在 `Import` / `saveBytes` / `storeRemote` 加了「任务取消胜出，已清理已保存产物」），验证时在 `docker logs` 里确认该行出现。
- 验证「写」类接口（PUT/PATCH/DELETE）时，必须使用专门的测试账号，不要用 `admin` 或其他承载真实数据的账号，也不要直接对自己的账号调用会整体覆盖数据的接口（如 `PUT /user/assets` 会把素材库整份替换）。这类接口没有版本回滚，本地库也没有备份与 WAL 归档，误覆盖后无法恢复。确需用真实账号验证时，先导出相关表数据。

- 生成提交（快速创作、画布普通生成/重试/MJ 动作、视频/音频/文件）必须带带毫秒时间戳前缀的 `submitId`（`createSubmitId`）；前端每次明确点击一个新意图用新键，换候选/换请求内容必须生成新键；只有「已发出 POST 但未拿到 jobId」的失败重试才复用原键。提交锁/节点锁必须在第一个 `await` 之前同步占用，拿到 jobId 或明确未创建后才释放；不能再用「同参数 1.5 秒内静默忽略」。任何计时（800ms/3s/15s/30s）只改 UI 文案，绝不自动重发 POST。蒙版局部修改同样必须在创建条目前生成 `maskSubmitId` 并写入 `requestMeta.submitId`、传给 `runSlot`，换候选时生成新键；提交结果不确定时只能按条目原 submitId 只读找回，不能重新提交。保存待提交快照后、真正 POST 前若复查发现 signal 已取消，必须先 `removePendingGeneration(submitId)` 删除刚写入的 IndexedDB 快照再抛取消，不能留下孤儿 pending 记录。
- 生成任务幂等账本 `generation_job_idempotency` 与 `generation_jobs` 独立：唯一键 `(user_id, submit_id)`，存请求指纹与 job_id；`expires_at` 从 submitId 签发时间起算、与任务保留天数相同，任务清理不级联删除它，它独立按 `expires_at` 清理；清理时把本批最大签发时间写入单行 `generation_job_idempotency_watermark`，管理员之后调大保留期也不能让已清理旧键复活。`submitId` 超过保留期（或未来时间超过 5 分钟）或落在清理水位内，即使账本记录已清理也直接拒绝，不能当新提交。幂等占位、扣点、建任务必须同一事务；唯一冲突不能返回 500 或重复扣点，事务回滚后回查账本：同指纹返回原任务、不同指纹 409、原任务已清理/记录过期 410。同键重放要先于 pending 上限、扣点和 BYOK 路由检查，避免状态变化导致重放被拒或二次扣。
- 提交结果不确定（网络错误、5xx/网关错误、响应丢失、2xx 但没有 jobId）禁止换候选、改请求内容或自动重发；保留 submitId（快速创作存在请求条目 `requestMeta.submitId`，画布存在节点 `generationSubmitId`）并只读查询 `/generation/jobs/by-submit/:submitId`。明确 4xx/本地校验失败才是「可重试/可换候选」；查询 404 只代表此刻查不到，重试仍须复用原 submitId。画布同一节点普通生成/重试/MJ 动作共用 `mjActionLocksRef` 节点锁，不同节点可并行；提交中节点按钮/面板显示「准备中…」。
- 请求指纹不能直接使用 multipart 原始字节或 Content-Type 里的 boundary：FormData 每次序列化 boundary 都不同，重试会被误判成“同键不同请求”。必须按 part 字段名、文件名、part Content-Type、内容 SHA-256 做稳定规范化，并从 headers 指纹中去掉 Content-Type（原始 body/headers 仍原样存任务用于重放）。同键 409 时先按 submitId 查原任务；可以接回就接回，查不到/查询异常保持待确认，绝不能当普通候选失败换新 submitId 再建任务，以免原任务已存在时重复扣点。
- “按 submitId 只读核对”的 404 只代表此刻查不到，不能第一次 404 就判失败（POST 事务可能尚未提交）。刷新恢复/待确认节点必须用共享 `pollGenerationBySubmitId` 持续核对（失败/404/409 都继续，至少覆盖 30 秒核对窗口）；明确 410 才提示过期，窗口结束仍未查到才显示无法确认。快速创作和画布必须共用同一个 helper，不能各自直接 GET 一次就落失败。
- 画布音频生成/重试也必须走 `runCanvasMediaJob` 统一生命周期（`CanvasGenerationTaskMetadata.kind` 支持 `audio`）：提交前保存 `generationSubmitId` 与 `generationSubmissionPending`，提交后保存 `generationTask`，结果通过 `applyCanvasOutcome` 的 audio 分支写回，停止/取消走 owner 路径，整页重载按 submitId 恢复。不得再直接调用 `requestAudioJob` 只把 jobId 放内存 Map。
- 快速创作拿到 jobId 后允许 “再生成一组”，因此 `runSlot` 的 submitted/uncertain/error/nonRetryable 必须使用本次 generate/retry 的局部状态对象，不能共享全局 ref；`runSlot` 自身只能读写传入的局部 `slotState`，不得写任何全局 `lastSlot*` 标记，蒙版局部修改也必须创建并传入独立 `maskSlotState`（否则并行任务会互相覆盖提交/不可重试判断）；图片生成用 `activeImageRunsRef` 计数，旧任务 finally 只有计数归零才 `setRunning(false)`，`abortRef` 只有当自己仍是当前 controller 时才清空。插件图片/视频生成也要带 submitId（同内容不确定期间复用 pending 键），不能直接重发。
