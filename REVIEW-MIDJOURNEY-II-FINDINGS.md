# Midjourney II / 原生协议改动 · 外部复核与自测记录

> **当前状态：第一至六轮外部复核、BYOK 专项、第七轮（4 个 P1、2 个 P2）、第八轮（JSON 重复计费字段 P1）及用户确认的边界收紧均已修复并自测复验；新增「Midjourney Fast 用户可切换 + 用户模型倍率」需求已实现并完成真实 Fast 探测（见第十七节）；画布 16MB 视频上传卡在「服务器处理中」（Next 10MB 代理上限 + Go 15MB 读取上限，见第十八节）与 iOS HEVC 视频预览黑屏（上传自动转 H.264 + 旧节点提示，见第十九节）均已修复并实测。第八轮后完成 5 次真实 AnyModelX V8.2 探测（见第十五节，V8.2 的 U1/V1/重抽按钮格式已验证；Creative/Subtle/Pan/Zoom 未在这些响应中出现，仍待真实响应核对）。之后新增的 Midjourney 原生异步协议（AnyModelX）、版本选择、按图拆分动作、分图/四宫格切换、结果信息行按提示词解析、模型列表拉取统一属于本轮自测（尚未外部复核），记录见文末第十三节；第七轮修复记录见第十四节，第八轮与真实 V8.2 探测见第十五节，边界收紧见第十六节，Fast 模式改造见第十七节，大文件上传修复见第十八节，视频自动转码见第十九节。此前各轮记录保留在下文。**
> 复核范围：`REVIEW-MIDJOURNEY-II.md` 对应的未提交改动（基线 `v0.21.9`，分支 `fcwx`）。
> 复核方式：评审方隔离复现（Go overlay 测试 + Node 模拟组件卸载），未修改项目代码、未消耗真实上游额度。
> 复核结论：第一轮 **需要修改**（2 项 P1、1 项 P2）；第二轮 **需要修改**（3 项 P1、5 项 P2、2 项 P3）；第三轮 **需要修改**（3 项 P1、1 项 P2）；第七轮 **需要修改**（4 项 P1、2 项 P2）；第八轮 **仍需修改**（1 项 P1 JSON 重复计费字段 + 1 项 P2 真实 V8.2 按钮未验证）。第四、五、六轮、BYOK 专项与第七、八轮问题均已修复并自测复验；第八轮后的真实 V8.2 探测结果见第十五节；用户确认后的跨路径/非法 JSON 收紧见第十六节；用户新增的 MJ Fast 切换需求见第十七节。第一轮修复记录见第一至六节，第二轮见第七节，第三轮见第八节，第四至六轮见第十至十二节，BYOK 见文末专项，原生协议与体验补齐见第十三节，第七轮见第十四节，第八轮见第十五节。

---

## 一、P1-1：动作请求伪造 `model`，仍能用便宜模型价格扣费

**位置**：`server/internal/service/generation_job_service.go` `Create`（动作回源后的计费模型解析）。

**评审复现**：同一密钥下配置昂贵 `mj_imagine` 与便宜 `cheap-image`，分别绑定不同用户模型；对已有 MJ 任务提交动作，`um` 选便宜用户模型、请求体加入 `model: "cheap-image"`。实测动作仍发往源渠道，但按 `cheap-image` 校验、扣费：应扣 5 点，实际仅扣 0.1 点；Mock 上游成功接收了原动作。

**原因**：回源只覆盖了 `input.Model = source.Model`，但随后 `ParseBillingParams` 从请求体解析出的 `billing.Model` 优先级更高，继续参与 `ChargeForGenerationInTx` 的候选校验、用户模型计价与 BYOK 分组选择。

**修复**（`Create`）：

- 回源时记录 `mjSourceModel := source.Model`，源任务缺模型信息直接返回 `ErrJobInvalid`。
- 动作任务在 `ParseBillingParams` 之后**强制** `billing.Model = mjSourceModel`：后续候选校验、用户模型价、BYOK `Plan`、任务 `model` 都只用源模型。
- 请求体带 `model` 且与源模型不一致（忽略大小写）时直接拒绝：`动作请求的模型与源任务不一致`，不建任务、不扣点。
- `ParseBillingParams` 仍会解析动作请求体的 `model` 仅用于上面的「不一致」检测；它随后被源模型覆盖，不参与计价。
- 若前端/客户端只选便宜用户模型（候选里没有源模型），候选校验会以 `ErrUserModelMismatch` 拒绝，不会按便宜用户模型扣费。

**回归用例**（`server/internal/service/midjourney_action_create_test.go`）：

- `TestCreateMidjourneyActionRejectsCheaperModel/body-model`：请求体塞 `model:"cheap-image"` + 便宜用户模型 → `ErrJobInvalid`，无任务、无消费流水、余额 1000 不变。
- `TestCreateMidjourneyActionRejectsCheaperModel/cheap-user-model`：body 不带 model、`um` 选只绑定 `cheap-image` 的便宜用户模型 → `ErrUserModelMismatch`，无任务/流水/扣点。
- `TestCreateMidjourneyActionUsesSourceTask` 仍验证：请求体带与源相同的 `model` 可通过并仍按源档位扣 500；伪造 `prompt/quality` 无效；错误候选渠道被改回源渠道。

**验证**：

- 新增用例全部通过。
- 评审 overlay 复现 `TestReviewMJActionAcceptsForgedModel`：修复后 `Create` 直接返回 `生成任务参数无效: 动作请求的模型与源任务不一致`（复现脚本在此步 `t.Fatal` 失败，符合「缺陷已消失」的预期）。
- 真实 HTTP：用 admin 的既有源任务向 `/api/generation/jobs` 提交带 `model:"cheap-image"` 的动作 → `400 生成任务参数无效: 动作请求的模型与源任务不一致`；近 5 分钟无新任务、无扣点、无上游调用。

## 二、P1-2：旧代理入口绕过动作归属与源档位校验

**位置**：`server/internal/handler/proxy_handler.go` `Forward`、`extractBillingQualities`、`isImageBillingEndpoint`。

**评审复现**：普通测试账号直接向 `/go-api/ai-proxy` 提交渠道的 `/mj/submit/action`，携带有效 `credential`、`um`；请求体填写 `model:"mj_imagine"`、其他用户的 `taskId`、`prompt:"fake --q 0.25"`；隔离测试返回 200、请求到达 Mock 上游、按伪造低档位扣 0.1 点（应 5 点）。

**原因**：回源/归属/源档位校验只加在生成任务入口；旧代理走的是另一套 `extractBillingQualities`，不查源任务归属，且仍按请求体 `prompt` 计算档位。

**修复**：

- 既然图片生成已统一走生成任务（`/api/generation/jobs`），旧代理入口**直接拒绝所有 Midjourney II 请求**：`Forward` 在解析完 `targetURL` 后立即判断 `service.IsMidjourneyEndpointURL(targetURL)`（`/mj/` 路径，忽略大小写，覆盖 submit/task/fetch），返回 400「Midjourney II 请求请通过生成任务提交」，不进入扣点、BYOK、转发流程。
- 删除旧代理里已不可达的 MJ 专用分支：`isImageBillingEndpoint` 不再把 `/mj/submit/` 当图片接口；`extractBillingQualities` 不再解析 MJ prompt 档位（避免两套解析器语义不一致）。
- 任务入口（`ParseBillingParams`）的 MJ 图片上下文/档位解析保持不变。

**回归用例**（`server/internal/handler/proxy_midjourney_block_test.go`）：

- `TestProxyForwardRejectsMidjourneyEndpoints`：`/mj/submit/action`、`/mj/submit/imagine`、`/MJ/submit/action`、`/mj/task/123/fetch` 在未注入任何依赖（`&ProxyHandler{}`）时均返回 400 且提示改走生成任务；证明在扣点/转发之前就被拒绝。

**验证**：

- 新增用例通过。
- 评审 overlay 复现 `TestReviewMJProxyBypassesSourcePricingAndOwnership`：修复后输出 `http=400 upstream_calls=0 balance=1000 charge=0 forwarded= response={"code":400,"data":null,"msg":"Midjourney II 请求请通过生成任务提交"}`（复现脚本 `t.Fatal("unexpected reproduction")` 失败，符合预期）。
- 真实 HTTP：admin 向 `/api/ai-proxy` 提交 `/mj/submit/action` → `400 Midjourney II 请求请通过生成任务提交`。

## 三、P2-1：快速创作执行 U/V 动作时，切页会误取消后台任务

**位置**：`web/src/views/create/index.tsx` `runMjAction` 的 `AbortController` 中断分支。

**评审复现**：点 U1/V1，任务提交成功后、完成前通过站内导航离开快速创作页；页面卸载 `abort()` 本地等待，`runMjAction` 把所有中断都当成主动停止，调用 `cancelGenerationJob` 并把记录写成失败。输出：`explicitStop=false cancelledBackendJobs=["job-mj-action"] storedStatus="failed"`。

**原因**：`runMjAction` 新写的 catch 分支没有复用 `runSlot` 已有的「主动停止 vs 切页卸载」区分逻辑。

**修复**：

- 新增公共判定 `planInterruptedImageItem`（`web/src/lib/image-generation-log.ts`）：
  - 用户主动停止 / 取消单条 → `cancelBackend: hasJobId, status: "failed", error: "已取消生成"`；
  - 切页/卸载中断且已提交 → `cancelBackend: false, status: "waiting", notice: PAGE_SWITCH_PAUSE_NOTICE`（保留 `jobId`，回来自动续查）；
  - 切页/卸载中断且尚未提交 → 落失败「生成已中断，请重试」。
- `runSlot` 与 `runMjAction` 的 Abort 分支统一改用该判定（行为与原有 `runSlot` 一致）。
- `stop()` / 单条取消仍会写入 `itemCanceledRef` / `explicitStopRef` 并取消服务端任务；`canPollImageItem` 允许带 `PAGE_SWITCH_PAUSE_NOTICE` 的等待条目被恢复轮询。

**回归用例**：

- 前端单测 `web/tests/image-log-recovery.test.ts` 新增「切页保留等待 / 主动停止或取消单条才取消后台」的四种组合。
- 用评审同款方式（Node VM 加载真实 `runMjAction` 与 `image-generation-log` 的中断判定函数，模拟组件卸载 `abort()`）验证：
  - 卸载：`cancelledBackendJobs=[]`、`status="waiting"`、`notice="页面已切换，返回后自动继续"`、`jobId="job-mj-action"`；
  - 主动停止：`cancelledBackendJobs=["job-mj-action"]`、`status="failed"`、`error="已取消生成"`；
  - 取消单条：`cancelledBackendJobs=["job-mj-action"]`、`status="failed"`、`error="已取消生成"`。
- 说明：评审的 `mj_unmount_review.cjs` 只截取 `runMjAction` 函数体并在精简上下文里执行；修复后 `runMjAction` 依赖共享的 `planInterruptedImageItem` 与 `explicitStopRef`，需要在该 VM 上下文里补齐这两个依赖（或改为从 `image-generation-log.ts` 提取判定函数）才能复跑；上面的验证即按此方式执行并通过。

## 四、评审已验证正常的点（本次未改动相关逻辑）

- 任务入口会拒绝不存在或属于其他用户的源任务。
- 正常动作会回到源渠道，单纯伪造 `prompt/quality` 无法改变源档位。
- `text/plain` JSON 识别、MJ 按钮信息保存与恢复、新协议不被自动降级的现有用例通过。
- 全量 Go 测试、TypeScript 检查、前端测试、两份 Compose 配置校验通过。

## 五、修复后复验（当前状态）

- `go build ./...`、`go vet ./...` 通过；`go test ./...` 全部通过（service 93 个顶层用例、mediapayload 7 个、handler 12 个）。
- `cd web; .\node_modules\.bin\tsc.cmd --noEmit` 0 错误；`npx --yes bun test` **77 pass / 0 fail**（14 个文件）。
- 本机 `docker compose -f .\docker-compose.local.yml up -d --build` 成功；`/api/health`、`/create`、`/admin/ai-logs` 均 200。
- 真实 HTTP 验证见各条「验证」；未消耗真实上游额度（动作伪造被拒绝在扣点/调用前，旧代理被拒绝在转发前）。
- 评审 overlay 复现结果见各条「验证」：P1-1 在 `Create` 被拒、P1-2 返回 400 且 0 次上游调用/0 扣点；P2-1 由同款 VM 验证脚本覆盖。
- 本轮复验未重新做真实 MOAI 上游端到端出图；仅验证了校验与拦截路径。

## 六、待办 / 后续

- [ ] 可安排第二轮外部复核（重点看：动作模型固定后的候选/BYOK 路径、旧代理全量拒绝是否影响其它调用方、`planInterruptedImageItem` 与 `runSlot` 行为一致性）。
- [ ] 评审建议之外的既有待拍板事项仍见 `REVIEW-MIDJOURNEY-II.md` 第七节（动作独立定价、Vary Region/Custom Zoom/Animate、MOAI 分组模型自动置灰、兑换码跨页复制、发版授权）。

---

## 七、第二轮复核：前端任务生命周期、重试与费用展示（2026-12-17）

**评审结论：需要修改（3 项 P1、5 项 P2、2 项 P3，均已隔离复现；建议修完 P1 再发版）。**
本轮只改前端（`web/src/views/create/index.tsx`、`web/src/views/canvas/project.tsx`、`web/src/components/canvas/canvas-node-hover-toolbar.tsx`、`web/src/lib/image-generation-log.ts`、`web/src/services/api/image.ts`、`web/src/types/image-generation.ts` 与测试）；后端未改动。
评审提供的 `review.cjs` 按行号截取源码；本次重构后函数拆分与行号变化，原脚本需同步调整截取区间，等价场景已用仓库内 `web/tests/midjourney-action-flow.test.ts`（按源码标记截取真实函数 + 注入最小依赖）覆盖。

### P1-1：隐藏的生成数量在 Midjourney II 下仍然生效

- **复现**：普通模型把数量设为 4 → 切 MJ II（数量选择器隐藏）→ 一次点击发出 4 次 `/mj/submit/imagine`。
- **修复**：新增 `effectiveImageCount(apiFormat, count)`（`image-generation-log.ts`）：`midjourney_ii` 固定 1，其它协议按用户设置；`generate` 的建条目数量、`config.count` 写入、错误预估统一用 `effectiveCount`；**不修改** `effectiveConfig.count`，切回普通模型仍保留用户原来的数量偏好。
- **回归**：`image-log-recovery.test.ts` 新增 `effectiveImageCount` 用例；`midjourney-action-flow.test.ts` 验证 MJ II `count=4` 时只提交 1 个任务、日志 `config.count="1"`，普通协议 `count=4` 仍创建 4 个任务。

### P1-2：Midjourney 动作失败后点「重试」变成重新生成图片

