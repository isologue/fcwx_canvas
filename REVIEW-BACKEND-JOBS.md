# 后端生成任务改造 · 代码审查清单

> **状态：清单内条目均已处理，本文件保留为审查记录。** 逐条结论见各条目标注；汇总见第七节。外部复核已进行到第十一轮（第四轮：退款后产物残留；第五轮：文件任务重复转存；第六轮：成功结算事务失败时误删产物；第七轮：重启恢复退款却留下产物；第八轮：产物键未落库时同样会留下产物；第九轮：反查失败被当成无产物；第十轮：退款后清理失败不会重试；第十一轮：扣点与入队非原子），均已修复，见第七节末尾「后续追加」与第五节验证表。
>
> 供外部 AI 审查使用。请按本文档的「审查优先级」逐块进行，不要只看 diff 行数。
>
> - 仓库：`infinite-canvas`（方寸万象 / FCWX）
> - 分支：`feat/backend-generation-jobs`（基于 `fcwx` 的 `eb656685`，**未提交、未打 tag、未推镜像**）
> - 基线：`eb656685 release: v0.21.5`
> - 规模：40 个文件修改（+1397 / −3796），新增 8 个文件约 2900 行（数字含后续死代码清理）

---

## 一、这次改动要解决什么

改造前：非流式生成（同步图片、音频，以及异步图片/视频/文件任务）全部由**浏览器**完成——前端自己直连上游、自己轮询异步任务、自己把结果转存到本站、自己结算点数。后果是：切页 / 刷新 / 关标签页 = 生成中断，结果丢失，点数已扣。

改造后：这些生成全部变成**后端任务**。浏览器只做两件事——提交任务、轮询任务状态。上游请求重放、异步轮询、结果转存、点数扣退全部在 Go 服务端完成。

**明确不动**：文本流式生成（SSE 透传）保持原样，不走队列。

---

## 二、改动功能清单

### A. 新增：任务表与执行引擎（后端）

| 文件 | 行数 | 内容 |
|---|---|---|
| `server/internal/model/generation_job.go` | 92（新） | `generation_jobs` 表模型。状态 `queued/running/succeeded/failed/cancelled`，阶段 `queued/requesting/polling/downloading/done`，类型 `image/video/audio/file` |
| `server/internal/service/generation_job_service.go` | 1184（新） | 队列执行引擎（核心） |
| `server/internal/service/generation_job_settings.go` | 182（新） | 队列参数读写 + 校验 + 进程内缓存 |
| `server/internal/service/billing_params.go` | 254（新） | **服务端自行解析计费参数**（模型/秒数/画质），不信任前端传值 |
| `server/internal/mediapayload/mediapayload.go` | 614（新） | 从既有 `task_verify.go` 抽出的上游响应解析工具（复用，非重写） |
| `server/internal/handler/generation_job_handler.go` | 191（新） | HTTP 层：提交/查询/列表/取消 + 管理端设置读写 |

**执行引擎的关键行为：**

- `Create()` 顺序：校验 → 推断 `apiFormat` → 解析计费参数 → 判定 BYOK → **入队前扣点** → 落库（落库失败退点）→ 唤醒调度
- 调度：`dispatchLoop` + `wake` 通道，全站并发上限 / 单用户并发上限
- 执行：`runJob` → `execute`（同步请求重放 / 异步任务轮询）→ `collectResult`（转存）→ `finish`（结算）
- 终态统一收敛到 `finish()`：成功标记 `settled_success`，失败/取消/超时按同一 `request_id` 幂等退款
- 重启恢复：`recoverInterrupted()` 把中断的 `queued/running` 捞回；已有上游任务地址的继续轮询，没有的按失败退点
- 清理：`cleanupLoop` 每 30 分钟删除超过保留期的已结束任务
- 超时：排队超时（`expireQueued`）、执行超时（`context.WithTimeout`）
- 取消：`cancels` map 持有 cancel func，`Cancel` 触发 context 取消

**可调参数**（存 `shared_configs(config_key='generation_jobs')`，管理端改完即时生效）：

| 参数 | 默认值 |
|---|---|
| 全站并发 | 8 |
| 单用户并发 | 2 |
| 排队等待上限 | 600 秒 |
| 单任务执行上限 | 900 秒 |
| 上游轮询间隔 | 3 秒 |
| 记录保留 | 7 天 |

**接口：**

```
POST   /api/generation/jobs                提交任务
GET    /api/generation/jobs                当前用户任务列表
GET    /api/generation/jobs/:id            查询单个任务（轮询用）
POST   /api/generation/jobs/:id/cancel     取消
GET    /api/admin/generation-jobs/settings 读队列参数（管理员）
PUT    /api/admin/generation-jobs/settings 写队列参数（管理员）
```

### B. 新增：管理端配置页（前端）

| 文件 | 行数 | 内容 |
|---|---|---|
| `web/src/app/admin/generation-jobs/page.tsx` | 186（新） | 三块配置面板：并发/排队、执行与轮询、记录保留；6 个数字输入框 |
| `web/src/components/layout/app-sidebar.tsx` | +3/−3 | 侧边栏管理入口「生成任务」 |
| `web/src/components/layout/app-top-nav.tsx` | +1 | `PAGE_TITLES` |
| `web/src/components/layout/mobile-nav-drawer.tsx` | +3/−3 | 移动端导航入口 |

### C. 新增：前端任务客户端

| 文件 | 行数 | 内容 |
|---|---|---|
| `web/src/services/api/generation-jobs.ts` | 231（新） | 提交/查询/取消/轮询封装；`runGenerationJob` 统一入口；`jobAuthHeaders` |

轮询常量：间隔 1500ms，总超时 20 分钟。

### D. 改造：四个生成协议接入任务队列

| 文件 | 改动 | 内容 |
|---|---|---|
| `web/src/services/api/image.ts` | +126 | `requestImageJob` + `buildImageJobRequest`；Gemini 目标地址特判 |
| `web/src/services/api/video.ts` | +214/−? | `requestVideoJob`；四种协议构造器（OpenAI / MiniMax / SD / Gemini） |
| `web/src/services/api/audio.ts` | +84/−? | `requestAudioJob` + `buildAudioRequest` |
| `web/src/services/api/editable-files.ts` | +49/−? | `requestFileJob` + `buildFileJobPayload` |

### E. 改造：快速创作页（最大的页面级迁移）

`web/src/views/create/index.tsx`（+?/−?，净变化约 814 行改动）

- 图片 / 视频 / 音频 / 文件四种模式全部改走 `requestImageJob` / `requestVideoJob` / `requestAudioJob` / `requestFileJob`
- `onSubmitted` 把 `jobId` 立即落进 `user_generation_logs`，供刷新后续查
- 删除：`pollUntilSettled`、`importInBackground`、`fallbackImageLogParams`、`reportImageCall`、全部 `settle*` 系列、`consumePendingGenerationCharges`
- 保留：`fcwx:image-log-updated` / `fcwx:media-log-updated` 事件广播

### F. 改造：画布（第二大迁移）

`web/src/views/canvas/project.tsx`（733 行改动）

- 新增：`mediaFromJobItem`、`updateCanvasJobProgress`、`failCanvasTask`、`applyCanvasJobMedia`
- 重写：`pollCanvasGenerationTask`、`runCanvasImageGeneration`、`runCanvasVideoGeneration`、音频路径
- `stopGenerationByRunningId` 改为调 `cancelGenerationJob`
- 删除：原有的等待器（waiter）机制
- `web/src/types/canvas.ts`：`CanvasGenerationTaskMetadata` 大幅精简（去掉 `createResponse`/`pollPath`/`pollUrl`/`chargeRequestId`/`logParams`/`logReported`/`requestParams`）
- `web/src/views/canvas/hooks/use-plugin-host.tsx`：插件节点生成改走任务

### G. 改造：计费与钱包（后端）

| 文件 | 改动 | 内容 |
|---|---|---|
| `server/internal/service/credit_service.go` | +52 | 新增 `ChargeForGeneration`（入队前扣点）；保留旧 `chargeBeforeGenerate` |
| `server/internal/service/wallet_service.go` | +25 | 新增 `RouteForJob`（按持久化的绑定重建 BYOK 路由） |

`ChargeForGeneration` 的跳过规则：非写请求跳过、无 `credential_id` 跳过、管理员无 `um` 跳过；普通用户无 `um` 直接报错 `ErrUserModelRequired`。

### H. 改造：日志与展示

| 文件 | 改动 | 内容 |
|---|---|---|
| `server/internal/service/generation_log_service.go` | +6/−? | 归一化判定同时认 `jobId`（原先只认旧链路的 `task` 字段） |
| `web/src/lib/image-generation-log.ts` | +4/−? | `canPollImageItem` 接受 `jobId \|\| task` |
| `web/src/types/image-generation.ts` | +11/−? | 增加 `jobId?`、`byok?` |

### I. 其他

- `server/internal/model/core.go`：`NewModels()` 注册新表
- `server/internal/router/router.go`：装配 service、启动调度器、注册 6 条路由
- `docs/content/docs/development/backend-database.mdx`：新增「2.9 生成任务」章节 + 建表 SQL
- `docs/content/docs/progress/pending-test.mdx`：新增待测清单
- `CHANGELOG.md`：`Unreleased` 归纳

---

## 三、审查优先级

### P0 — 必须先看，看错会直接造成资损或数据损坏