- **复现**：U1 失败后点重试，请求从 `/mj/submit/action` 变成 `/mj/submit/imagine`，用当前会话最新提示词重新生图。
- **修复**：`ImageGenerationLogItem` 新增 `mjAction: { taskId, customId, label }`，`runMjAction` 创建条目时保存；`retryImageItem` 命中 `mjAction` 时按保存的动作参数调用同一套 `executeMjAction`，完全不读 `log.prompt`；普通图片仍走 `runSlot`。动作条目刷新/历史压缩保留 `mjAction`。
- **回归**：VM 测试「动作失败后重试仍提交原 taskId/customId、且从未调用普通生图」；`compactImageLogTraces` 保留 `mjAction` 单测。

### P1-3：画布连续点击动作按钮重复创建后台任务

- **复现**：候选解析较慢时并发两次 `handleMjAction`，各创建一个任务（j1/j2）。
- **修复**：`handleMjAction` 在第一个 `await` 之前按节点占 `mjActionLocksRef` 锁并把节点置 loading；并发第二次命中锁 / `generationTask` / loading 直接提示「节点上还有任务在进行中，请稍候」；`finally` 释放锁并清理状态；悬停工具栏在节点 loading 或有 `generationTask` 时禁用 MJ 动作按钮。动作候选收敛为首个候选（服务端会回源到源任务渠道，多候选循环无意义）。
- **回归**：VM 测试并发两次只调用 1 次 `requestMidjourneyActionJob`，出现提醒、锁与请求表清空、节点最终成功。

### P2-1：画布动作提交失败后节点停在 loading

- **复现**：点数不足导致建任务被拒，节点状态停在 loading、没有 `generationTask`、请求表为空。
- **修复**：进入前快照 `originalMetadata`；`finally` 中若未创建任务（`!submitted.task`）且节点仍 loading，恢复原状态（success、原 `generationTask`/`errorDetails`），保留原图与 `mj`；真实错误经 `message.error` 展示。
- **回归**：VM 测试「点数不足拒绝 → 节点恢复 success、content/mj 保留、无 generationTask、请求与锁清空」。

### P2-2：动作等待超时被误判为生成失败

- **复现**：等待超时报 `GENERATION_WAIT_EXPIRED`，条目被写成 failed 且 `canPollImageItem=false`，但后台可能仍在执行。
- **修复**：`executeMjAction` 的 catch 与 `runSlot` 一致：`isGenerationUnfinishedError(error) && jobId` → 保留 `jobId`，状态 `waiting`、`error: undefined`、`notice: QUERY_PAUSE_NOTICE`，回来自动续查；只有服务端明确失败终态才 `failed`。
- **回归**：VM 测试（超时 → waiting、jobId 保留、`canPollImageItem=true`）。

### P2-3：多图结果刷新/恢复后只剩第一张

- **复现**：任务返回两张图，正常等待显示 a、b；刷新恢复只显示 a。
- **修复**：抽取统一的 `applyImageJobSuccess`（`runSlot` / `refreshImageItem` / `executeMjAction` 共用）+ `imageJobExtraItems`（追加除主图外的候选，按 `storageKey` 去重）；刷新恢复也补齐多图，重复恢复不产生重复条目。
- **回归**：`imageJobExtraItems` 单测（追加、去重、主条目不参与去重）；VM 测试刷新补齐 a/b 且再次刷新不重复。

### P2-4：Midjourney II 预计消耗点数与实际计价不一致

- **复现**：前端用隐藏的 `resolution/quality` 估算 `a cat --hd` 为 1 点，后端按 `2K|high` 扣 5 点。
- **修复**：MJ II 图片模式不再显示基于隐藏参数的「≈ N 点」，改为「按实际参数计费」提示（tooltip 说明按 `--ar/--hd/--q` 分档、生成后按实际消耗扣点）；`estimatedCost` 对 MJ II 置 0 防误用；预估单位数量同样使用 `effectiveCount`。**未引入后端预估接口**，已记入 `todo.mdx`。
- **回归**：`effectiveImageCount` 与 VM count 测试；页面 smoke 检查提示文案（见第八节）。

### P2-5：动作结果的 MOAI 余额标识错误

- **复现**：源图 `requestMeta.byok=true`，解绑后新动作任务 `job.byok=false`，新条目仍继承 `byok=true`；反方向同样错误。
- **修复**：动作条目初始不继承源 `byok`（置 `undefined`）；`onSubmitted`、成功落地、刷新恢复都用本次任务返回的 `Boolean(job.byok)` 校正；`runSlot` 的 `onSubmitted` 也改为总是写入本次任务 byok，避免重试/恢复残留旧标记。
- **回归**：VM 测试「源 byok=true、动作 job.byok=false → 新条目 false」；刷新 waiting 条目时按 job 校正 byok。

### P3-1：快速创作吞掉真实错误并重复尝试无意义候选

- **复现**：2 个候选 + 点数不足 → 尝试 2 次，最终只显示「这个动作暂时没有可用渠道，请稍后重试」。
- **修复**：动作提交收敛为单次（服务端固定用源任务渠道/模型，候选循环无意义），失败直接把真实错误写入条目（如「点数不足」），移除通用兜底文案；画布同样收敛为单次并显示真实错误。
- **回归**：VM 测试「2 候选 + 点数不足 → 只调用 1 次、条目错误为点数不足」。

### P3-2：文本生成日志的 API 路径不一定是真实请求路径

- **复现**：Base URL 带 `/team/v1` 前缀时，实际请求 `/team/v1/responses`，日志记录 `/v1/responses`；Gemini 同理。
- **修复**：新增 `textGenerationApiPath(config)`（`image.ts`）：按实际请求地址构造上游 URL（OpenAI `buildApiUrl(baseUrl, "/responses")`、Gemini `geminiBaseUrl/...:streamGenerateContent`）后取 `pathname`，保留 Base URL 路径前缀；`withGenerationLog` 改用它。
- **回归**：`image-protocol.test.ts` 新增 4 个路径用例（`/team/v1/responses`、`/v1/responses`、`/team/v1/models/m:streamGenerateContent`、`/v1beta/models/m:streamGenerateContent`）。

### 第二轮修复后复验（当前状态）

- `tsc --noEmit` 0 错误；`bun test` **90 pass / 0 fail**（15 个文件；新增 `midjourney-action-flow.test.ts` 9 个流程用例、`image-log-recovery.test.ts` 3 个、`image-protocol.test.ts` 1 个）。
- 后端未改动（第一轮后 `go test ./...` 全通过状态保持）。
- 本地 `docker compose -f .\docker-compose.local.yml up -d --build` 成功；页面 smoke：快速创作切到 `mj_imagine` 后输入区显示「按实际参数计费」、数量选择器隐藏、显示「MJ 参数」按钮；`/create` 与 `/canvas` 正常加载。
- 未消耗真实上游额度；测试数据未新增/清理。
- 评审原 `review.cjs` 行号切片需按新源码更新后再跑；等价断言已由仓库内测试覆盖。

---

## 八、第三轮复核：异步加载、任务取消与刷新恢复（2026-12-17）

**评审结论：需要修改（3 项 P1、1 项 P2）；上一轮 10 项原始复现场景全部通过（其中「隐藏数量」在协议加载期间仍有残留问题）。**
本轮仍只改前端（`web/src/views/create/index.tsx`、`web/src/views/canvas/project.tsx`、`web/tests/midjourney-action-flow.test.ts`）；后端未改动。

### P1-1：协议尚未加载完成时仍一次提交多条 MJ 任务

- **复现**：普通模型数量 4 → 首次切到未缓存协议的 MJ II 用户模型 → 候选接口慢 → 不等待立即点生成：协议未缓存时提交 4 条 `/mj/submit/imagine`（协议已缓存时 1 条）。
- **原因**：`effectiveCount` 在渲染期基于 `useModelProtocol` 的旧值计算；`generate()` 虽然重新调用了 `resolveUserModelCandidates`，但继续使用闭包里的 `effectiveCount`。
- **修复**：`generate()` 在候选解析完成后，按候选返回的真实 `apiFormat` 重算 `submitCount = effectiveImageCount(candidates[0]?.apiFormat, count)`；建条目、`log.config.count`、提交统一使用 `submitCount`。渲染期 `effectiveCount` 只用于预估/展示（MJ II 仍显示「按实际参数计费」）。
- **回归**：VM 测试「协议未缓存（`effectiveCount=4`）但候选返回 `midjourney_ii` → 只提交 1 个任务、`config.count="1"`」；普通协议仍按 4 个；MJ II 已缓存时仍 1 个。
- **备注**：没有在协议加载期间禁用生成按钮；数量按提交时的真实协议计算，不依赖按钮状态。

### P1-2：画布在任务提交期间点击停止，后台任务仍然继续执行

- **复现**：U1 创建请求已发出但未返回 `jobId` 时点停止确认；随后返回 jobId：出现「节点 idle、后台未取消、节点又被写入迟到 generationTask」的矛盾状态。
- **原因**：`stopGenerationByRunningId` 在还没有 jobId 时只能 abort controller 并把节点恢复 idle；之后 `onSubmitted` 未检查请求是否已被主动停止，仍把任务写回节点并登记 running/background，也没有补取消。
- **修复**：
  - 新增 `settleCanceledCanvasTask(nodeId, task, cancelPromise)`：取消请求只发一次，不把已停止任务写回节点；若服务端返回任务其实已成功、且节点当前空闲（无新 `generationTask`、非 loading），才用 `applyCanvasJobMedia` 恢复结果；其余保持节点空闲。
  - `handleMjAction`、`runCanvasImageGeneration`、`runCanvasVideoGeneration` 的 `onSubmitted` 在 `controller/signal.aborted` 时立即补发取消并返回，不写节点/不登记运行态（迟到的 jobId 路径）。
  - `stopGenerationByRunningId`：已知任务改用 `settleCanceledCanvasTask`；还没有 task 时只中断本地等待，迟到的 jobId 由 `onSubmitted` 补取消。
  - 区分主动停止与页面卸载：页面卸载不 abort controller，仍走后台完成与结果恢复。
- **回归**（VM，真实 `handleMjAction` + `stopGenerationByRunningId` + `settleCanceledCanvasTask`）：
  - 提交中停止、jobId 迟到 → 取消调用一次、节点保持 idle 与原图、无 `generationTask`、请求/锁清空；
  - 已提交任务停止且取消返回 `succeeded` → 节点恢复新结果、取消调用一次；
  - 原有并发连点、提交失败恢复原状态用例仍通过。

### P1-3：取消接口返回任务已成功，前端仍显示已取消

- **复现**：最后一次轮询为 `running`，后台随后成功结算；用户点取消，取消接口返回 `succeeded`；前端仍显示「已取消生成」且取消请求发了两次。
- **原因**：`cancelImageItem` / `stop()` / 中断分支各自忽略取消接口响应、各自发送取消；abort 分支又发一次并直接落失败。
- **修复**：新增统一入口 `cancelSubmittedImageJob(logId, itemId, jobId)`（`cancelInFlightRef` 按 jobId 去重）：
  - 只发一次取消请求，按服务端终态落地：`succeeded` → 按成功结果落地（多图 / mj / byok）；`cancelled` → 「已取消生成」；`failed` → 真实失败原因；`queued/running` → 保留 `jobId` + 查询暂停提示；请求异常 → 保留 `jobId` + `QUERY_PAUSE_NOTICE`，允许恢复。
  - `cancelImageItem`：有本地等待时只 abort，由等待分支统一取消；无本地等待时直接走统一入口；不再先落失败。
  - `stop()`：图片任务有本地等待的由中断分支统一取消一次；恢复出来的 waiting 条目直接走统一入口；视频/文件/音频仍保持原有逻辑。
  - `runSlot` / `refreshImageItem` / `executeMjAction` 的 abort 分支：主动停止或取消单条改为 `await cancelSubmittedImageJob(...)`；切页中断仍只停本地等待、保留 `jobId`。
- **回归**（VM，严格断言取消请求只发一次）：
  - `cancelled` → 已取消、1 次请求；
  - `succeeded` → 成功结果（图片、mj 按钮、byok 按任务返回）、1 次请求；
  - `failed` → 真实错误原因、1 次请求；
  - 网络异常 → `waiting` + 保留 `jobId` + `QUERY_PAUSE_NOTICE` + 可续查、1 次请求；
  - 正常切页 → 0 次取消、等待恢复。
- **备注**：`queued/running` 响应在现行后端 `Cancel` 正常路径中不会出现（排队/执行中会落 `cancelled`，已完成返回真实终态，失败返回错误）；该分支为防御性处理，保留 `jobId` 让恢复流程继续确认。

### P2-1：刷新页面后 MJ 动作防重复提交锁失效

- **复现**：U1 动作提交成功、后台执行中；刷新或切菜单回来自动恢复查询；再点原图 U1 → 又建一个动作任务（ongoing-job + second-job 同时存在）。
- **原因**：`mjActionBusyRef` 是组件内存锁，刷新/卸载即丢失；历史记录里的 `mjAction` 未参与判断。
- **修复**：新增 `hasPendingMjAction(logId, taskId, excludeItemId)`：记录里同一源任务存在 `waiting`/`rendering` 的动作条目，或 `creating` 且已有 `jobId` 的条目即视为进行中；`runMjAction` 与动作重试在占内存锁前同时检查内存锁 + 历史未完成动作，命中则提示「上一个动作还在执行中，请稍候」并阻止提交。
- **回归**：VM 测试「模拟刷新（内存锁清空）+ 历史有同源 waiting 动作 → 新动作 0 次提交、提示阻止、记录不新增」。

### 第三轮修复后复验（当前状态）

- `tsc --noEmit` 0 错误；`bun test` **97 pass / 0 fail**（15 个文件；`midjourney-action-flow.test.ts` 16 个流程用例，本轮新增 7 个：协议未缓存重算、取消 succeeded/failed/网络异常、刷新后历史锁、画布停止 late job、画布停止恢复成功结果）。
- 后端未改动（`go test ./...` 全通过状态保持）。
- 本地 `docker compose -f .\docker-compose.local.yml up -d --build` 成功；`/api/health`、`/create`、`/canvas`、`/admin/ai-logs`、`/admin/redeem-codes` 均 200。
- 评审原 `review.cjs` 按行号切片，本轮函数拆分/行号变化后需同步调整；等价断言已由仓库内流程测试覆盖。
- 本轮未做真实上游端到端与浏览器端到端复验（仅页面加载 smoke）。

---

## 九、发版前补齐的两项已知限制（用户确认后处理，2026-12-17）

第三轮报告后列出的两项「待拍板 / 已知限制」，用户确认一并修掉；本轮涉及前端 + 后端（后端仅新增预估接口与计费校验抽取，未改任务执行/结算逻辑）。

### 1. Midjourney II 统一费用预估 + 画布参数面板按协议收起

- **后端**：新增 `POST /api/generation/estimate`（登录可用）。入参 `userModelId`、`credentialId`、`modelName`、`prompt`；档位从提示词 `--ar` / `--hd` / `--q` 推导（复用 `MidjourneyBillingCandidates`）；候选校验与用户模型档位价复用扣点同一套实现——从 `chargeForGeneration` 抽出 `quoteForGeneration`（扣点与预估共用的唯一校验/定价实现），新增 `CreditService.QuoteForGeneration`（只算不扣）；BYOK 命中（`wallet.Plan`）返回 `byok=true`、`points=0`；管理员未选用户模型（渠道调试）返回 0；候选不匹配/用户模型不可用等沿用原错误码（403）。
  - 预估不扣点、不建任务、不写消费流水，`TestEstimateMidjourneyImage` 用内存 SQLite 断言余额不变、任务数 0、消费流水 0，并验证档位：`--hd` → 5 点（2K|high=500 分）、`--ar 21:9` → 3 点（2K|medium=300 分）、无参数 → 1 点、`--q 0.25` → 1 点（1K|low 未配置按基础价）；候选不匹配 → `ErrUserModelMismatch`；管理员渠道模式 → 0。