**1. 计费正确性（`credit_service.go` `ChargeForGeneration` + `generation_job_service.go` `finish`）**

审查重点：

- 入队扣点与 `finish` 结算/退款是否严格配对？有没有「扣了点但任务永远不到终态」的路径（如进程崩溃、DB 写失败）？
- 退款是否幂等？依赖 `credit_transactions` 的 `refunded=false AND settled_success=false` 条件，请确认并发/重试下不会重复退款。
- **成功**任务绝不能被退款（`settled := status == succeeded` 的分支）。请确认没有反向路径。
- `BillableWrite: byokBindingID == ""` —— BYOK 任务不扣平台点数，是否正确？
- 计费参数由 `billing_params.go` 服务端解析。**请重点检查这里有没有可被前端伪造的路径**，导致低价扣费。

**2. 上游地址校验与 SSRF（`proxy_service.go` 现有逻辑 + `generation_job_service.go` `doRequest`）**

- 任务把浏览器传来的 `target_url` 存库后重放。请确认非管理员的任务仍受「目标地址必须在渠道 baseUrl 之下」限制。
- `UserIsAdmin: job.UserRole == "admin"` —— `UserRole` 是**建任务时**落库的角色。请审查：角色变更后重放是否越权？
- 请求头白名单 `jobHeaderAllowList`（`content-type`/`accept`/`authorization`/`x-goog-api-key`/`x-api-key`）是否足够？有无遗漏可被利用的头？

**3. 队列与并发的竞态**

- `running` / `perUser` / `cancels` 三个字段靠单个 `sync.Mutex` 保护。请检查加锁范围是否有遗漏、是否持有锁做 IO。
- `dispatchOnce` 的「查库→占用→更新状态」是否有 TOCTOU（两个调度循环同时捞到同一条任务）？
- `recoverInterrupted` 与 `dispatchLoop` 启动时序是否可能重复执行同一任务？

**4. 幂等与重复结算**

- `finish()` 用 `Where("id = ? AND status IN (queued,running)")` 做条件更新，`RowsAffected == 0` 时直接返回（不重复结算）。请确认这个保护在所有调用路径都成立。
- `writeCallLog` 用任务 ID 作为日志 ID，重复写不产生多条。请确认 upsert 语义真的成立。

### P1 — 重要，影响功能正确性

**5. 旧结算链路残留（已核实，请重点复核）**

迁移后 `web/src/services/ai-request-guard.ts` 的整套「待结算扣点」机制**已失去作用对象**：

- `pending` 只在 axios 拦截器里、对发往 `/ai-proxy` 的 POST 请求注册（`ai-request-guard.ts:29`）
- 而四种生成请求现在都走 `/go-api/generation/jobs`，不再命中 `/ai-proxy`
- 因此 `consumePendingGenerationCharges()` 遍历的 `pending` 集合**恒为空**，不会触发任何退点

**已确认的残留调用点：**

| 位置 | 状态 |
|---|---|
| `project.tsx:697` `consumePendingGenerationCharges(...)` | **实际是空跑**，不产生任何结算。但注释仍写「只消费本次停止涉及的请求」，会误导后续维护者 |
| `image.ts:1275/1278`、`video.ts:183/199/200`、`audio.ts:118`、`editable-files.ts:76/77` | 全部位于**已无调用方**的旧函数内部（如 `createImageGenerationTask`），属死代码连同死引用 |

**请审查者确认并给出处理建议：**

1. `project.tsx:697` 这行是否应该删除？（保留会让人误以为前端还在负责退点）
2. `ai-request-guard.ts` 整体是否可以删除？它仍被 `app-providers.tsx:40` 安装，但安装后只对 `/ai-proxy` 生效——而 `/ai-proxy` 现在只服务**文本流式生成**（不走队列、仍由前端直连）。请判断：文本流式是否仍需要这套扣点机制？如果需要，则**不能删**；如果不需要，可整体移除。

> 这一条是我在准备本清单时新发现的，之前未意识到。**当时**判断这是优先项，因为它涉及「点数扣了但没人退」的实际资损风险面。下方「处理结论」是最终结果。

**处理结论（已执行）**：