- **前端**：新增 `useMidjourneyEstimate`（`web/src/hooks/use-midjourney-estimate.ts`）：解析用户模型候选 → 调预估接口（250ms 防抖、effect 清理防竞态）；快速创作与画布节点面板共用。加载中/失败兜底显示「按实际参数计费」；成功显示 `≈ N 点`（tooltip 说明按提示词参数分档、与真实扣费同规则）；BYOK 显示「使用 MOAI 余额」。
- **画布参数面板**：`MJ II` 时收起清晰度/质量/尺寸/数量，改为「MJ 参数」按钮（直接编辑提示词里的 `--ar` / `--s` / `--q` 等）；`MidjourneyParamsButton` 从 `views/create/components/` 移到 `web/src/components/midjourney-params.tsx` 供两处共用。画布生成时按候选真实协议重算数量，`effectiveImageCount` 让 MJ II 固定 1 个节点/任务（与快速创作一致）；预估价走同一预估接口。
- **验证**：
  - Go：`go test ./...` 全通过（新增 `TestEstimateMidjourneyImage`；`handler` 包测试通过）。
  - 本地 HTTP smoke（admin + 本地 `mj_imagine` 用户模型 `1bec…`）：`a cat --hd` → `points=32, byok=false`；`gpt-image-2` 候选不匹配 → 403；未登录 → 401。
  - 浏览器 smoke：快速创作选中 `mj_imagine` 后显示 `≈ 32 点`、数量选择器隐藏、「MJ 参数」按钮存在；输入 `--hd --ar 21:9` 后仍显示 `≈ 32 点`（本地该用户模型未配档位价，按基础价 3200 分 = 32 点；档位差异由 Go 单测覆盖）。
- **说明**：非 MJ 协议的前端预估保持原逻辑（按用户模型基础价/档位价）；这次统一的是 MJ II 的提示词分档预估。画布前端未做真实上游的端到端预估更新验证，但共用 hook 与接口已在快速创作页面实测。

### 2. 画布 MJ 动作失败后的「重试」按原动作重新提交

- **实现**：
  - `CanvasNodeMetadata` 新增 `mjAction?: MidjourneyActionSource`；`handleMjAction` 开始时把本次动作写入节点元数据（提交阶段失败恢复原状态时还原为 `originalMetadata.mjAction`，任务失败时保留，成功后清除）。
  - 成功落地/换图/裁剪（`imageMetadata`、`buildImageGenerationMetadata`）与普通生成/普通重试开始时清除 `mjAction`，避免旧动作被错误重放。
  - `handleRetryNode` 顶部用纯函数 `midjourneyActionRetry(metadata)` 判断：只有节点记录了 `mjAction` 且仍有源任务 `mj.taskId` 时才按原动作重试，调用 `handleMjAction`（原 `taskId`/`customId`，走 `/mj/submit/action`）；否则保持原配置重试。用 `mjActionRetryRef` 解决 `handleRetryNode` 定义早于 `handleMjAction` 的顺序问题。
- **回归**：
  - `midjourney-actions.test.ts` 新增 `midjourneyActionRetry` 四种情况（双条件齐全 → 动作；缺源任务/缺动作来源/空 → 普通重试）。
  - `midjourney-action-flow.test.ts` 新增画布用例「动作失败后保留动作来源：重试按原动作重新提交，成功后清掉来源」：真实 `handleMjAction` 执行；失败后节点 `status=error`、`mjAction` 保留，`midjourneyActionRetry` 返回原动作；再次调用（等价重试路由）仍提交原 `taskId`/`customId`，成功后 `mjAction` 清空。画布原有用例保持通过（flow 测试现 17 个）。
  - 未做真实上游失败的浏览器端到端重试（会真实扣点/依赖上游失败），以源码截取 VM 测试 + 纯函数测试覆盖。

### 补齐后复验（当前状态）

- `cd web; .\node_modules\.bin\tsc.cmd --noEmit` 0 错误；`npx --yes bun test` **99 pass / 0 fail**（15 个文件；flow 17 个用例）。
- `cd server; go test ./...` 全通过（service、handler、mediapayload 等）。
- `docker compose -f .\docker-compose.local.yml up -d --build` 成功；`/api/health`、`/create`、`/canvas` 等页面 200。
- 改动仍未提交，等待用户确认发版（v0.22.0）。

---

## 十、第四轮复核：画布候选失败、预估提示词一致、旧取消覆盖与取消异常（2026-12-17）

**评审结论：需要修改（3 项 P1、1 项 P2）；第三轮 4 项与发版前补齐的两项主场景通过，其中费用预估暴露「提示词不一致」。**
本轮仍只改前端（`web/src/views/canvas/project.tsx`、`canvas-node-prompt-panel.tsx`、`canvas-config-node-panel.tsx`、`use-midjourney-estimate.ts`、`services/api/image.ts`、新增 `lib/generation-prompt.ts` / `lib/canvas/canvas-generation-plan.ts` 等）；后端未改动。

### P1-1：画布候选查询第一次失败，仍可能一次提交 4 个 MJ 任务

- **复现**：画布普通图片模型 count=4 → 切 MJ II 用户模型 → 第一次候选查询网络异常（`resolveUserModelCandidates` 捕获异常返回空数组）→ 数量退回 4 并创建 4 个目标节点 → 各子节点再次查询候选时网络恢复，提交 4 条 `/mj/submit/imagine`。
- **原因**：数量判断用 `(await resolveUserModelCandidates(...))[0]?.apiFormat`，失败返回空数组后 `imageFormat=undefined`，`effectiveImageCount` 回退用户数量；且每个目标节点在 `runCanvasImageGeneration` 里各自再查一次候选。
- **修复**：
  - 新增 `resolveCanvasImagePlan`（`web/src/lib/canvas/canvas-generation-plan.ts`）：用户模型只解析一次候选；**空候选直接抛错**「这个模型暂时没有可用渠道，请联系管理员」，不再按普通协议回退数量；数量按候选真实协议计算（MJ II 固定 1），候选列表一并返回给后续提交复用。
  - `handleGenerateNode` 图片分支改为 `imagePlan = await resolveCanvasImagePlan(...)`；`count = imagePlan.count`；`runCanvasImageGeneration` 新增 `resolvedModels` 参数，传入 `imagePlan.models` 后不再调用 `resolveGenerationModels` 查询候选；候选解析失败在创建任何节点/任务之前抛错，由外层 catch 提示并结束（0 任务）。
- **回归**：`canvas-generation-plan.test.ts`：首次查询返回空 → reject 且只查询 1 次、不会按 count=4 回退；恢复后候选返回 `midjourney_ii` → 复用同一份候选、count=1；普通协议 count=4、渠道模型按渠道协议。仓库内流程测试原有画布用例保持通过。

### P1-2：统一预估仍显示 1 点、实际扣 5 点（预估与正式生成提示词不一致）

- **复现**：档位 `1K|medium=1`、`2K|high=5`；系统提示词含 `--hd` 时快速创作输入 `a cat` 预估 1 点、实际扣 5 点；画布上游文本节点含 `--hd` 时同样预估 1 点、实际扣 5 点。
- **原因**：预估只传输入框原文；正式生成会拼接系统提示词（`withSystemPrompt`）与画布上游文本（`buildNodeGenerationContext`），后端虽用同一计价函数，但两边输入文本不同。
- **修复**：
  - 新增 `web/src/lib/generation-prompt.ts` 的 `withSystemPrompt`；`image.ts` 的真实请求构建与 `useMidjourneyEstimate` 共用这一个实现（`buildMidjourneyIIRequest` 导出供一致性测试）。
  - `useMidjourneyEstimate` 自己读取全局 `useEffectiveConfig().systemPrompt` 并拼进预估提示词；调用方只需传「系统提示词之前」的提示词。
  - 快速创作传 `prompt.trim()`（与 `generate` 的 `text.trim()` 一致）；画布 `CanvasNodePromptPanel` / `CanvasConfigNodePanel` 用与 `handleGenerateNode` 相同的 `buildNodeGenerationContext(node.id, nodes, connections, prompt).prompt.trim()` 生成最终上下文提示词，再交给 hook；两个画布面板都新增了 `connections`（配置节点面板同时传 `nodes`）。
- **回归**：`midjourney-estimate.test.ts`：
  - `withSystemPrompt` + `buildMidjourneyIIRequest`：系统提示词 `--hd` + `a cat` → 请求体 `--hd\n\na cat`，预估文本完全一致；
  - 画布上游文本节点 `--hd` + `a cat` → 上下文 `a cat\n\n【文本1】\n--hd`，预估文本与请求体一致；
  - 系统提示词 + 上游文本同时存在 → `--hd\n\na cat\n\n【文本1】\n--hd`，两边一致；
  - VM 运行真实 `useMidjourneyEstimate` hook：自动把系统提示词拼进发给 `/go-api/generation/estimate` 的 prompt，且与真实请求体 prompt 逐字相等。
- **说明**：评审的后端对比脚本是「给 Estimate 传 `a cat`、给 Create 传带 `--hd` 的 body」，构造上仍是两份不同文本；修复后前端预估传入的就是最终提示词，一致性的正确对比应使用同一最终文本（仓库测试已按此验证）。

### P1-3：旧任务的取消结果迟到，覆盖新任务已生成的图片 / 手动替换的图片

- **复现**：U1 任务 A → 停止（取消接口很慢）→ 同节点继续 V2 任务 B 成功 → A 的取消返回 `succeeded` → 节点被旧图 `old-action.png` 覆盖；手动替换图片后同样被覆盖。
- **原因**：`settleCanceledCanvasTask` 只判断节点当前是否空闲/有无 `generationTask`；新操作成功后节点恰好空闲，旧结果被允许写入。
- **修复**：
  - `CanvasNodeMetadata` 新增 `generationOperationId`（操作版本）；每次图片/视频/动作生成、重试、局部编辑、多角度等开始生成时写入新值；`imageMetadata` / `videoMetadata` 在换图/裁剪/成功落地时清空。
  - `settleCanceledCanvasTask(nodeId, task, cancel, operationId)` 所有终态分支先校验 `当前节点 generationOperationId === 本次 operationId`，不一致直接丢弃；succeeded 还要求节点空闲/无任务/非 loading。
  - 各调用方传入版本：`handleMjAction`、`handleGenerateNode`（图片/视频/内置面板）、`handleRetryNode`、局部编辑、多角度、`stopGenerationByRunningId`（从节点元数据读取当前版本）；`runCanvasImageGeneration` / `runCanvasVideoGeneration` 新增 `operationId` 用于迟到 jobId 的补取消。
- **回归**（画布 VM）：旧动作取消返回 succeeded 时，新动作已成功 → 新图保留；手动替换图片后旧取消返回 succeeded → 替换图保留；同操作取消返回 succeeded → 仍正常恢复结果（原用例保持通过）。

### P2-1：画布取消请求异常 / 返回 running，丢失后台任务查询能力

- **复现**：画布动作任务运行中点击停止；取消接口网络异常或返回 `running` → 节点 `idle`、jobId 丢失、不再轮询。
- **原因**：`settleCanceledCanvasTask` 只处理 `succeeded`，其余直接 return；`.catch` 为空；停止逻辑已经清掉节点任务信息。
- **修复**：`settleCanceledCanvasTask` 与快速创作统一取消终态：
  - `succeeded`：校验操作版本后恢复结果；
  - `cancelled`：确认取消，保持节点空闲；
  - `failed`：节点标 error + 真实失败原因，并 `message.error`；
  - `queued/running`：恢复节点 loading + `generationTask`、重新登记运行态并 `scheduleCanvasTaskPoll` 继续查询；
  - 请求异常：同样恢复任务与轮询，并提示「取消请求失败，任务可能仍在执行，已继续查询」。
  - 轮询确认终态时清理 `runningCanvasJobIdsRef`，避免停止按钮误用已结束任务的 jobId。
- **回归**（画布 VM）：取消返回 `failed` → 节点 error + 真实原因、无任务、无轮询；返回 `running` → 保留 jobId、恢复 loading、触发轮询；网络异常 → 保留 jobId、恢复 loading、触发轮询并提示；取消 `cancelled` → 节点空闲、无轮询；同操作 `succeeded` 恢复结果（原用例）。

### 第四轮修复后复验（当前状态）

- `cd web; .\node_modules\.bin\tsc.cmd --noEmit` 0 错误；`npx --yes bun test` **110 pass / 0 fail**（17 个文件；`midjourney-action-flow.test.ts` 22 个流程用例、`midjourney-estimate.test.ts` 4 个、`canvas-generation-plan.test.ts` 2 个）。
- 后端未改动（`go test ./...` 全通过状态保持）。
- 画布候选失败/提示词一致性/旧取消/取消异常均由上述自动化用例覆盖；浏览器只做了快速创作预估显示 smoke（选 `mj_imagine` 后显示 `≈ 32 点`、数量隐藏、「MJ 参数」按钮存在，`/create`、`/canvas` 均 200）；未做真实上游端到端（会真实扣点）与画布异常时序的浏览器端到端复验。

## 十一、第五轮复核：画布停止、旧结果写回与断网续查

修复前用评审原脚本复现三项问题。修复后在临时副本更新源码截取范围和 VM 依赖，保留原复现步骤；仓库流程测试改为执行真实提交、查询及媒体写回函数，不再模拟写回结果。

| 问题 | 处理与隔离复验 |
|---|---|
| P1-1 候选未返回时停止仍建任务 | 提交前的异步准备完成后检查中断信号，构造请求体后在 POST 前再查一次。停止后创建 0 次、取消 0 次、节点 `idle`。已经发出 POST 时仍等待回执并补取消。 |
| P1-2 旧刷新覆盖新图 | 图片、视频和 MJ 动作共用 `runCanvasMediaJob`；正常等待、手动刷新、恢复轮询与后台回传统一在 `applyCanvasOutcome` 核对节点、任务和操作版本。停止后的取消回执另核对返回任务 ID 和空闲状态。旧取消、旧刷新依次返回后仍为 `result-task2`。 |
| P2-1 续查失败 20 次丢失 jobId | 保持 20 次上限，仅暂停续查并释放后台占用；保留 `loading`、原任务和 `phase: paused`。重进时优先恢复任务，不因节点已有旧图而判成功。普通生成等待超时也不再被外层改判失败。 |