- 两个问题都答「可以删」，已全部删除。判断依据：文本流式生成走 `fetch(aiApiUrl(config, "/responses"))`（[image.ts:466](web/src/services/api/image.ts:466)），**不经过 axios**，因此 `installAiRequestGuard` 注册的 axios 拦截器对它根本不生效——这套机制对现存所有调用都没有作用对象。
- 删除范围：`web/src/services/ai-request-guard.ts` 整个文件（114 行）、`app-providers.tsx` 的安装调用与 import、`project.tsx` 的 `consumePendingGenerationCharges` 调用与 import，以及 4 个 api 文件里仅剩 `import` 的 `chargeRequestIdOf`/`settleGenerationCharge`。
- 连带清理（同一根因）：服务端 `/generation/settle` 路由、`ProxyHandler.Settle`、`task_verify.go`（800 行）+ `task_verify_test.go`（200 行）、`CreditService.SaveChargeTask`/`ChargeTask`、`proxy_handler.go` 里记录上游任务 ID 的那段逻辑，以及 `credit_transactions` 的 `upstream_task_id`/`upstream_poll_url`/`upstream_poll_path`/`upstream_model` 四个已无人写入的字段。
- 验证：前端全仓 `ai-request-guard` 0 引用；`POST /api/generation/settle` 返回 404；`gofmt`/`go build`/`go vet`/`go test` 全通过；真实环境取消任务仍 `refunded=t` 全额退点。

**6. 重启恢复语义（`recoverInterrupted`）**

- 只有已拿到 `upstream_task_id` + `upstream_poll_url` 的异步任务能续跑；同步请求执行中被中断的按失败退点。请确认这个判定没有漏洞（比如异步任务但 poll_url 为空的情况）。

**6. 轮询与结果解析（`pollUpstream` / `collectResult` / `mediapayload`）**

- 文件任务的轮询地址推导分支：`/ppt|psd|svg|editable-file` → `/editable-file-tasks/<id>`。请核对该规则对各类上游协议是否都正确。
- 部分图片协议只认 POST 查询，`fetchPoll` 会在 GET 返回 400/404/405/415/422 时改发 POST。请确认不会误判。
- 结果转存多 URL 时部分失败（`lastErr` 吞掉继续）——是否应该整体失败？

**7. BYOK 路由（`wallet_service.go` `RouteForJob` + `byokKey`）**

- 分组密钥按需创建并加密存储（`user_relay_keys.api_key_cipher`）。请确认令牌不会落进 `generation_jobs`。
- `byok_group` 在轮询阶段复用，避免换组后查不到任务。请确认换组边界。

**8. 前端刷新续查（`generation_log_service.go` + `index.tsx`）**

- 归一化逻辑从「只认 `task`」改成「认 `task` 或 `jobId`」。请确认没有把真正中断的旧记录误判成可轮询。
- 前端恢复路径需要从 `user_generation_logs` 读出 `jobId` 再续查。请确认刷新后确实能拿到。

### P2 — 需要看，质量与可维护性

**9. 代码重复：`task_verify.go` 与 `mediapayload.go`**

**状态：已解决——`task_verify.go` 整体删除。**

`server/internal/handler/task_verify.go` 约 800 行（审查当时未被修改），其内部工具函数与新的 `mediapayload.go` 存在**重复实现**。当时的评估问题：

- 是否应该让 `task_verify.go` 改为委托调用 `mediapayload`，消除重复？
- 当前两份实现并存是否有行为不一致的风险？（`task_verify_test.go` 仍引用旧实现）

**处理结论**：选择「整体删除」而非「委托重构」。理由：`task_verify.go` 的 34 个函数里，除 `captureTaskFromResponse`、`verifyTaskFailed` 外全部只被它自己的测试引用；而这两个仅存的入口唯一的调用方是 `ProxyHandler.Settle`（已随 P1-5 一并删除）。即整条链路已成孤岛，改成委托只会留下一层没有调用方的转发。`task_verify_test.go` 的 12 个用例随被测对象一起移除，`mediapayload.go` 中已无重复实现。

**10. 死代码（已逐个核实）**

**状态：全部已删除。**

以下导出**确认无外部调用方**，属于迁移后遗留，建议删除：

| 文件 | 无调用方的导出 |
|---|---|
| `image.ts` | `createImageGenerationTask`、`pollImageGenerationTask`、`requestEdit`、`requestGeneration` |
| `video.ts` | `requestVideoGeneration`、`storeGeneratedVideo` |
| `audio.ts` | `requestAudioGenerationWithCharge`、`storeGeneratedAudio` |
| `editable-files.ts` | `createEditableFileTask`、`pollEditableFileTask` |
| `web/src/lib/image-generation-log.ts` | `restoreImageLogResources` |

**需要留意、不能直接删的两项：**

- `settleVideoTaskCredits`（`video.ts:77`）**仍有 3 处内部调用**（`video.ts:122`、`130`、`144`），但它服务于旧的 `requestVideoGeneration` 链路。如果 `requestVideoGeneration` 确认删除，这个函数才会变成真正的孤岛。请一并评估。
- `normalizeImageLogItem`（`image-generation-log.ts:32`）被同文件 `restoreImageLogResources`（第 95 行）调用；两者构成一个**互引的孤岛**，外部无人使用。可整体删除。

**审查者请注意**：我上一轮曾误以为「定义即引用」，实际核对后如上表。删除前请再确认一遍 `web/src/views/canvas/` 与 `use-plugin-host.tsx` 没有间接使用。

**处理结论**：两处「留意项」判断都成立，已删。实际删除量远超上表（上表只是首轮抽样的 8 个）：

- `image.ts` 1521 → 816 行：删除全部旧直连链（24 个函数）及因此失去调用方的 3 个工具函数。
- `video.ts` 875 → 596 行：删除旧链及 9 个随之孤立的 `create*VideoTask`/`poll*Task`/`delay`；`settleVideoTaskCredits` 确认随 `requestVideoGeneration` 一起消失。
- `audio.ts` 233 → 174 行；`editable-files.ts` 164 → 107 行；`image-generation-log.ts` 156 → 109 行（`restoreImageLogResources` + `normalizeImageLogItem` 互引孤岛整体删除，`canPollImageItem` 因 `create/index.tsx` 仍在用而保留）。
- 已复核 `web/src/views/canvas/` 与 `use-plugin-host.tsx`：无间接使用。
- 测试同步处理：`image-protocol.test.ts`、`editable-files.test.ts`、`image-log-recovery.test.ts` 改写到新入口（`requestImageJob`/`requestFileJob`/`canPollImageItem`+`compactImageLogTraces`）；`merge-regression.test.ts` 的 24 个用例全部测试已删旧 API（另有一个不存在的 `model-plugin` 模块导入），整体移除，其中唯一仍有效的「画布分组上下文」用例迁到新建的 `canvas-group-context.test.ts`。

**11. 页面级改动的风险面**

- `create/index.tsx` 与 `canvas/project.tsx` 合计改动 1500+ 行，且删除了原有等待器/结算机制。请重点核对：**是否有旧代码仍在假设「前端自己结算点数」**，导致扣点或退款遗漏。
- 图片卡片的 `requestMeta` / `byok` 标记、多图候选（MJ 一次作业多图）展示是否仍正确。

**12. 文档与实现是否一致**

- `backend-database.mdx` 2.9 节的字段清单、索引、生命周期描述是否与 `model/generation_job.go` 完全对应。
- `pending-test.mdx` 的验收点是否都可实际复现。

### P3 — 可选，风格与规范

**13. 项目规范符合度（对照 `AGENTS.md`）**

- 后端：`handler/` 只做 HTTP、`service/` 放业务、`model/` 只放结构。新代码是否越界？
- 前端：API 调用是否都在 `web/src/services/api/`？页面私有逻辑是否放在页面目录？
- 是否有无必要的转发组件、过多 props 传递？
- 颜色是否只来自 `design-tokens.ts`，是否用了语义 token（`bg-surface`/`text-fg`/`border-line`）？
- 文案是否保持中文？

**14. 命名与注释**

注释是否解释「为什么」而非「做什么」；中文注释风格是否一致。

---

## 四、已知的取舍与限制（不算缺陷，但请确认是否可接受）

1. **`headers_json` 明文存请求头（不做密钥脱敏）**。曾实现过「任务结束抹掉鉴权头」的方案，已按要求**完整回退**。理由：真实密钥（托管渠道、MOAI 分组）都由服务端加密存储并注入，浏览器只带占位符；未来不再允许用户自填分组 key（已由 MOAI 个人令牌替代）。因此任务表只会有占位符。**但请审查：如果未来放开本地密钥，这里是否会被重新利用。**

2. **`headers_json` 不是加密列**。若认为敏感等级需要提高，请给出建议。

3. **`task_verify.go` 与新 `mediapayload.go` 并存**（见 P2-9）。**——已不再并存：`task_verify.go` 整体删除。**

4. **历史调用日志的两个耗时字段为 0**。迁移后新建的任务已正确记录「上游结果耗时 / 本地处理耗时 / 总耗时」，旧数据不回溯补算。

5. **`multipart` 请求体上限 192 MiB**，与 `maxJobRequestBodyBytes` 一致。请确认这个上限对视频/大图上传是否合理。

6. **文本流式生成未纳入队列**。若上游文本接口也需要排队，这是后续独立工作。

---

## 五、验证状态（我这边已做的）