- 前端 `npx --yes bun test`：121 通过、0 失败；TypeScript、Go 全量测试及本地 Compose 构建通过。健康接口、画布列表、画布详情和快速创作页面均返回 200。
- 真实 Go 计费 + 内存 SQLite 对账：普通、系统提示词、上游文本、两者叠加，预估与扣点分别为 1/1、5/5、5/5、5/5。
- 独立 Chrome 加载构建后的画布，模拟项目与任务接口、加速轮询时钟：连续 20 次 503 后界面提示暂停，保存数据仍有原 ID；手动刷新及重载页面各自第 21 次查询成功，均无新建任务请求。未调用真实上游。

## 十二、第六轮复核：画布切页时提交/取消确认中的任务接管

第六轮隔离复现发现：任务 POST 已发出但 jobId 尚未返回时，组件切页后无法把迟到的 jobId 写入项目；已取得 jobId 后点击停止，取消接口确认 succeeded 前切页也会丢失取消上下文。

### 修复内容

- **POST 前先持久化操作意图**：`persistCanvasTaskIntent` 将 `generationOperationId`、`generationSubmissionPending` 与 loading 状态写入画布保存队列，并 `flushCanvasProjectSaves(projectId)` 完成后才发 POST。停止发生于 POST 之前则不创建任务，清除提交标记。
- **跨实例 handoff**：模块级登记按 `projectId + nodeId + operationId` 保存提交回执、jobId、取消中状态及后台终态；提交回执迟到时先登记 owner，再通知新实例接管。按原有 `operationId + jobId` 检查结果归属，没有放宽普通结果的任务校验。
- **取消待确认状态**：停止后保留任务 ID 和 `generationCancellationPending`，节点保留原图并允许启动新操作；同一旧操作只有在操作版本仍匹配时才能应用取消结果。返回 `running/queued` 清除取消中状态并恢复轮询；返回 `cancelled` 才清除任务；返回 `succeeded` 按 owner 恢复新图。
- **切页时序**：新实例先按 `generationOperationId` 查 handoff；已有 jobId 则附加任务并等待旧实例结果，提交尚未返回时保留提交中节点，随后由回执事件附加 jobId；如果结果已先完成，则直接应用缓存 outcome。

### 回归与验证

- `web/tests/midjourney-action-flow.test.ts` 增加四类交错：提交未返回时先回画布/后台先完成后回画布、取消确认时先回画布/取消成功后回画布。均断言相同操作版本接管、最终只显示任务产物；原有「旧结果不能覆盖新操作」测试仍通过。
- 提交中止于 POST 前不会建任务；真实 POST 在途时停止仍接收迟到 jobId 并补发取消。取消确认中可启动新版本任务，旧版本迟到回执因版本不符被丢弃。
- `npx --yes bun test`：125 通过、0 失败（17 个文件）；`tsc --noEmit`、`go test ./...`、`git diff --check` 通过。Docker Compose 完整重建成功；健康接口、`/canvas/r6-check`、`/create` 返回 200。
- 独立 Chrome 模拟接口并执行真实站内路由：U1 的 POST 回执未返回时切至快速创作，放行回执并完成任务后返回画布，显示 `r6-result`；另在任务结果先完成后再回画布，亦显示 `r6-result`。两种情况下均只 POST 一次、无页面错误。
- 独立 Chrome 配置节点流程：生成任务后点「停止」，取消 API 保持挂起期间切至快速创作，放行 `succeeded` 响应再返回画布。切页前保存快照中的结果节点为 `idle + generationTask=r6-cancel-job + generationCancellationPending=true`；返回后结果节点显示成功，`storageKey=cancel-success`。全程只 POST/取消各一次，页面无错误，未调用真实上游。

## BYOK 专项：豁免扣点不能豁免用户模型授权

- **根因与复现**：绑定 MOAI 且渠道命中 BYOK 后，创建任务把 `BillableWrite` 设为 false，跳过全部用户模型与候选校验；预估在 `wallet.Plan` 命中后直接返回。缺少/无效/停用的 `um`，或只含 `cheap-image` 的用户模型，都可能被用于提交源模型为 `mj_imagine` 的动作。
- **修复**：创建任务始终作为生成写请求，在原有入队事务内校验用户模型、启用状态及实际「密钥 + 模型」候选，再根据服务端 BYOK 路由设置的 `SkipCharge` 豁免平台扣点。预估先复用同一套校验，再返回 BYOK 零点数。管理员不选用户模型进行渠道调试的既有规则不变。
- **自动化**：`server/internal/service/generation_byok_authorization_test.go` 使用独立内存 SQLite、真实 `WalletService.Plan`、加密绑定及指定分组，不访问真实 MOAI。27 个拒绝场景覆盖普通生成、动作和预估（缺失/未知/停用模型、停用分组、模型或密钥候选不匹配、停用渠道链路）；4 个正常场景验证平台余额为零/非零时的 BYOK 预估与入队。断言错误、数据库任务、BYOK 标记/分组、余额及流水，动作校验使用回源后的渠道。
- **验证**：Go 全量测试、`go vet ./...`、TypeScript、前端 131 项测试均通过；两份 Compose 校验及本地完整构建启动通过。专用临时账号经 Next 转发访问创建/预估接口，缺少和未知用户模型均返回 403，无任务和点数流水，账号已精确清理；健康接口和快速创作/画布/钱包页面 smoke 通过。未调用真实 MOAI，真实上游验收仍需用户确认。
- **复跑**：`cd server; go test -count=1 ./internal/service -run '^TestBYOKGeneration'`。

---

## 十三、原生协议接入与结果体验补齐（本轮自测，待外部复核）

> 范围：在既有 MJ II 改动之上新增 `midjourney_native`（AnyModelX 原生异步协议），并根据用户验收反馈补齐版本选择、按图拆分动作、分图/四宫格切换、结果信息行与模型列表拉取。截止本节完成时，第一至六轮与 BYOK 专项的外部复核记录仍然有效；本节内容**尚未经外部 AI 复核**。

### 13.1 后端：原生协议接入

- **协议识别与响应解析**（`mediapayload.go`）：`IsMidjourneyNativeURL`（路径含 `/midjourney/tasks`）、`CaptureTask` 原生顶层 `id`、`DerivePollURL` 保留 `/midjourney/` 前缀并追加 `?split=1`、`TaskStatusGroup` 增加 `REQUIRES_REVIEW → review`、`FindGridURL` 读取 `gridImageUrl`、`MidjourneyNativeActions` 读取 `actions[]` 并在重启恢复时回读已落库 `buttons`、`NormalizeMidjourneyOperation` 归一 `upsample/variation/high_variation/low_variation/reroll/pan/zoom/upscale_hd`，未知/旧式 Upscale 不展示。
- **请求规范化与速度注入**（`midjourney_native.go`、`generation_job_service.go`）：原生凭据只允许创建/动作接口；创建体只保留 `{model:"midjourney", prompt, mode, base64Array?}`，拒绝非 `midjourney` 的 model 与空 prompt；`mode` 从密钥 `midjourney_mode` 读取（仅 `fast`，其余 `relax`）；内部模型名用于候选校验/定价/日志，上游固定 `model:"midjourney"`；原生凭据不能打 `/mj/` 旧协议地址，反之 MJ II 动作也不接受原生源。
- **动作回源与计费**：动作地址由源任务 `target_url` + `upstream_task_id` 推导（保留前缀）；源任务必须属于当前用户且是原生协议；按钮 `customId` 必须存在于源任务 `result_json.mj.buttons`，`operation` 由按钮提供并归一；上游体重写为 `{model:"midjourney", action}`；`billing.Model` 固定为源任务模型、`Qualities=["mj:"+operation]`、`ImageContext=true`；伪造按钮、跨协议源、空源模型、错误目标/伪模型均 `ErrJobInvalid`，不扣点不建任务。
- **计费与预估**（`model_pricing.go`、`midjourney_billing.go`、`generation_estimate_service.go`）：新增 `mj:imagine/imagine_hd/upsample/variation/reroll/pan/zoom/upscale_hd` 价格键；未配置时回退 `1K|medium`、`2K|high`、`1K|low`、`2K|medium` 或基础价；变体/重抽/平移/外扩可沿用 `mj:variation`/`mj:imagine`；原生候选：V9→`mj:imagine`，`--hd`/`--sd`（非 V9）→`mj:imagine_hd`，其它→`mj:imagine`，`--ar`/`--q` 忽略；预估按凭据协议选择候选，复用 `QuoteForGeneration`。
- **`REQUIRES_REVIEW`**：`pollUpstream` 收到 review 立即返回明确错误，不继续轮询/不重发；`runJob` 失败退款并保留 `upstream_task_id`；前端对含 `REQUIRES_REVIEW|待确认` 的错误禁止重试重提。未新增 job 状态。
- **四宫格产物**：`collectResult` 在多张单图且 `gridImageUrl` 非空时额外转存一张 `Role="grid"`（排单图后）；转存失败只记日志，不影响分图；失败/取消时按既有 items 清理；`result_storage_keys` 5 项，`result_json.mj` 仍为 `taskId/buttons`；`restoreResult` + `MidjourneyNativeActions` 从已落库 `buttons` 回读，防止补结算把按钮清空（`TestResultUpdatesMidjourneyNativeRestoreKeepsButtons`）。
- **模型列表拉取**（`channel_models_fetch.go`）：移除原生协议拦截，统一先走 OpenAI 兼容 `GET {base}/v1/models`（Bearer）；仅 Gemini 在该接口失败/空列表时回退 `/v1beta/models`；非 Gemini 不回退。

### 13.2 用户验收反馈与修复

| 现象 | 原因 | 处理 | 验证 |
|---|---|---|---|
| 原生协议看不到 U/V 动作按钮 | 当时提示词为 `--ar 9:16 --v 9`；AnyModelX 文档明确 V9 不支持续作，真实任务 `65db111de65f91c5e457103c` 上游响应 `actions: []`、落库 `buttons: []` | 确认非解析缺陷；MJ 参数新增版本选择（默认 V8.2），切 V9 提示无动作并清 `--hd`；文档写明 V9 与动作关系 | 真实 V9 任务响应核对；浏览器验证版本下拉、V9 提示、切回默认；`midjourneyParams` 单测 |
| U1–U4 / V1–V4 全部堆在当前图下方 | 结果按整组按钮渲染，未按图拆分 | `mjSlot/mjTotal` + `splitMidjourneyActionButtons`：当前图只显示自己的动作，整组动作放行尾；旧记录 `hydrateMidjourneyResultGroups` 补分组 | `midjourney-actions.test.ts`；浏览器新记录第 1 张 `U1 / V1 / 重新生成`、第 2 张 `U2 / V2 / 重新生成`；旧记录自动拆分 |
| 只能看 4 张分图，不能看四宫格单图 | 上游同时返回 `gridImageUrl` 与 `data[]`，后端只存单图 | 额外转存 `role=grid`，主条目带 `mjGrid`；结果下方「展示：分图 / 四宫格」切换并记忆；四宫格模式列出全部按钮 | `midjourney-actions.test.ts` 折叠/回退用例；`midjourney_native_execution_test.go` 验证 5 产物与 `role=grid`；浏览器切换 smoke；旧记录无四宫格保持分图 |
| 信息行显示 `Midjourney · 高 · 2K · 1:1`，与 MJ 实际不符 | MetaLine 读取通用配置的 quality/resolution/size；MJ 不发送这些字段 | MJ 结果改用最终提示词解析 `V8.2 / 9:16 / HD / 质量`；新记录逐条保存最终 prompt（含系统提示词），旧记录回退日志 prompt；不再显示通用 2K/1:1/高 | `midjourney-actions.test.ts` 解析用例；浏览器新记录 `Midjourney · V8.2 · 9:16 · HD`、旧记录 `Midjourney · V8.2 · 9:16` |
| 原生密钥「拉取模型」被拦，提示手动添加 | 接入时为原生协议加了拦截（误以为其不暴露 OpenAI 模型列表） | 移除拦截，所有协议统一先走 OpenAI `/v1/models`；Gemini 保留原生回退 | 真实密钥只读拉取：AnyModelX 49 个（含 `midjourney`）、MJ II 5 个；`channel_models_fetch_test.go` 3 组用例；MOAI 上原生测试密钥返回空（该地址非原生端点） |
| 原生动作价未配置，U1/HD 也按基础价扣 | 用户模型「Midjourney」`credit_cost=3800`、`price_tiers={}`，操作价回退到基础价 | 文档明确必须配置「Midjourney 原生动作价」或档位；后台弹窗提供 5 个动作价输入；未改强制逻辑 | 后台弹窗浏览器 smoke 可见「Midjourney 原生动作价（可选）」；文档已写入验收步骤；**未配置时的少收风险列为待确认** |

### 13.3 安全 / 计费专项检查点

- 原生动作回源：`midjourneyActionSource` 之前只允许 `/mj/submit/`，现已允许原生源；动作分支再校验源凭据当前协议为 native、源地址含 `/midjourney/tasks`，因此原生动作不能拿 MJ II 源，MJ II 动作也不能拿原生源。
- 原生动作计价不读取请求体 `prompt/quality/model`；`operation` 来自源任务已落库按钮；`taskId` 必须属于当前用户。
- 原生创建：`model` 固定 `midjourney`，`mode` 固定取密钥，客户端传 `mode/size/quality` 不会进入上游 body；内部模型名仅用于候选校验/定价，避免「上游固定名 `midjourney`」导致用户模型候选无法匹配。
- 旧代理：`/mj/` 与 `/v1/midjourney/` 都在扣点/转发前返回 400。
- 恢复：`MidjourneyNativeActions` 支持 `buttons` 回读；单测确认重启补结算不会清空按钮。
- 恢复/清理：四宫格作为普通 item 参与 `artifactsComplete`、`discardItems`、`jobArtifactItems`；未单独建立清理旁路。
- 待确认风险：操作价回退少收、Fast/Relax 同用户模型同价、V9+`--hd` 交给上游拒绝并退款、`REQUIRES_REVIEW` 立即退款、旧记录四宫格/信息行启发式。`operation` 完全信上游按钮的问题已在第七轮修复（`customId`/标签二次校验，见第十四节）；真实按钮格式兼容性仍待核对。

### 13.4 自动化与人工验证

**自动化**

- 后端：`go build ./...`、`go test ./...` 通过；最终强制复跑 `go test ./internal/mediapayload ./internal/service ./internal/handler -count=1` 全通过。顶层用例：`internal/service` 115、`internal/mediapayload` 13、`internal/handler` 12。新增原生相关：`midjourney_native_billing_test.go`（档位/回退/覆盖/请求体/operation）、`midjourney_native_create_test.go`（Create 规范化/HD/V9/动作/拒绝/预估/速度保存）、`midjourney_native_execution_test.go`（真实 `httptest` 提交→轮询→5 产物→动作→下一级按钮→`REQUIRES_REVIEW`）、`midjourney_native_test.go`、`channel_models_fetch_test.go`；`midjourney_native_billing_test.go` 含恢复按钮保留；`midjourney_native_execution_test.go` 断言下载 5 次、四宫格 `role=grid`、V9 无按钮。
- 前端：`tsc --noEmit` 0；`npx --yes bun test` **153 pass / 0 fail（18 个文件）**。新增/更新：`midjourney-actions.test.ts` 16 例（按图拆分/旧记录补组/四宫格/信息行）、`midjourney-params.test.ts` 3 例、`image-protocol.test.ts` 26 例（原生请求/动作/内置模型名/默认 Base URL）、`midjourney-action-flow.test.ts` 46 例（多图落地/`mjSlot`/`mjGrid`/`requestMeta` 最终提示词/`REQUIRES_REVIEW` 禁重试/旧记录分组）、`midjourney-estimate.test.ts`、`image-log-recovery.test.ts`、`canvas-generation-plan.test.ts`。
- 构建：`docker compose -f .\docker-compose.local.yml up -d --build` 成功，server healthy、app 启动；`/api/health`、`/create`、`/canvas`、`/admin/channels`、`/admin/user-models` 等 200。数据库 `channel_credentials.midjourney_mode` 已由 AutoMigrate 补齐，现有凭据默认 `relax`。

**真实上游只读验证**

- 使用本地已配置凭据调用后台「拉取模型」接口（只读 `GET /v1/models`）：AnyModelX 原生返回 49 个模型（含 `midjourney`）；MJ II 返回 `mj_edits, mj_imagine, mj_reroll, mj_upscale, mj_variation`；MOAI 原生测试密钥返回空，与其 `/v1/midjourney/tasks` 报 `Invalid URL` 一致（MOAI 应走 MJ II）。
- 真实生成：**第十三节当时未由我方发起 AnyModelX 生成**（避免消耗用户额度）；使用用户已产生的真实 V9 任务记录核对 `actions: []` 与 `buttons: []`，说明 V9 无按钮并非解析缺陷。后续第八轮已用真实测试 Key 完成 V8.2 生图/U1/V1 探测（见第十五节）；Creative 高级按钮、真实四宫格转存仍待验收。

**浏览器验收（专用测试账号 + 合成日志，已清理）**

- 通过 `/api/auth/register` 建两个专用测试账号，`PUT /api/user/logs/image` 写入合成日志（含 SVG data URL 图片、按钮、`mjSlot/mjTotal/mjGrid`、新/旧 `requestMeta`），Playwright 只读查看后按精确 user_id 删除 `user_generation_logs`、`user_asset_data`、`app_users` 行，未使用 admin 数据做写测试。
- 验收结果：新记录分图第 1 张 `U1 | V1 | 重新生成`、第 2 张 `U2 | V2 | 重新生成`；切「四宫格」后按钮 `U1 U2 U3 U4 | 重新生成 | V1 V2 V3 V4`，切回分图恢复；旧记录无切换按钮但自动拆分为第 1 张 `U1|V1|重新生成`、第 2 张 `U2|V2|重新生成`；新记录信息行 `Midjourney · V8.2 · 9:16 · HD`、旧记录 `Midjourney · V8.2 · 9:16`；快速创作预估仍 `≈ 32 点`；页面 console 无错误（脚本与截图在 `.tmp`，已清理）。
- 未验证：真实 AnyModelX V8.2 动作按钮展示与扣费、真实四宫格转存、真实 `REQUIRES_REVIEW`、Fast 凭据、真实 history 刷新后四宫格持久化（合成日志只验证读取与前端逻辑）。

### 13.5 待外部复核 / 用户拍板

1. ~~原生协议动作 `operation` 完全信上游按钮~~ **第七轮已修复**：`NativeOperationForButton(customId, label)` 二次校验，冲突/不可识别按钮丢弃或拒绝；剩余风险是真实 AnyModelX 未知按钮格式会被隐藏，需用真实 V8.2 响应核对。
2. 原生操作价缺失时按基础价回退是否接受？是否改为「原生协议必须配置操作价/档位」？当前用户模型基础价 3800、无 `price_tiers`，U1/HD/Creative 实际都会按 38 点扣，需提醒配置。
3. `REQUIRES_REVIEW` 立即失败退款是否可接受，是否要独立「待确认」状态 + 管理员核对/补结算？
4. Fast/Relax 是否按凭据速度自动切价，还是维持两把凭据 + 两个用户模型？
5. 四宫格额外产物使每个 4 图任务多 1 张存储（5 项），是否接受；旧记录无四宫格、信息行回退日志 prompt 的限制是否接受。
6. 按图拆分/旧记录启发式分组依赖按钮序号和条目顺序，是否需要服务端显式返回 `slot/total` 或改变按钮渲染策略。
7. 画布是否也需要分图/四宫格/一任务四节点；当前只做快速创作，已记 todo。
8. 真实 AnyModelX V8.2 验收结果（U/V、Creative/Subtle、平移/外扩、四宫格、扣费与预估一致性）；若有差异需拿真实响应核对。

### 13.6 当前结论

- 原生协议后端、计费、动作回源、`REQUIRES_REVIEW`、四宫格产物与恢复、版本选择、按图动作、分图/四宫格、信息行、模型拉取统一均已完成并自测通过；**尚未外部复核**。
- 本轮改动仍全部在工作区未提交（分支 `fcwx`，基线 `v0.21.9`）；未 commit / tag / push。

---

## 十四、第七轮外部复核：BYOK 代理授权、multipart、跨协议 URL、任务号、operation 与速度读取

> 第七轮复核结论：**需要修改，暂不建议合并**；未发现 P0，发现 4 个 P1、2 个 P2。复核方运行 `go test -count=1 ./...`、`tsc --noEmit`、`bun test` 均通过，但指出缺少对应回归用例、且部分边界只在代理 handler 分支绕过。以下问题已全部修复并自测复验；**本轮未联系外部复核方进行第八轮验证**。

### 14.1 P1-1 BYOK 代理接口绕过 `um` 与候选授权（已修复）

- **原问题**：`/api/ai-proxy` 在 `wallet.Plan` 命中 BYOK 后直接 `forwardBYOK`，没有经过 `chargeBeforeGenerate`，因此写请求可以不带 `um`、带无效/便宜 `um`，或使用已停用的渠道模型，仍用用户 MOAI 余额转发。
- **修复**：
  - `CreditService.AuthorizeGenerationWrite`：设置 `BillableWrite=true`、`SkipCharge=true`，复用唯一的 `quoteForGeneration` 做用户模型启用/分组启用、`credential + model` 候选、模型可识别校验；不扣点、不写流水。
  - `ProxyHandler.Forward`：命中 BYOK 后，非 GET/HEAD 写请求先调用 `authorizeGenerationWrite`，用户模型授权错误映射 403，其它错误 500，失败即返回、不进入 `forwardBYOK`；GET/HEAD 查询跳过（保持原有查询能力）；管理员不选用户模型的渠道调试例外保留，管理员带 `um` 仍按用户模型校验。
  - multipart 解析前移到 BYOK 判断之前：BYOK 写请求也能解析 `model` 做候选校验；`forwardBYOK` 增加 `bodyReader` 参数，multipart 用已缓存的临时文件转发（仍只尝试首个分组，保持原「不可重放」语义），JSON 仍用 `rawBody` 重放。
- **验证**：
  - `TestAuthorizeGenerationWriteSharedByProxy`（`generation_byok_authorization_test.go`，12 个子场景）：合法用户模型放行；缺/未知 `um`、停用模型/分组/渠道模型/密钥/渠道、只绑定便宜模型、模型为空、管理员无 `um`、管理员无效 `um` 的返回码/错误类型；全部断言余额 1000 与 0 条流水。
  - handler 级 `TestProxyBYOKWriteStillRequiresUserModelAuthorization`（`proxy_authorization_test.go`）：真实内存 SQLite + 加密 `RelayBinding` + 真实 `WalletService.Plan`（断言测试确实命中 BYOK）+ `Forward`；缺 `um`、未知 `um`、停用渠道模型（有效 `um`）都返回 403，余额不变、无流水；未发出上游请求（未进入转发）。
  - **未验证**：合法 `um` 的 BYOK 写请求成功转发（会调用 MOAI 网络，测试不联网）；由既有 BYOK 生成任务用例与 handler 拒绝用例共同覆盖。

### 14.2 P1-2 `/api/ai-proxy` multipart 重复 `model` 字段（已修复）

- **原问题**：`bufferMultipartBody` 对多个 `model` 直接 `fields.Model = 最后一个值`，原始 multipart 仍原样转发；上游若按首值解析会出现「按 cheap 计费/校验、按 expensive 执行」。
- **修复**：
  - `bufferMultipartBody` 对齐 service `parseMultipartBilling`：记录首个非空 `model`；后续不同值（忽略大小写）返回 `service.ErrBillingModelConflict`；相同值接受；空值忽略；单字段读取上限 4096+1 字节，超长拒绝；`seconds`/`duration` 冲突包装 `ErrInvalidBillingSeconds`。
  - `Forward` 对 `ErrBillingModelConflict`/`ErrInvalidBillingSeconds` 返回 400 并带真实错误（不再吞成「读取 multipart 请求失败」），发生在扣点/BYOK 转发之前。
  - **额外收紧 JSON**：`ExtractJSONModelStrict` 用 JSON token 流检查顶层重复 `model`，不同值/非字符串返回 `ErrBillingModelConflict`，相同值、空值、`null`、嵌套 `model` 接受；`ParseBillingParams` 与 handler JSON 路径共用；JSON 重复 model 也 400。
- **验证**：
  - `TestBufferMultipartBodyRejectsDuplicateModel`：不同值 `ErrBillingModelConflict`；相同值（含大小写）保留首值；空值不遮蔽后续值。
  - `TestProxyForwardRejectsDuplicateMultipartModel`：真实 `Forward` 返回 400、不扣点/不写流水；`TestProxyForwardRejectsDuplicateJSONModel` 同理。
  - `TestExtractJSONModelStrict`（service）：接受/拒绝用例（含嵌套、null、非字符串、非法 JSON）。
  - `TestBillingRejectsAmbiguousInputs` 新增 JSON 重复 model 与非字符串 model 用例。
- **未覆盖**：其它 JSON 重复 key（如 `quality`/`size`）未做通用拒绝；multipart 的 `size/quality` 仍走候选取最高价既有逻辑。

### 14.3 P1-3 生成任务未校验渠道协议与目标 URL 跨协议（已修复）

- **原问题**：`Create` 只在原生协议时检查目标 URL，未阻止 OpenAI/Gemini/MJ II/旧 midjourney 访问不属于自己协议的接口。
- **修复**：新增 `validateGenerationProtocolTarget(apiFormat, targetURL)`，在动作回源完成、`ParseBillingParams` 之前校验：
  - `midjourney_native`：仅原生创建（`/midjourney/tasks`）或动作（`/midjourney/tasks/<id>/actions`）；
  - `midjourney_ii`：仅 `/mj/submit/*`；
  - `gemini`：仅 Gemini 模型动作（`:generateContent` / `:streamGenerateContent` / `:predictLongRunning`）；
  - 其它协议（openai/minimax/sd/midjourney）：拒绝 `/mj/`、`/midjourney/` 与 Gemini 模型动作；
  - `apiFormat==""`（凭据不可用/无凭据管理员调试）跳过交叉校验：普通用户仍会被后续候选校验拒绝（保留既有 `disabled-credential/channel` 返回 `ErrUserModelMismatch` 的行为），管理员直连调试保持原样。
  - 动作任务先回源到源任务协议/地址，因此校验的是「来源协议 + 推导后的动作地址」，不会误伤前端传错 host/current 凭据的合法动作。
- **验证**：
  - `TestCreateRejectsCrossProtocolTargetURL`：12 个组合（OpenAI↔原生/MJ Proxy/Gemini；MJ II↔原生/OpenAI；原生↔MJ Proxy/Gemini/非创建接口；Gemini↔OpenAI/MJ Proxy/原生；旧 midjourney↔MJ Proxy），全部 `ErrJobInvalid`、无任务、无消费、余额不变。
  - `TestCreateAcceptsMatchingProtocolTargetURL`：OpenAI 图片、Gemini 模型动作、MJ II 提交接口正常入队并恰好 1 条消费。
  - `TestValidateGenerationProtocolTargetHelpers`：URL 分类与未知协议放行。
- **风险/待确认**：若存在「OpenAI 协议密钥访问自定义 MJ/Gemini 网关」的旧用法会被拒绝，应改用对应协议渠道；管理员无凭证直连仍放行（仅调试）。

### 14.4 P1-4 `REQUIRES_REVIEW` 提示保留任务号但用户拿不到（已修复）

- **原问题**：轮询返回 review 后只写「请保留任务号」，错误文案与 `GenerationJobView` 均未包含 `upstream_task_id`，用户刷新后无法提供任务号。
- **修复**：
  - `pollUpstream` 写入错误：`任务结果待确认（REQUIRES_REVIEW）：任务号 <id>，请保留任务号并联系管理员核对，不要重复提交`（无任务号时提示上游未返回任务号）；`finish` 落库为 `error_message`，保留 `upstream_task_id`。
  - `GenerationJobView` 新增 `reviewTaskId`（`json:"reviewTaskId,omitempty"`）；`jobViewColumns` 增加 `upstream_task_id`；`reviewTaskID(job)` 仅当 `status=failed` 且 `error_message` 含 `REQUIRES_REVIEW` 时返回任务号，其它任务不暴露上游 ID。
  - 前端 `GenerationJobView` 类型加 `reviewTaskId?`；`generationJobFailure` 在后端未拼文案时用 `reviewTaskId` 兜底；已有错误展示与重试拦截直接生效。
- **验证**：`TestNativeMidjourneyRequiresReviewStopsAndRefunds` 断言错误含 `task_review` 且 `jobView.ReviewTaskID == "task_review"`；`TestJobViewReviewTaskIDOnlyForRequiresReview` 断言其它失败/成功任务不返回；前端 `image-protocol.test.ts` 新增 `REQUIRES_REVIEW failure exposes the upstream task id for manual review`（154 pass）。
- **未验证**：真实 `REQUIRES_REVIEW` 响应（仍只有 mock）；当前仍按失败退款，未做「待确认」状态/人工补结算。

### 14.5 P2-5 原生动作计价完全信任上游 `operation`（已修复）

- **修复**：`NativeOperationFromCustomID`（`upscale_hd`→upscale_hd、`upsample`→upsample、`variation/high_variation/low_variation`→variation、`reroll`、`::pan`→pan、`::zoom`/`outpaint`→zoom、`upscale` 旧式不识别）；`NativeOperationFromLabel` 在 customId 不可识别时兜底（U/V、重抽、Creative/Subtle、平移、Zoom/Outpaint、Vary；未知文案返回空）；`NativeOperationForButton` 先 customId 再 label。
- `MidjourneyNativeActions`：`operation` 归一后必须与 `NativeOperationForButton` 一致，否则丢弃按钮；`midjourneyNativeActionOperation` 在动作提交时对已落库按钮再次校验（读取 `label`），冲突/未知返回失败 → `Create` 拒绝、不扣点。
- **验证**：`TestMidjourneyNativeActionsRejectsOperationMismatch`（upscale_hd 标 upsample、upsample 标 upscale_hd、未知 customId+未知 label 均丢弃；合法 upsample/pan/zoom 保留）、`TestNativeOperationFromCustomID`、`TestNativeOperationForButtonLabelFallback`、`TestMidjourneyNativeActionOperation` 冲突用例、`TestCreateMidjourneyNativeActionRejectsOperationMismatch`（Create 层拒绝且不扣点）。
- **兼容风险**：真实 AnyModelX 若某些动作 customId 与 label 都不含可识别关键词，会被隐藏/拒绝；需用真实 V8.2 响应核对。