| 项目 | 结果 |
|---|---|
| `gofmt -l .` | 干净 |
| `go build ./...` | 通过 |
| `go vet ./...` | 通过 |
| `go test ./internal/...` | 全绿 |
| `npx tsc --noEmit` | 0 错误 |
| `docker compose up -d --build` | 成功 |
| 页面 200 | `/`、`/create`、`/canvas`、`/admin/ai-logs`、`/admin/generation-jobs` |
| 真实出图（管理员托管渠道） | 成功，产物落 `user_files`，存储地址可读 |
| 真实出图（TEST 用户绑 MOAI，BYOK） | 成功，`byok=true`，不扣平台点数 |
| 失败退点 | 通过，`refunded=t` |
| 取消退点 | 通过，`refunded=t` |
| 并发限流 | 单用户并发 1 时 1 执行 / 3 排队 |
| 管理端改参数 | 写入后即时生效，无需重启 |
| 快速创作刷新续查 | 刷新后任务继续并成功出图 |
| 画布节点生成 | 成功并落进节点 |
| 调用日志耗时 | `total 18.41 / upstream 17.22 / local 1.189` |
| 前端测试 | 57 pass / 0 fail（11 个文件） |
| 候选重试：提交阶段失败仍换候选 | 通过（Playwright 真实浏览器，换到候选 2 出图，仅 1 条任务） |
| 候选重试：提交后失败不换候选 | 通过（排队超时 1 秒，仅 1 次 POST / 1 条任务） |
| 时长冲突/超限 | 通过，`seconds=1`+`duration=30` 与 `duration=3601` 均返回 400 |
| Gemini 模型冲突 | 通过，URL 与请求体模型不一致返回 400 |
| Gemini 4K 档位计价 | 通过，基础价 1 点 / `4K|high` 16 点，4K 请求实扣 1600 内部单位 |
| 排队取消竞态 | 通过，取消后 `cancelled`、无产物、已退点 |
| 主产物/超限/调度窗口 | 通过，单元测试覆盖产物角色识别、超限识别、`saturatedUsers` |
| multipart 重复 model | 通过，`model=expensive`+`model=cheap` 返回 400；同值重复允许 |
| 保存阶段取消 | 通过，取消后 `cancelled`、`refunded=t`、无产物、未成功结算 |
| 只回 zip_url 的文件任务 | 通过，`FindResultURLsWithRole` 角色保留，主文件缺失时整单失败 |
| 执行超时落在保存阶段 | 通过，`failed`「生成超时，点数已退回」、`refunded=t`、无产物（30 秒时限 + 锁 `user_files` 复现） |
| 前端等待上限与超时语义 | 通过，上限按服务端 24h+12h 取值；到期带 `GENERATION_WAIT_EXPIRED` 保留可恢复状态 |
| 取消/超时退款后产物清理（第四轮） | 通过，真实双结果地址时序：取消后 `files=0 res=0 refunded=t`，超时（30 秒时限）同结果；服务端日志确认清理分支执行 |
| 文件任务重复转存（第五轮） | 通过，完整 `runJob → execute → collectResult`：每地址仅下载 1 次，成功 `files=2 resources=1`；取消/超时退款后 `files=0 resources=0` |
| 成功结算事务失败（第六轮） | 通过，注入 `credit_transactions` 写入错误：一次性错误 → `failed` + 退款 1 条 + 产物清理；持续错误 → 保持 `running`、产物保留、不伪造终态 |
| 扣点原子性（第十一轮） | 通过：注入 `generation_jobs` 插入失败 → 任务 0 条、消费流水 0 条、余额不变；正常创建 → 各 1 条、余额按价扣减 |
| 退款后清理重试（第十轮） | 通过：触发器挡住删除 → 首次 `failed`+退款 1 条+`files=1`+`cleanup_pending=true`；故障解除后再次恢复 → `files=0`、退款仍 1 条、标记清除 |
| 反查失败（第九轮） | 通过：注入 `user_files` 查询错误 → 任务保持 `running`、无退款流水、产物未删除；只有查询成功且为空才退款 |
| 产物归属（第八轮） | 通过：产物落库同事务写 `user_files.job_id`；重启按 `job_id` 反查，查得到但无法确认完整 → 退款并清理（`files=0 resources=0`） |
| 重启恢复（第七轮） | 通过：产物齐全 → 补成功结算（不退款、产物保留）；产物缺失 → 退款并清理残留；结算仍失败 → 保持 `running`、产物保留 |

**未验证 / 覆盖不足：**

- 视频、音频、文件三种任务的**成功路径**只有部分实测，未逐一跑通全部协议。
- 插件节点生成未逐一实测。
- 重启恢复（异步任务续轮询）未在真实中断场景下验证。
- 多图候选（MJ 一次多图）后的展示未回归。

---

## 六、给审查者的建议提问

1. `finish()` 的条件更新 + `RowsAffected` 判断，是否在所有调用路径上都能防住重复退款？有没有「先退款成功、状态更新失败」的窗口？
2. `UserRole` 在建任务时落库、执行时使用，是否存在角色变更导致的越权？
3. `dispatchOnce` 的并发占用是否有 TOCTOU？能否构造出同名任务被执行两次？
4. `billing_params.go` 的计费参数推断能否被构造请求体欺骗？
5. `headers_json` 不脱敏的实际风险边界，在「真实密钥永不给浏览器」的前提下是否可以接受？
6. ~~`task_verify.go` 与 `mediapayload.go` 的重复实现，是否有行为不一致的隐藏 bug？~~ 已随 `task_verify.go` 删除失效。
7. `create/index.tsx` 与 `project.tsx` 的 1500 行改动里，是否残留「前端自己结算」的旧代码路径？

---

## 七、处理结果汇总

| 条目 | 结论 |
|---|---|
| P0-1 取消排队任务不退点 | 已修复（`Cancel` 改 `load()` 完整行），实测 `refunded=t` + 余额全额回补 + 重复取消幂等 |
| P0-2/3/4 计费、SSRF、竞态、幂等 | 复核确认现有实现成立（事务化结算、`expectStatus` 条件更新、`RowsAffected` 保护）；`billing_params_test.go` 补 10 个用例锁定计费参数不可伪造 |
| P1-5 旧结算链路残留 | 已整体删除：前端 `ai-request-guard.ts` + 后端 `/generation/settle` + `Settle` + `task_verify.go` + `SaveChargeTask`/`ChargeTask` + `credit_transactions` 4 个无用字段 |
| P1-6 重启恢复语义 | 复核确认判定成立（无 `upstream_task_id`/`poll_url` 的同步任务按失败退点） |
| P2-9 两端重复实现 | 已解决：`task_verify.go` 删除，不再并存 |
| P2-10 死代码 | 全部删除；4 个 api 文件合计 2793 → 1693 行，`image-generation-log.ts` 156 → 109 行 |
| P2-1/2/3/4/5/6 小项 | 全部处理（`expireQueued` 列裁剪、画布结算调用删除、临时目录清理、重复注释删除、超时硬编码加注释、补计费测试） |
| P3-13/14 规范与命名 | 复核通过：`gofmt` 干净、API 调用均在 `services/api/`、文案中文、无新增转发组件 |
| 四-3 `task_verify` 并存 | 已不存在 |
| 候选渠道重试时机（后续追加） | 已修复：只在「任务还没提交成功」时换候选；提交后失败（执行超时/排队超时/上游报错/内容拒绝）不再换候选重跑。快速创作页图片、局部修改、记录内重试三条漏判路径补齐，画布补 `isNonRetryableGenerationError` 判断与「没有可用渠道」提示。7 条候选循环语义统一 |
| 过期测试与僵尸用例（后续追加） | 已修复：3 处 `/api` 旧前缀断言改为 `/go-api`，1 处夹具 `capability`→`capabilities`，删除 2 个引用已删模块的 `test.skipIf` 僵尸用例；前端测试 57 pass / 0 fail |
| 外部复核第二轮 3 项 P1 / 1 项 P2（后续追加） | 已全部修复：multipart 重复 model 拒绝、执行中取消写终态并与成功结算互斥、文件产物按角色识别（主文件必须存在）、刷新恢复复用可重试轮询 |
| 外部复核 7 项 P1 / 2 项 P2（后续追加） | 已全部修复。计费侧：Gemini 模型以 URL 为权威并拒绝冲突、`imageSize` 同步图片计价上下文、时长冲突/超限/非法一律拒绝。任务侧：排队取消改用条件更新并回落取消执行上下文、下载链路贯穿任务 context 且结算前复核状态、文件任务要求主产物成功、响应超限明确失败、调度窗口先排除满额用户。前端：查询失败不再等同于生成失败 |
| 外部复核第四轮 1 项 P1（后续追加） | 已修复：取消/超时退款后按结果条目统一清理已保存产物——新增 `discardItems`，在 `runJob` 的超时/取消/状态已被裁决三条退出分支及「成功结算后复核最终状态」处调用，转存失败后补 ctx 判断。真实时序验收：修复前退款后仍余 `files=2 res=2`，修复后 `files=0 res=0 refunds=1`，超时同结果；日志确认清理分支执行。另修正复核指出的「清理用例未复现真实时序」问题 |
| 外部复核第五轮 1 项 P1（后续追加） | 已修复：文件任务在通用循环之前分流到按角色转存，每个产物只下载保存一次（此前重复转存导致成功时 4 条文件记录、退款后第一批残留）。复核脚本对修复后代码已无法命中第二次 ZIP 下载（`primary=1 zip=1 files=2`）；新增真实链路回归用例 3 个，变异验证可复现原缺陷（`files=4 resources=2`） |
| 外部复核第六轮 1 项 P1（后续追加） | 已修复：成功结算事务失败时不再误删产物。结算后按终态分流（succeeded 保留 / failed-cancelled 清理 / running 先补失败结算退点，确认终态后才清理），补结算最多 3 次、间隔 200ms 递增，仍失败则保留产物。修复前现象（`running` + 未退款 + `files=0`）已由注入数据库错误的端到端用例锁定；变异验证可复现原缺陷 |
| 外部复核第十一轮 1 项 P1（后续追加） | 已修复：`CreditService` 拆出事务内实现并新增 `ChargeForGenerationInTx`，`Create` 把扣点与任务插入放进同一事务、任一步失败整体回滚，删掉补退款兜底。变异验证可复现原缺陷（`jobs=0 consume_rows=1 balance=400`） |
| 外部复核第十轮 1 项 P2（后续追加） | 已修复：`generation_jobs.cleanup_pending` 与退款同事务写入，`discardItems` 返回删除结果、全部成功才清标记，启动恢复先按标记重试清理（按 `job_id` 反查），失败则保留标记等下次启动且不重复退款。变异验证可复现原缺陷（`refunded=true` 且 `files=1 pending=true`） |
| 外部复核第九轮 1 项 P2（后续追加） | 已修复：`jobArtifactItems` 与 `artifactsComplete` 改为返回错误，反查/校验失败时保持 `running`、不退款不清理，等下次启动重试；反查结果在退款前取好带进清理阶段。变异验证可复现两种后果（`refunded=true` 且 `files=1`、以及误删完整结果） |
| 外部复核第八轮 1 项 P2（后续追加） | 已修复：`user_files` 新增 `job_id`，与文件内容同事务写入，生成任务的两条保存路径都带上任务 ID；重启恢复在「产物键缺失但按 `job_id` 查得到产物」时退款并清理，且该档排在按上游任务续跑之前，避免重复下载；产物键存在但不完整时也按 `job_id` 兜底清理。`schema.sql` 与 `ensureUserFileJobID` 同步落地，线上库已补列与索引。变异验证可复现原缺陷（`refunded=true` 且 `files=2 resources=2`） |
| 外部复核第七轮 1 项 P1（后续追加） | 已修复：结算前先持久化产物键；重启按产物键校验完整性后优先补成功结算（不退款、结果照常交付），产物缺失才退款并清理残留，结算仍失败保持 `running` 等下次启动；已有产物的异步任务不再重新轮询下载。变异验证可复现原缺陷（`refunded=true` 且 `files=1 resources=1`）。遗留：产物保存完成到产物键落库之间的极短窗口尚未覆盖 |