### 14.6 P2-6 读取 MJ 速度失败静默降级 Relax（已修复）

- **修复**：`credentialMidjourneyMode` 改为 `(string, error)`，使用 `First` 查询 `midjourney_mode`；空凭据返回 `relax,nil`；查询失败/记录不存在返回 `读取 Midjourney 速度配置失败: ...`；`Create` 原生 imagine 分支遇错直接返回、不建任务；空值/非法值仍归一回 `relax`。
- **验证**：`TestCredentialMidjourneyModeReadErrorIsNotSilentlyRelaxed` 覆盖 fast 读取、非法值归一 relax、不存在凭据返回错误、空凭据默认 relax；`TestSaveCredentialMidjourneyNativeMode` 仍覆盖保存归一；`TestCreateMidjourneyNativeRejectsWhenModeReadFails` 用 GORM query 回调注入 `midjourney_mode` 读取失败，`Create` 返回「读取 Midjourney 速度配置失败: ...」、不建任务、不扣点、余额不变。

### 14.7 修复后验证状态

- 后端：`go build ./...`、`go vet ./...` 通过；`go test ./... -count=1` 全通过；顶层用例 **service 124 / mediapayload 16 / handler 16**。
- 前端：`tsc --noEmit` 0；`bun test` **154 pass / 0 fail（18 个文件）**。
- 格式/差异：`gofmt` 干净；`git diff --check` 通过。
- handler 级测试使用 `github.com/glebarez/sqlite` 临时文件库（Cleanup 关闭连接），真实 `WalletService.Plan` 命中 BYOK，不访问真实 MOAI；验证后无测试数据残留（测试库独立临时目录）。
- 本地 `docker compose -f .\docker-compose.local.yml up -d --build` 重建成功；`/api/health`、`/create`、`/canvas`、`/admin/channels`、`/admin/ai-logs` 均 200；server healthy、app 启动。
- 第七轮当时未做真实网络复验：BYOK 合法转发、跨协议拒绝只验证了「不进入转发/不扣点」路径；后续已按第八轮要求完成真实 AnyModelX V8.2 探测，见第十五节（BYOK 合法转发与 MOAI 仍待验证）。
- 文档：`AGENTS.md` 增补 BYOK 代理授权/协议校验/operation 二次校验/任务号/配置读取失败规则；`CHANGELOG.md`、`pending-test.mdx`、`REVIEW-MIDJOURNEY-II.md` 同步第七轮。

### 14.8 待确认 / 后续

1. BYOK 代理写请求强制 `um` 后，是否存在不传 `um` 的合法写接口（尤其文本/音频/文件 POST）会被误伤？管理员无 `um` 调试例外是否保留（当前保留）。
2. `apiFormat==""` 跳过跨协议校验是否可接受；是否需要管理员直连也按 URL 推断并拒绝 MJ/Gemini 专用接口。
3. JSON 其它重复 key 是否要统一拒绝；当前只严格处理 `model`。
4. 真实 V8.2 响应的原生动作 customId/label 兼容性；若有无法识别的按钮需补映射。
5. 真实 `REQUIRES_REVIEW` 复现与「任务号是否足够联系管理员核对」；是否引入待确认状态。
6. 真实 V8.2 → U1/Creative 扣费与四宫格转存验收（未由我方发起真实生成）。

---

## 十五、第八轮外部复核：JSON 重复计费字段与真实 AnyModelX V8.2 探测

> 第八轮复核结论：**仍需修改，暂不建议合并**；前 4 项修复被确认有效，剩余 **1 个 P1**（JSON 重复计费字段仍可绕过）与 **1 个 P2**（真实 V8.2 动作按钮格式未验证）。P1 已修复并补回归；P2 已用真实 AnyModelX 测试 Key 完成 5 次探测，验证了 V8.2 的 U1/V1/重抽真实格式，但本次响应未出现 Creative/Subtle/Pan/Zoom，仍不能宣称这些高级按钮的真实格式已验收。

### 15.1 P1：JSON 重复计费字段仍被 json.Unmarshal 末值覆盖（已修复）

- **原问题**：上一轮只对 `model` 做了严格重复 key 校验。`seconds`、`duration`、`durationSeconds`、`size`、`resolution`、`vquality`、`quality`、`parameters.*` 与 Gemini `generationConfig.imageConfig.imageSize` 仍通过 `json.Unmarshal`/`map[string]any` 解析，重复 key 静默取最后一个值；上游若按首值执行，平台可能按末值少扣（例如 `seconds:30` 后接 `seconds:1`、`size:"2K"` 后接 `size:"1K"`）。
- **修复**：在 `server/internal/service/billing_params.go` 新增 `ValidateBillingJSON`（`json.Decoder` token 流 + `UseNumber`，不依赖 `json.Unmarshal` 去重）：
  - 路径级检查（key 忽略大小写）：顶层 `seconds`/`duration`/`durationSeconds`/`size`/`resolution`/`vquality`/`quality`；`parameters` 下的同名六类字段；`generationConfig.imageConfig.imageSize`（同样覆盖重复的 `parameters`/`generationConfig` 子对象）。
  - 同一路径重复且取值不同 → `ErrBillingFieldConflict`（错误文案如「字段 seconds 重复出现且取值不一致（"30" 与 "1"）」）；相同值可接受（忽略大小写；数字与字符串同值归一，如 `30` vs `"30"`、`"030"`、`2K` vs `2k`）。
  - `null`/空字符串与具体值不同也拒绝；重复相同 `null` 接受；数组内对象、非计费路径上的同名 `size`（如 `options.size`）不误判。
  - 非法 JSON/非对象沿用原有宽松行为（第八轮当时；**第十六节已按用户确认改为拒绝非法 JSON**，非对象合法 JSON 仍容忍）。
  - 调用点：`ParseBillingParams` 的 JSON 分支（生成任务 `Create`、预估等共用）与 `ProxyHandler.Forward` 的 JSON 读取处（进入 BYOK/扣点/转发之前），都返回 400/`ErrJobInvalid`（代理为 HTTP 400），不扣点、不建任务、不转发。
  - `ExtractJSONModelStrict` 保留，继续单独严格校验 `model`；multipart 仍走既有 `parseMultipartBilling`/`bufferMultipartBody`。
- **测试**：
  - `TestBillingRejectsDuplicateJSONBillingFields`（service，17 个子场景）：`seconds`/`duration` 30/1、`parameters.durationSeconds`/`duration`、顶层与 `parameters` 的 `size`/`resolution`/`vquality`/`quality`、Gemini `imageSize`、大小写 key 不同值、数字/字符串不同值、重复 `parameters` 子对象、重复 `generationConfig` 子对象；均断言 `ErrBillingFieldConflict` 且文案包含字段。
  - `TestBillingAcceptsEqualDuplicateJSONBillingFields`（5 个场景）：数字/字符串同值、前导零、大小写 size、parameters.size 同值、Gemini imageSize 同值。
  - `TestValidateBillingJSONIgnoresUnrelatedNestedKeysAndArrays`：非计费路径同名 key、数组内对象不误报；顶层重复 size 报错；null 与具体值冲突；重复 null 接受；非法 JSON 不在此报错。
  - `TestCreateRejectsDuplicateJSONBillingFields`（service）：duplicate size/seconds/parameters.durationSeconds 经真实 `Create` 返回 `ErrJobInvalid`，无任务、无消费、余额 1000 不变。
  - `TestProxyForwardRejectsDuplicateBillingFields`（handler）：duplicate seconds/size/parameters.durationSeconds/Gemini imageSize 经真实 `Forward` + BYOK 夹具返回 400、文案含字段、无流水、余额不变、不转发。
- **未覆盖/边界（第八轮当时；跨路径冲突已由第十六节收紧）**：跨路径不同值（例如顶层 `size:"2K"` + `parameters.size:"1K"`）当时按既有「候选取最高价」合并；非计费 JSON 重复 key 未做通用拒绝；数组/对象类型的计费字段本身仍按原有忽略规则（重复不同数组不会逐一比较）。`size` 与 `quality` 属于不同语义组，同时给出是正常组合，仍取最高档。

### 15.2 P2：真实 AnyModelX V8.2 动作按钮探测（部分已验证，高级按钮待核对）

- **方法**：创建专用临时普通账号（`v82probe...`，测试后已清理），在本地已重建的 Docker server 上通过真实 `/api/generation/jobs` 调用 AnyModelX 原生凭据（`d9360e54305ddb8f963ed361`，Relax，用户模型 `f6467c6189d735716b408823`，平台测试点数仅充值到临时账号）。共 5 次真实任务：V8.2 生图（1:1）、U1、V1、V8.2 生图（9:16）、U1（9:16）。全部 succeeded；无失败重试。
- **真实结果**（时间为 2026-12-22 UTC+8，约 12:32–12:43；任务记录与临时 raw 证据文件均已清理，仅保留本摘要）：
  1. 1:1 生图 `e818b4e9e3b1b6dcc859101e` → task `task_WfeUhjnQA7EpuvtUp28udaAVFzr18vAq`：原始 `actions` 9 个，应用解析 9 个。U1–U4 为 `upsample`，customId 形如 `MJ::JOB::upsample::1::task_WfeUhjnQA7EpuvtUp28udaAVFzr18vAq::amx1_0`；重抽 label「重新生成」、`MJ::JOB::reroll::0::...::amx1_4`；V1–V4 为 `variation`、`MJ::JOB::variation::1..4::...::amx1_5..8`。
  2. U1 动作 `fc6ef672a1963348858b2f6e` → task `task_HnvlmIXmB1Kx8FT6c4iQ0YdTI0KIKpU3`：原始 actions 仅 1 个：重抽（`reroll`，`...::amx1_0`）；解析 1 个，**没有** Creative/Subtle/Pan/Zoom。
  3. V1 动作 `c82439780c05a5146c73ccf4` → task `task_AjcqKhRx5tP48w9uPiNJdGoi4QaBSnG0`：返回 4 张单图 + 9 个按钮（与 1:1 生图相同的 U1–U4/重抽/V1–V4 格式），解析 9 个。
  4. 9:16 生图 `6fb1e5afe7c7ab3b04791f8e` → task `task_xw6LORC0yLcl905P44uVFyjpzYzON1SX`：9 个按钮，格式同上，解析 9 个。
  5. 9:16 U1 动作 `cad8b118c485e0bd537649f6` → task `task_VwIxfjkQGSwDPGGdpLXr6W63puvokpGD`：原始 actions 仅重抽 1 个，解析 1 个，同样没有高级按钮。
- **结论**：真实 V8.2 的 **U1–U4、V1–V4、重新生成（reroll）** 的 customId/label/operation 格式与本地映射一致；5 次响应中原始 `actions` 数量与应用解析数量全部相等（没有按钮被本地二次校验误丢）。但本次探测的所有 U1 单图都只返回「重新生成」，**没有出现 Creative/Subtle、Pan、Zoom 按钮**；因此这些高级按钮的真实 customId/label 仍未验证，P2 不能算完全关闭。
- **增强兼容性与健壮性（HD 依据标准 Midjourney 文档，不是 AnyModelX 实测）**：`NativeOperationFromCustomID` 增加 `upsample` + `subtle/creative` → `upscale_hd`，覆盖 `MJ::JOB::upsample_v7_2x_subtle::...` / `..._creative::...`、`upsample_v6_2x_subtle` 等标准高级放大 customId；`upscale_hd` 仍优先。动作识别改为**只解析动作段**（`MJ::JOB::<action>::...` / `MJ::<action>::...`），不再对整个 customId 做 `Contains`，避免随机 taskId 中出现 `upsample`/`creative` 等词被误判；新增 `MJ::JOB::upsample::1::task_creative_abc::amx1_0` 等防误判用例。新增 `TestMidjourneyNativeActionsAcceptsHDUpscaleCustomIDVariants` 与 `TestNativeOperationFromCustomID` 变体用例；真实的 AnyModelX 高级按钮一旦出现，仍需再核对。
- **成本与清理**：平台测试点数只充到临时账号（20,000，5 次共扣 19,000，剩 1,000，均随账号删除）；未动 admin（余额仍 44,500）与 TEST 账号。AnyModelX 侧 5 次调用按文档单价估算约 $0.155（2×V8.2 Relax 生图 $0.045 + 2×U1 $0.01 + 1×V1 $0.045），实际以 AnyModelX 账单为准。已按临时 user_id 精确删除 5 条 generation_jobs、5 条 credit_transactions、5 条 ai_call_logs、17 条 user_files、17 条 user_resources 及临时 app_users，并核对所有 user_id 相关表为 0；未触碰其他用户数据。
- **仍待**：真实响应出现 Creative/Subtle/Pan/Zoom 时，验证其 customId/label/operation 能否被 `NativeOperationForButton` 识别（尤其 AnyModelX 是否使用 `upsample_vX_2x_*` 等非 `upscale_hd` 命名）。若上游不返回这些按钮，就应保持不展示（当前策略正确）。

### 15.3 修复后验证状态

- 后端：`go build ./...`、`go vet ./...` 通过；`go test ./... -count=1` 全通过；顶层用例 **service 128 / mediapayload 18 / handler 17**。
- 前端：`tsc --noEmit` 0；`bun test` **154 pass / 0 fail（18 个文件）**（前端本轮无改动）。
- 本地 Docker 已用当前代码重建；真实 V8.2 探测就是通过重建后的 server 完成；`/api/health` 等此前 smoke 正常。
- 文档：`AGENTS.md` 补充「不能只修 model，所有 JSON 计费字段路径级重复校验」；`CHANGELOG.md`、`pending-test.mdx`、`todo.mdx`、`backend-database.mdx` 与两份审查文档同步第八轮。
- 未做：真实 Creative/Subtle/Pan/Zoom 按钮响应；真实 BYOK 转发/扣费核对（仍待 MOAI 测试）；真实 `REQUIRES_REVIEW` 复现。

### 15.4 待确认 / 后续

1. 非计费 JSON 重复 key 是否也统一拒绝？当前仅覆盖计费/模型路径，避免误伤上游 `parameters` 中非计费扩展字段。
2. ~~跨路径 `size`/`quality` 不同值目前取最高候选~~ **已由用户确认并在第十六节收紧**：跨路径同义字段冲突直接拒绝（`size` 与 `quality` 属不同语义组，属正常组合，仍按候选取最高档）。
3. 真实 AnyModelX 高级按钮（Creative/Subtle/Pan/Zoom）的 customId 格式；需要一次返回这些按钮的真实 U1/后续响应来核对。
4. `REQUIRES_REVIEW` 是否改独立待确认状态；`apiFormat==""` 跨协议放行与 BYOK 管理员免 `um` 例外均按既有设计保留。

---

## 十六、用户确认后的边界收紧：跨路径计费字段冲突 + 非法 JSON

> 第八轮收尾时列出三个待确认项，用户确认：**A（跨路径同义计费字段不同值）与 C（非法 JSON）按严格方案拒绝，B（非计费重复 key）保持宽松**。本节记录落地结果。