**候选渠道重试的 Playwright 真实验收**（仓库外独立目录装 playwright，未污染项目依赖）：① 提交阶段失败场景（临时用户模型 2 候选，第 1 个指向 MOAI 没有的模型名）→ 提交被拒后仍换到候选 2 并出图，数据库只落 1 条任务，证明提交前的容错未被误伤；② 提交后失败场景（单用户并发 1 + 排队超时 1 秒，先用 API 占槽再让 UI 提交）→ 任务排队超时失败，只发出 1 次 POST、只落 1 条任务、未换候选。失败文案「队列等待超时」不含 `isNonRetryableGenerationError` 的任何关键词，因此该结果只能由新增的「已提交」守卫解释。

**验证**：`gofmt -l .` 干净；`go build`/`go vet`/`go test -count=1 ./internal/...` 全通过；`npx tsc --noEmit` 0 错误；前端 `bun test` **60 pass / 0 fail**（含新增的查询失败语义用例；原有的 4 个失败已全部修掉、2 个僵尸用例已删除，详见第七节末尾）；完整 `docker compose ... up -d --build` 成功、5 个页面全部 200、`/api/generation/settle` 返回 404；真实环境成功任务 `settled_success=t` 不退款、取消任务 `refunded=t` 全额退点；退款一致性审计 23 成功 / 9 取消 / 3 失败无泄露。

**第四、五轮修复后复验（当前状态）**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿，其中 service 65 个用例；
`npx tsc --noEmit` 0 错误；前端 `bun test` **65 pass / 0 fail**；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。第四、五轮的真实环境验收都在销毁型验证后复原：
临时测试账号及其 `user_files` / `user_resources` / `generation_jobs` / `credit_transactions` 全部删除，`runTimeoutSeconds` 复原为 10800，admin 数据未触碰。
**第六轮修复后复验（当前状态）**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 67 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。
**第七轮修复后复验（当前状态）**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 71 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。
**第八轮修复后复验（当前状态）**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 73 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
启动日志 `数据库结构就绪`，线上库已补 `user_files.job_id` 与索引 `idx_user_files_job_id`，
`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。
**第九轮修复后复验（当前状态）**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 75 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
启动日志 `数据库结构就绪`，`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。
**第十轮修复后复验（当前状态）**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 76 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
启动日志 `数据库结构就绪`，`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。
**第十一轮修复后复验（当前状态）**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 78 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
启动日志 `数据库结构就绪`，`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。