### 16.1 A：跨路径计费字段冲突（已收紧）

- **规则**：`ValidateBillingJSON(raw, apiFormat)` 在完成同一路径重复 key 检查后，比较同一类计费字段在两个位置的取值：
  - 分辨率/尺寸组：顶层 `size` / `resolution` / `vquality` 与 `parameters.size` / `parameters.resolution` / `parameters.vquality`。两边各自形成归一组（大小写、数字/字符串同值归一，如 `2K` = `2k`）；两边都非空且集合不同 → `ErrBillingFieldConflict`。
  - 质量组：顶层 `quality` 与 `parameters.quality`；两边都非空且不一致 → `ErrBillingFieldConflict`。
  - **Gemini**（仅 `apiFormat=gemini`）：`generationConfig.imageConfig.imageSize` 与其它分辨率字段（顶层/parameters 的 size/resolution/vquality）同时存在时必须一致，否则冲突。
  - `null`/空字符串在跨路径比较中视为未设置（如顶层 `size:2K` + `parameters.size:null` 接受）；同值/等价重复（顶层 `size:2K` + `parameters.size:2k`、顶层 `size:2K` + `parameters.resolution:2K`）接受。
  - 时间字段的跨位置冲突仍由既有 `extractBillingSeconds` 负责（不同值已拒绝，同值接受），这次不重复实现。
  - 非 Gemini 协议里的 `imageSize` 不参与比较（它在该协议下不是计费来源）；但同一路径重复不同值仍会被路径级校验拒绝。
- **错误示例**：顶层 `size:"2K"` + `parameters.size:"1K"` → `计费字段存在冲突: 顶层与 parameters 的分辨率/尺寸字段取值不一致（顶层 ["2k"]，parameters ["1k"]）`；顶层 `quality:"high"` + `parameters.quality:"low"` → 对应 quality 文案；Gemini `imageSize:"4K"` + 顶层 `size:"2K"` → `Gemini imageSize 与其它分辨率字段取值不一致（imageSize "4k"，其它 ["2k"]）`。
- **行为**：代理入口在扣点/BYOK 转发前返回 400；生成任务 `Create` 返回 `ErrJobInvalid`，不建任务、不扣点。之前「合并候选取最高价、不会少扣但可能多扣」的模糊行为已不再存在。
- **测试**：
  - `TestBillingRejectsCrossPathBillingConflicts`（8 场景）：size/resolution/vquality 顶层 vs parameters 同名；`size` 对 `parameters.resolution`；顶层 size+resolution 与 parameters 不一致；quality；Gemini imageSize 与顶层/parameters 不一致。
  - `TestBillingAcceptsEquivalentOrUnsetCrossPathBillingFields`（8 场景）：同值/大小写、跨名同值、quality 同值、不同组字段共存、null/空串视为未设置、Gemini 同值、非 Gemini imageSize 不参与。
  - `TestCreateRejectsDuplicateJSONBillingFields` 新增 cross-path size 场景（Create 拒绝且无任务/无消费/余额不变）。
  - handler `TestProxyForwardRejectsCrossPathAndMalformedBillingJSON` 中 3 个跨路径场景（size/quality/Gemini imageSize），真实 `Forward` 400 且无流水、余额不变、不转发；Gemini 场景使用 `newProxyAuthHarnessWithFormat(t, "gemini")` 的真实协议夹具。

### 16.2 C：非法 JSON 不再宽松回退（已收紧）

- **规则**：`ValidateBillingJSON` 遇到 JSON 语法错误、截断、尾部逗号、根值后的多余 token/垃圾（`{...}{...}`、`{...} garbage`）时返回 `ErrBillingJSONSyntax`；不再让 `ParseBillingParams` 回退到默认 1 秒，也不再让代理继续转发。
  - 空请求体、空对象、合法非对象 JSON（数组/标量）仍按原行为容忍（解析器不从中推导计费参数）；根对象/数组内的正常字段逻辑不变。
  - 代理入口在 JSON 读取后立即校验，返回 400；生成任务 `Create` 返回 `ErrJobInvalid`（文案含「JSON 请求体格式错误」），不建任务、不扣点、不转发。
  - 同一文档既有重复冲突又有语法错误时，先遇到的冲突仍按 `ErrBillingFieldConflict` 返回；两者都是 400/拒绝，不会进入计费或转发。
  - 旧的 `TestParseBillingParamsInvalidBodyFallsBack` 已拆为：`TestParseBillingParamsEmptyOrNonObjectBody`（空/空对象/合法数组仍接受）与 `TestParseBillingParamsRejectsMalformedJSON`（`not-json`、尾部逗号、尾部垃圾 → `ErrBillingJSONSyntax`）。
- **测试**：
  - `TestValidateBillingJSONIgnoresUnrelatedNestedKeysAndArrays` 增加 5 个非法 JSON 样例（截断、尾部逗号、尾部垃圾、两个对象拼接等）与 4 个合法非对象样例。
  - `TestParseBillingParamsRejectsMalformedJSON`（3 场景）。
  - `TestCreateRejectsMalformedBillingJSON`（3 场景：尾部逗号、截断、尾部垃圾；真实 `Create` → `ErrJobInvalid` + 无任务/无消费/余额不变）。
  - handler `TestProxyForwardRejectsCrossPathAndMalformedBillingJSON` 中 2 个 malformed 场景：400 且文案含「格式错误」，无流水、余额不变、不转发。

### 16.3 B：非计费字段保持宽松（未改）

- 非计费路径上的重复 key（如 `seed`、`style`、自定义扩展字段、`options.size`）以及数组内对象继续不拒绝；它们不参与平台计费，避免误伤上游扩展参数。
- 跨路径的 `seconds`/`duration` 等仍按旧一致性校验；顶层 `size`/`quality` 等之外的非计费字段不受影响。

### 16.4 验证状态

- 后端：`go build ./...`、`go vet ./...` 通过；`go test ./... -count=1` 全通过；顶层用例 **service 132 / mediapayload 18 / handler 18**。
- 前端本轮无改动：`tsc --noEmit` 0；`bun test` **154 pass / 0 fail（18 个文件）**。
- 本地 Docker 已重新构建，`/api/health`、`/create`、`/canvas` 均 200。
- 文档：`AGENTS.md`、`CHANGELOG.md`、`pending-test.mdx`、`backend-database.mdx`、两份审查文档已同步。
- 仍未关闭：真实 AnyModelX 高级按钮（Creative/Subtle/Pan/Zoom）格式（第十五节），真实 BYOK 转发与 `REQUIRES_REVIEW` 复现；用户已授权真实消耗，后续每次探测会报告调用次数与估算金额。

---

## 十七、用户新需求：Midjourney Fast 用户可切换 + 用户模型倍率（已实现并真实探测）

> 需求：用户侧有一个按钮切换 MJ Fast；管理员不再在「渠道 → 密钥」配置 MJ 速度，而是在用户模型里配置 Fast 倍率；用户切 Fast 时按 Relax 价格 × 倍率计费。用户已确认：**仅原生 AnyModelX 第一版**、**默认 2.00、范围 1.00–10.00、全部原生 MJ 费用统一乘倍率（含 HD/动作）**、**旧双凭据/双用户模型由后台手动合并、旧记录缺速度按 Relax**、真实消耗可继续但需报告用量。

### 17.1 数据与计费

- `user_models` 新增 `mj_fast_multiplier_bps BIGINT NOT NULL DEFAULT 20000`（万分比：20000 = 2.00×，范围 10000–100000）。后台/公开接口字段为小数 `mjFastMultiplier`；后台输入 `1.00–10.00`，服务端 `NormalizeMJFastMultiplierBps` 转万分比并校验。AutoMigrate 给现有用户模型补默认 2.00（本地 21 个模型全部为 20000）。
- 计费顺序：`userModelCostInTx` 先按原规则算 Relax 价格（基础价/档位/HD/`mj:*` 动作价/按秒），`midjourneyMode=fast` 时再 `ApplyMJFastMultiplier`：`ceil(relaxCost × bps / 10000)`，向上取整；倍率异常小按 1 倍、异常大封顶 10 倍、缺失按 2 倍，避免少扣。`QuoteForGeneration` / `EstimateMidjourneyImage` / `Create` 共用同一实现。
- `ChargeForGenerationInput` 新增 `MidjourneyMode`；`Create` 把本次任务的 mode 写入扣费、`generation_jobs.midjourney_mode` 与视图 `midjourneyMode`；`Get`/`List` 的裁剪列也包含它。
- 原生动作任务继承源任务的 `midjourney_mode`（客户端对动作传的 speed 不采信；源任务为空/旧数据按 Relax），并同样乘倍率；旧源任务没有 mode 时动作按 Relax。
- `EstimateMidjourneyImage` 入参新增 `MidjourneyMode`；`GenerationJobHandler.Estimate` 请求体新增 `speed`；非原生协议/非法 speed 返回 `ErrJobInvalid`。

### 17.2 渠道密钥与旧配置

- `ChannelCredential.MidjourneyMode`、`CredentialInput`/`CredentialView` 字段、`SaveCredential` 读写与 `ListForUser` 下发全部移除；后台 `/admin/channels` 的「MJ 速度」表单项及 `midjourneyMode` 状态/请求字段移除。旧数据库列 `channel_credentials.midjourney_mode` 保留但不再读取；`schema.sql` 已去掉该列。
- 旧 Relax/Fast 两把同 Key 凭据可合并为一把；旧 Fast 用户模型可合并为一个并配置倍率。未做自动数据迁移（项目未上线）；旧任务/旧记录缺 mode 时按 Relax。
- 原生凭据仍要求一 Key 一凭据；`normalizeMidjourneyMode` 继续用于上游 body 归一（relax/fast）。

### 17.3 提交与安全边界

- `POST /api/generation/jobs` 新增查询参数 `speed=relax|fast`（空 = relax）；`GenerateJobHandler.Create` 传入 `CreateGenerationJobInput.MidjourneyMode`；原生 imagine 写入 body `mode`、存储 mode；非原生协议传 `fast` 直接 `ErrJobInvalid`（不能按 Relax 计费却让上游高速执行）；非法值 `ErrJobInvalid`。
- 原生 body 的 `mode` 由服务端按 `speed` 覆盖（忽略 body 自带的 `mode`）；提示词中的 `--fast` / `--relax` / `--turbo` 在规范化时被剥离（`stripNativeMidjourneySpeedFlags`），调用日志记录剥离后的 prompt；因此手写参数不能绕过按钮/计费。
- BYOK 原生 Fast：仍写上游 `mode:"fast"`、任务记录 mode=fast，但平台 `SkipCharge`，不乘倍率；管理员不选用户模型的渠道调试同理。
- 非原生（MJ II / 旧 midjourney / OpenAI 等）不开放速度切换；`speed=fast` 被拒。

### 17.4 前端

- 全局 `AiConfig` 新增 `mjSpeed?: "relax" | "fast"`（默认 `relax`，`normalizeConfig` 归一，zustand persist 持久化）。画布节点 `CanvasNodeMetadata.mjSpeed` 为节点级覆盖；`buildGenerationConfig` / 两个面板的 `buildNodeConfig` / `buildImageGenerationMetadata` 均带入并沿用。
- `MidjourneyParamsButton` 新增 `speed` / `onSpeedChange` / `fastMultiplier` props；原生 MJ 时在「MJ 参数」旁渲染可见的 `Relax | Fast ×N` 分段按钮（仅原生、有回调时显示；按钮文字放在内层 span 以避开全局 button color 规则），默认 Relax；`Relax/Fast` 文案由 `midjourneySpeedLabel` 生成。
- 快速创作（`views/create/index.tsx`）：从 `effectiveConfig.mjSpeed` 读速度，切换写 `updateConfig("mjSpeed", …)`；预估 hook 传 `speed`；`snapshotConfig` 带 speed；`requestMeta.midjourneyMode` 记录；`applyImageJobSuccess` / `onSubmitted` 用任务返回的 `midjourneyMode` 回填；重试按 `item.requestMeta.midjourneyMode`（旧记录默认 relax）并在原生候选上设置；结果信息行 `midjourneyResultMetaParts` 显示 `Fast`；预估文案/提示显示 `（Fast ×N）`。
- 画布（`components/canvas/canvas-config-node-panel.tsx` / `canvas-node-prompt-panel.tsx`）：切换写节点 `mjSpeed`；预估传 speed；`Fast ×N` 显示；`buildImageGenerationMetadata` 写入节点；`handleRetryNode` 读取保存的 `mjSpeed`（旧节点缺省按 relax）。
- 请求层：`requestImageJob` 通过 `midjourneyRequestSpeed(config)` 只给 `midjourney_native` 传 `speed`（其它协议 undefined）；`createGenerationJob` 把 `speed` 拼进查询串；`requestMidjourneyActionJob` 不传 speed（服务端继承）；`GenerationJobView` / `ItemRequestMeta` 新增 `midjourneyMode`。
- 后台：`/admin/channels` 移除 MJ 速度；`/admin/user-models` 的定价弹窗新增「MJ Fast 倍率」（默认 2、1–10、两位小数、保存前校验）；`updateGroupModel` / `createModel` / `saveModelOrder` 请求体都带 `mjFastMultiplier`（拖动排序不能把它重置为默认）；`UserModelItem` 新增 `mjFastMultiplier` 与 `userModelMjFastMultiplier` 默认 2 的解析。

### 17.5 配置导入导出与 schema

- `ConfigTransferService.ExportUserModels` 输出 `mjFastMultiplier`；`ImportUserModels` 读取并校验（缺省默认 2.00），更新/插入用户模型均写 `mj_fast_multiplier_bps`。
- `server/internal/database/schema.sql`：移除 `channel_credentials.midjourney_mode`，`user_models` 增加 `mj_fast_multiplier_bps BIGINT NOT NULL DEFAULT 20000`（`generation_jobs` 本就不在该历史 schema 文件内，由 GORM AutoMigrate 管理）。
- `SaveModel` 由 PG 专用 `INSERT … ?::jsonb … ON CONFLICT` 改为 GORM `Clauses(OnConflict)` + `serializer:json`，同时支持 PostgreSQL 与测试 SQLite；保留 `syncCapabilities` 后置同步。

### 17.6 测试

- 后端新增 `midjourney_fast_test.go`（7 个顶层用例）：倍率 helper/校验/向上取整/默认与封顶；Fast 基础价 2 倍、任务落库/视图/List/Get 返回 mode；用户模型 1.5 倍；Fast 动作继承（U1 10→20、Creative 90→180，客户端传 relax 不覆盖源 fast）；非法 speed 与非原生 fast 均拒绝且不扣点/不建任务；提示词 `--fast/--relax` 剥离 + body mode 被忽略（Relax 即使 body 写 fast 仍按 relax）；Fast 预估（Relax 1 / Fast 2 / Fast HD 4）与实际 Create 扣费一致。
- 调整旧测试：删除凭据速度相关 3 个用例（`TestSaveCredentialMidjourneyNativeMode`、`TestCredentialMidjourneyModeReadErrorIsNotSilentlyRelaxed`、`TestCreateMidjourneyNativeRejectsWhenModeReadFails`）；`TestCreateMidjourneyNativeImagineNormalizesRequestAndBillsHD` 改为显式 `MidjourneyMode:"fast"`（HD 200×2=400，余额 600）；其他原生动作/预估用例仍按 Relax（测试种子里的旧 mode 参数保留但不再生效）。
- 当前后端：`go test ./... -count=1` 全通过；**service 140 / mediapayload 18 / handler 21**（service 新增视频编码解析/转码 4 例；handler 新增 3 个大文件上传读取用例，见第十八、十九节）。
- 前端新增 `tests/midjourney-speed.test.ts`（5 个用例）：请求速度只对原生、`Fast ×N` 文案、用户模型倍率解析、画布节点/全局速度与生成元数据、`createGenerationJob` 查询串 `speed=fast`/不带；`tests/midjourney-action-flow.test.ts` 新增 4 个用例（Fast 生成请求与 requestMeta、MJ II 不写 mode、重试沿用原模式/旧记录 relax、刷新恢复补齐 mode）；`midjourney-estimate.test.ts` 新增 Fast/Relax/旧调用不传 speed 的请求体验证；`midjourneyResultMetaParts` 含 Fast。当前 **166 pass / 0 fail（20 个文件）**；`tsc --noEmit` 0。
- 旧前端用例全量仍通过（154 → 164）。

### 17.7 真实 Fast 探测与消耗

- 用**临时管理员/测试账号**（注册后临时改 role=admin、仅该临时账号充值 20,000 测试点）在重建后的 server 上：创建临时分组 + 用户模型「MJ Fast Probe」（基础价 38 点、倍率 **2.5**、候选 AnyModelX 原生模型）；后台 API 保存后数据库 `mj_fast_multiplier_bps=25000`；`POST /api/generation/estimate`：Relax = **38 点**，Fast = **95 点**（38×2.5）。
- 通过真实 `/api/generation/jobs?...&speed=fast` 提交一次 AnyModelX **V8.2 Fast** 生图（body 规范化后落库 `{"mode":"fast","model":"midjourney","prompt":"… --ar 1:1"}`），任务 `16bf9c75cef9dce63ef6ada1` 成功：`midjourney_mode=fast`、视图 `midjourneyMode=fast`、扣点 **-9500**（内部单位，=95 点；余额 20,000→10,500）、上游任务 `task_zw5t5Sei5fDinVIiEK2d6MxMdC0zfmvL`、AI 日志成功。
- 消耗：这 1 次真实 Fast V8.2 生图，按 AnyModelX 文档 Fast 生图约 **$0.075**（实际以 AnyModelX 账单为准）；平台点数为临时账号测试点（100% 随账号清理）；上一轮真实探测的 5 次/约 $0.155 仍是历史记录。**本轮合计新增真实调用 1 次（约 $0.075）**；后续如再消耗会单独报告。
- 清理：临时账号（`fastprobe...` / ID `b8b4c61ed3cb9647f0978562`）、临时用户模型（`71e66a36326bc12a190e8363`）、临时分组（`95c5e165fd7f2b17b1af8390`）及其 1 job、1 流水、1 日志、5 files、5 resources 全部按精确 ID 删除，核对 0 残留；admin 44,500 与 TEST 账号未变。

### 17.8 仍未做 / 边界

- **MJ II / 旧 midjourney** 第一版不开放 Fast 切换（`speed=fast` 会被拒）；如未来要 MJ II 也支持，需要另设协议传递方式與计费规则。
- 统一倍率意味着 Fast U1 也 ×倍率，而 AnyModelX 上游 U1 的 Fast/Relax 价格相同、Creative Fast 约 1.78 倍；这是用户确认的业务简化，不是上游价格等比映射。需要按操作精确 Fast 价可后续加每操作 Fast 价格。
- 本次真实 Fast 只验证了**生图**；Fast 动作继承、Fast 退款、Fast HD 等由自动化 SQLite/handler 测试覆盖，未逐项真实消耗验证。
- 未做浏览器实点按钮的 Playwright 验收（组件/请求/流程已由 tsc + bun + 真实 API 验证；当前容器页面 200）。
- 旧凭据/旧用户模型不自动合并；旧记录无 mode 按 Relax；`channel_credentials.midjourney_mode` 历史列保留但废弃。
- 真实 Fast 使用已配置的 AnyModelX 管理凭据（临时账号使用），按用户授权已报告消耗。

---

## 十八、画布上传 16MB 视频卡在「服务器处理中」（已修复并实测）

- **现象**：上传约 16.1MB 的 `testvideo.mp4` 到画布，浏览器上传进度到 100% 后一直显示「服务器处理中」，没有生成节点；数据库没有产生 `user_files` / `user_resources` 记录。
- **根因（两层）**：
  1. Next 16 的 rewrite 代理默认 `experimental.proxyClientMaxBodySize = 10MB`；`/go-api/storage/files` 走 rewrite，超过 10MB 的正文被截断并只打一条警告：`Request body exceeded 10MB for /go-api/storage/files. Only the first 10MB will be available...`。客户端已把整个 16.1MB 传完，但 Go 的 `io.ReadAll` 一直等不到完整 Content-Length，请求卡住、无 Gin 完成日志。
  2. 即使代理修好，Go `StorageHandler.Upload` 仍用 `io.LimitReader(body, MaxReferenceImageBytes+1)`（15MB+1）读取**所有类型**上传；16.1MB 视频会被截成 15MB 后保存（参考图 15MB 检查只针对 `image/`，视频不报错），产生损坏文件。
- **修复**：
  - `web/next.config.ts`：`experimental.proxyClientMaxBodySize = "512mb"`（同时保留 `proxyTimeout: 300000`），略高于 Go 500MB 上限，让超限由 Go 返回明确 413。
  - `server/internal/service/storage_service.go`：新增 `MaxUploadBytes = 500 * 1024 * 1024`（与远端媒体 500MB 上限对齐）。
  - `server/internal/handler/storage_handler.go`：上传读取改用 `readUploadContent(body, MaxUploadBytes)`，多读 1 字节判断超限，超限返回 413「文件超过 500MB 上传限制」；参考图 `MaxReferenceImageBytes = 15MB` 校验保持不变（只针对 reference 来源图片）。新增 `storage_handler_test.go` 覆盖 16MB+ 内容完整读取、超限判定、读取错误透传。
- **实测（修复后）**：用临时普通账号把用户同一份 `C:\Users\Milo_\Downloads\testvideo.mp4`（**16,903,891 字节**）以 `X-Resource-Source: canvas-upload` 通过 **Next 端口 3380** 的 `/go-api/storage/files` 上传：
  - HTTP 200，`{"code":0,"data":{"url":"http://imagedav.boieds.rest/images/.../video-....mp4"},"msg":""}`；
  - 耗时 **28.32s**（其中 Go 日志显示 DB 写入 16.9MB 仅约 **0.76s**，其余主要是同步 WebDAV 上传到 imagedav）；
  - `user_files.bytes = 16,903,891`，`mime_type=video/mp4`，`user_resources` 记录标题 `testvideo.mp4`、source `canvas-upload`；
  - 本地文件与从站点下载的 SHA-256 完全一致：`EB730722FF8169E6DD569A5BDD3A6C77D73F06F470B1D63C7D887F8B1F2ED8C2`；
  - 重建后 App 日志不再出现 `Request body exceeded 10MB`。
- **清理与资源**：临时普通账号及其 1 个 `user_files`、1 个 `user_resources` 已按 user_id 精确删除并核对为 0；admin 44,500 与 TEST 未动。本次无 AnyModelX 外部调用、无平台点数消耗。
- **说明**：当前 WebDAV 同步是阻塞在响应里的，16MB 视频约 28 秒“服务器处理中”属正常处理耗时；本次只修复卡死/截断，没有改动 WebDAV 同步语义。如后续希望上传响应不等待 WebDAV，需要另行确认异步/降级方案。

---

## 十九、iOS HEVC 视频预览黑屏：上传自动转 H.264 + 旧节点提示（已实现并实测）

- **现象**：上传的 `testvideo.mp4` 上传成功、节点 0:02/0:18 在走、有声音，但画面全黑。ffprobe：`codec_name=hevc`、`codec_tag_string=hvc1`、`yuvj420p`、590×902、18.85s（`.mp4` 只是容器，里面是 H.265）。当前 Chrome `canPlayType('video/mp4; codecs="hvc1"')=""`、`avc1`=`probably`；Chrome 播放 HEVC 时不触发 `error`，`videoWidth=0`、`readyState=4`、时间仍前进；原文件第 2 秒帧正常（黄色玩偶），同一 Chrome 播 H.264 转码版正常出图。
- **方案（同步归一化，优化为“转码后更小更快”）**：没有做后台队列。上传时同步探测 + 转码：16.9MB HEVC/18.85s 在容器内 ffmpeg 转 H.264 仅约 1.6s，输出 2.19MB，随后 WebDAV 只传 2.19MB；实测整个上传响应从之前 28.32s 降到 **4.22s**。原文件仍保留，不丢画质。
- **后端实现**：
  - `server/internal/service/video_codec.go`（新）：纯 Go 遍历 MP4 `moov/trak/mdia/minf/stbl/stsd` 与 `hdlr`，读取视频/音频 sample entry；只有视频 `avc1`/`avc3` 且音频为空或 `mp4a` 才认为浏览器可直接播放；不依赖 ffprobe 进程。
  - `server/internal/service/video_normalize.go`（新）：`NormalizeVideoForUpload`——H.264/AAC MP4 原样保留；HEVC/hvc1、其他编码、非 MP4（如 quicktime）转 H.264/AAC MP4；ffmpeg 参数 `libx264 -preset veryfast -crf 20 -pix_fmt yuv420p -profile:v high -level 4.1` + `scale=trunc(iw/2)*2:trunc(ih/2)*2` + AAC 128k + `+faststart`；超时 3 分钟；转码失败回退原文件并标 `Unsupported`（不阻断上传）；结果再解析校验确实 `avc1+mp4a`。
  - `server/internal/service/storage_service.go`：新增 `SaveAuxFile`（只写 `user_files`，不登记 `user_resources`、不同步 WebDAV）；`server/internal/handler/storage_handler.go`：视频上传时调用归一化，转码成功把原文件保存到 `original:<原 storageKey>`，资源 `metadata_json` 写 `transcoded/sourceVideoCodec/videoCodec/originalStorageKey/originalBytes/originalMimeType`；失败写 `videoUnsupported` 并记日志；视频响应补充 `bytes/mimeType/videoCodec/transcoded/videoUnsupported/originalStorageKey/originalBytes/originalMimeType`。
  - `server/Dockerfile`：运行镜像 `alpine:3.21.3` + `apk add --no-cache ca-certificates tzdata ffmpeg`（带 libx264/ffprobe；解决本地 `alpine:3.21` 实际是 3.20.10 导致包不匹配的问题）。server 镜像 55MB→233MB（本地）。
- **前端实现**：
  - `services/file-storage.ts`：视频上传后 `url` 使用服务端归一化地址（`storageFileUrl(storageKey)`），不再用本地 HEVC Blob 对象 URL；视频尺寸从归一化后的地址读取（避免 HEVC 下 `videoWidth=0` 回退 1280×720）；`UploadedFile` 带 `originalStorageKey/originalBytes/originalMimeType/videoCodec/transcoded/videoUnsupported`；`setMediaBlob` 的视频导入也返回服务端地址；快速创作视频参考类型改为规范化后的 `mimeType`。
  - `canvas-node-factory.ts` / `types/canvas.ts`：`videoMetadata` 写入上述字段；`project.tsx` 的节点下载优先 `originalStorageKey`（原画质，quicktime 用 `.mov`），保存素材/参考仍用规范化 H.264。
  - `lib/video-playback.ts` + `components/canvas/canvas-node.tsx`：Chrome 不支持 HEVC 时不会 error，改为在 `loadeddata/canplay/playing` 用 `videoWidth===0 && readyState>=2` 判断；节点显示“当前浏览器无法解码此视频 / 可能是 HEVC / H.265 编码。重新上传后会自动转为 H.264 预览；旧文件请点「替换视频」…”的覆盖提示，不再纯黑。上传响应 `videoUnsupported=true` 时立即显示同一提示。
- **自动化**：`server/internal/service/video_codec_test.go` 新增 4 个顶层用例（合成 MP4 的 hvc1/avc1/avc3/AC-3/AV1 解析、可播放判断、H.264 原样保留、失败回退、真实 ffmpeg 生成 HEVC→H.264 转码）；`web/tests/video-normalize-preview.test.ts` 2 个用例（归一化节点元数据、HEVC `videoWidth=0` 判定）。当前 **service 140 / mediapayload 18 / handler 21**，web **166 pass / 20 文件**；`tsc --noEmit` 0。
- **真实端到端（临时普通账号，经 Next 端口 3380）**：
  - 上传用户同一份 `testvideo.mp4`（16,903,891 字节，HEVC）→ HTTP 200，耗时 **4.22s**（修复前 28.32s）；响应 `transcoded=true, videoCodec=h264, bytes=2188989, originalBytes=16903891, originalStorageKey=original:video:..., originalMimeType=video/mp4`。
  - `user_files` 两条：`video:...` 2,188,989 字节 H.264；`original:video:...` 16,903,891 字节原 HEVC；`user_resources` 一条，`metadata_json` 含 `sourceVideoCodec=hvc1/transcoded=true/originalStorageKey...`。
  - 规范化文件 ffprobe：`h264 High avc1 yuv420p 590×902 + aac LC mp4a`，时长 18.853s；Chrome 无头截图正常显示黄色玩偶画面（206,799 字节截图）；下载原文件 SHA-256 与本地原文件一致（`EB7307…D8C2`）。
  - 清理：临时普通账号、2 条 user_files、1 条 user_resources 按 user_id 精确删除并核对 0；admin 44,500、TEST 未动；无 AnyModelX 调用、无点数消耗。
- **残留/边界**：
  - 旧画布里的 HEVC 节点不自动迁移：会显示新提示，需点「替换视频」重新上传；参考缩略图/素材卡片等其它 `<video>` 位置未逐一加提示（新上传都已是 H.264，旧文件可能仍黑）。
  - 转码是同步上传请求的一部分：常见短视频很快（16.9MB HEVC 转码 1.6s）；超长/超大视频受 3 分钟转码超时限制，超时会回退原文件并提示。单文件上传上限仍 500MB；未做后台队列/进度百分比。
  - 编码判断基于 MP4 sample entry（`avc1/avc3 + mp4a/无音轨`），未细查 10-bit H.264/HDR/多音轨等；这类异常会由 `videoWidth=0` 兜底提示。转码统一 8-bit yuv420p/AAC、CRF20，无 HDR 色调映射；原文件保留可供下载。
  - 旧视频「下载」仍按节点 `originalStorageKey` 取原文件；素材库“保存”保存的是规范化 H.264 文件。
  - 未做浏览器实点整个画布上传流程的自动化（已用 Next 真实 HTTP 上传 + DB/ffprobe/Chrome 无头播放 + 前端单元/tsc 验证）。
