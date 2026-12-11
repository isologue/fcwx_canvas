# 生成任务改造 · 复核记录（第二至十一轮）

> **状态：第二至十一轮已全部处理（本文件保留为审查记录）。** 每一条下方都标注了处理结果。第一轮外部复核（7 项 P1 / 2 项 P2）、第二轮（3 项 P1 / 1 项 P2）、第三轮（1 项 P1 / 1 项 P2）落在第六节；第四轮（1 项 P1，退款后产物残留）见第七节；第五轮（1 项 P1，文件任务重复转存）见第八节；第六轮（1 项 P1，成功结算事务失败时误删产物）见第九节；第七轮（1 项 P1，重启恢复退款却留下产物）见第十节；第八轮（1 项 P2，产物键未落库时的残留窗口）见第十一节；第九轮（1 项 P2，反查失败被当成无产物）见第十二节；第十轮（1 项 P2，退款后清理失败不会重试）见第十三节；第十一轮（1 项 P1，扣点与入队非原子）见第十四节。
> 复核方式：逐行读代码 + `go build ./...` / `go vet ./...` / `go test ./internal/...`（通过）+ `npx tsc --noEmit`（0 错误）。

---

## 一、必须先修（P0）

### 取消排队中的任务不再退点

**状态：已修复并实测通过。**

**修复**：`Cancel` 改回 `s.load(jobID)` 读取完整行（取消是低频操作，不影响轮询性能），`Get`/`List` 仍走 `jobViewColumns` 列裁剪。

**位置**

- [generation_job_service.go:288](server/internal/service/generation_job_service.go:288)：修复前 `Cancel` 用 `s.loadView(jobID)` 读任务（现已改回 `s.load`）。
- [generation_job_service.go:324-328](server/internal/service/generation_job_service.go:324)：`jobViewColumns` 只含视图列，**没有 `charge_request_id`、`charge_skipped`**。
- [generation_job_service.go:690/697](server/internal/service/generation_job_service.go:690)：`finish` 用 `job.ChargeRequestID` 去结算/退款。

**原因链**

排队任务取消时 `finish` 拿到的 `job.ChargeRequestID` 是空串；`refundByRequestIDInTx`（[credit_service.go:298](server/internal/service/credit_service.go:298)）遇到空 requestID 直接 `return (false, false, nil)`，不报错。结果：任务被标成 `cancelled`，点数一分没退。

这是上一轮"轮询不读整份 body"的列裁剪带出来的回归，不是原有问题。

**复现**

1. 管理后台把「单用户并发」设为 1。
2. 同一账号连续提交两个图片任务，第二个会停在 `queued`。
3. 在记录里取消第二个任务。
4. `SELECT refunded, settled_success FROM credit_transactions WHERE request_id = '<job 的 charge_request_id>';` → `refunded=false`，余额未回补。
5. 对照 `docs/content/docs/progress/pending-test.mdx` 第 16 行的验收点："手动取消 → 任务中断并退回点数"，现在不成立。

**修复建议（二选一，优先第一个）**

- 最简单：`Cancel` 改用 `load()`（完整行）。取消是低频操作，读一次整行可接受；`Get`/`List` 仍然走 `loadView`，不影响轮询性能。
- 或者给取消单独定义一个列表：`jobViewColumns` + `charge_request_id` + `charge_skipped` + `request_params_json`，用 `Select` 读取。

顺带说明：`jobViewColumns` 还缺 `request_params_json`，所以取消时写出的调用日志请求参数也是空的，一并补上。

**验收**

- 上述复现后 `refunded=t`，余额回补，调用日志里能看到原请求参数。
- 补一条单元测试覆盖"queued + cancel → 退款"（目前 `generation_job_service.go` 没有任何测试）。

**验收结果**：管理员提交任务后立即取消 → `cancelled`、`refunded=t`、余额 100 点全额回补；重复取消幂等（余额不变）。调用日志可见 `request_params`。单元测试未补（`NewGenerationJobService` 需 8 个服务依赖 + 真实 DB，项目无 sqlite 驱动，改用真实库集成验证）。

---

## 二、用户已拍板的边界值（不要再改回去）

1. **`ResponseHeaderTimeout: 120 秒`：已按用户要求移除**（`proxy_service.go` 的 Transport 里已删除该字段与注释）。上游挂住只靠任务自己的 ctx 中断；`/api/ai-proxy` 与任务共用这套 Transport，不要重新加回响应头超时。
2. **默认并发 1314 / 单用户 520：保持不动**。用户确认这是配置项，不作为问题处理；不要自行下调默认值或表单上限。

---

## 三、可以直接处理的小项（P2）

**状态：全部已处理。**

1. **`expireQueued` 仍是全列读取**：已改 `queuedExpireColumns`（`id, user_id, kind, model, charge_request_id, charge_skipped, request_params_json, created_at`）用 `Select` 读取。`recoverInterrupted` 仍在启动时全列读取一次，按建议未动。
2. **画布还留着已失效的结算调用**：`project.tsx` 的 `consumePendingGenerationCharges` 调用与 import 均已删除（现全仓 0 引用）。
3. **`.tmp-backup-deadcode/` 不要提交**：已删除，仓库根目录无此类临时目录。
4. **`jobViewColumns` 注释重复**：已删除重复的那一组。
5. **前端等待上限硬编码**：保留硬编码，已在注释中写明「对应「排队等待上限」与「单任务执行上限」两项，管理员调大后前端不自动跟随，改默认值时必须同步改这里」。
6. **新引擎仍无测试**：已补 `billing_params_test.go`（10 个用例，覆盖 missing/null/0/负数/字符串秒数、上限 3600、`parameters.durationSeconds`/`duration`、非法 JSON、图片质量不可伪造、非图片保留原值、Gemini imageSize 仅 gemini 生效、模型回退、multipart 模型+秒数、multipart 截断）。`finish` 的事务路径仍靠真实库集成验证。
7. **复核后补修的残留**：`editable-files.test.ts` 的模型 fixture 从 `capability: "file"` 改成 `capabilities: ["file"]`（测试文件不在 `tsc` 的 include 里，之前没被发现）；删除无调用方的 `CreditService.ChargeRequestExists`；移除 `proxy_handler.go` 中已无发送方的 `X-Canvas-Request-Id` 读取及 `requestID` 参数，代理链路的上游失败退款统一走 `Refund`。

---

## 四、已确认修复，不要重复改动

| 上一轮问题 | 现状 |
|---|---|
| P0 上游挂住永久占并发槽 | 已修：`ProxyRequest.Context` + `NewRequestWithContext` + `DialContext`（job 传入自己的 ctx）；`ResponseHeaderTimeout` 已按要求移除 |
| P0 下载回退用 `context.Background()` | 已修：`fetchViaProxy(ctx, ...)` 从 `collectResult` 一路传入 |
| P0 终态更新与退款不原子 | 已修：同一个 `db.Transaction` 内完成状态更新与结算，`refundByRequestIDInTx` 为事务内版本 |
| P1 轮询/列表读整份 `body_bytes` | 已修：`Get`/`List`/`dispatchOnce`/`expireQueued` 均列裁剪 |
| P1 文件类结果服务端不转存 | 已修：`collectResult` 统一转存，`ImportService` 支持 `kind=file`；前端优先用站内地址，拿不到才回退导入 |
| P1 排队超时误杀已被领走的任务 | 已修：`finish` 增加 `expectStatus`，`expireQueued` 传 `queued` 做条件更新 |
| P1 无每用户任务数上限 | 已修：`MaxPendingPerUser`（默认 100 可配），超限返回 429 |
| P1 前端 20 分钟超时短于服务端最坏情况 | 已改（但仍硬编码，见三-5 的注释说明） |
| P2 死代码有测试依赖 | 已处理：旧直连链与 `ai-request-guard.ts` 全部删除；相关测试改写到新入口（`image-protocol`、`editable-files`、`image-log-recovery` 重写，`merge-regression` 整体移除、唯一仍有效的分组上下文用例迁到 `canvas-group-context.test.ts`） |

---

## 五、撤回上一轮的一条结论

"用户自填 API Key 明文落库"**不成立**，请忽略。渠道密钥已全部服务端托管，`/api/shared-config` 下发给浏览器的永远是占位符 `__CANVAS_MANAGED_KEY__` 且 `managedKey: true`；用户侧也没有自填密钥入口。`headers_json` 里只会出现占位符。上一轮是照着旧文档写的，前提已经不成立，相关文档也已改成托管口径。

---

## 六、验证状态

- `gofmt -l .`：干净；`go build ./...`、`go vet ./...`、`go test -count=1 ./internal/...`：通过（auth / handler / service 三个包全 ok）。
- `npx tsc --noEmit`：0 错误。
- 前端 `bun test`：**57 pass / 0 fail**（11 个文件）。原先的 4 个失败已全部修掉，另清理了 2 个僵尸用例：
  - `canvas-media-roundtrip` × 2 与 `local-data-migration`：断言仍在用旧前缀 `/api/storage/files`、`/api/user/logs`，实际已统一走 `/go-api`（Next rewrite 转发 Go）。
  - `model-selection`：测试夹具还在用单数 `capability`，而 `ChannelModel` 早已是数组 `capabilities`，导致能力判定读到空值；改夹具后按原断言通过，说明是被测代码正确、夹具过期。
  - 僵尸用例 `file-generation-call-log`、`file-generation-storage`：引用的 4 个 `src/lib/server/*` 模块已随功能迁到 Go 而删除，`test.skipIf` 挂着的用例配上环境变量也必然在 import 阶段崩溃，已删除（对应能力由 Go `file_generation_log_service` / `file_resource_service` 覆盖）。
  - 根因：`web/tests` 不在 `tsconfig.json` 的 include 内，`tsc --noEmit` 覆盖不到测试，前缀与字段改动长期无人提示；该教训已写入 `AGENTS.md`。
- `docker compose -f .\docker-compose.local.yml up -d --build`：成功；`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/ai-logs`、`/admin/users` 全部 200；已删除的 `/api/generation/settle` 返回 404。
- 端到端实测：成功任务 `settled_success=t` 不退款；取消任务 `refunded=t` 全额退点且重复取消幂等。
- 退款一致性审计：23 成功（`refunded=f` / `settled_success=t`）、9 取消 + 3 失败（全部 `refunded=t`），无泄露。
- `generation_job_service.go` 的 `finish` 事务路径仍无单元测试（依赖真实 DB 集成验证）；`mediapayload.go` 随旧 `task_verify.go` 删除后不再有重复实现。
- 第三轮复核确认 1 项 P1 / 1 项 P2，已修复：
  - P1 执行超时落在保存阶段遗留 `running`：`runJob` 发现 ctx 已结束就直接 `return`。用户取消由取消接口先落终态退点，但自动超时不经任何接口，`storage.Save` 又不接收 ctx，超时恰好落在此处时任务永久 `running` 且不退点。已按超时类型分流：`DeadlineExceeded` 走带 `expectStatus=running` 的失败结算（条件更新天然幂等，取消先落库时 `RowsAffected==0` 不会重复退点），`Canceled` 保持直接返回。
  - P2 前端等待上限固定且超时判失败：原为固定 3h15m，而服务端可配排队 24h + 执行 12h。已按服务端上限取值（86400 + 43200 + 300），并新增 `GENERATION_WAIT_EXPIRED` 标识：到期不再抛普通错误，调用方（快速创作页 2 处、画布 2 处）改用 `isGenerationUnfinishedError`，保留 jobId 标可恢复状态而不是持久化 `failed`。
  - 真实验收：把 `runTimeoutSeconds` 调到最小 30 秒，先 `LOCK TABLE user_files` 再提交任务使保存阶段被阻塞越过超时。结果任务 `failed`（「生成超时，点数已退回」）、`refunded=t`、`result_storage_keys` 为空、调用日志 recorded；随后设置已复原为默认值。
  - 新增测试：`TestTimeoutSettlementOnlyForDeadline`（超时必须结算 / 取消不重复结算 / 包装错误可识别）、前端「等待到期保留可恢复状态」用例。
- 第二轮复核（同一审查方）确认 3 项 P1 / 1 项 P2，已全部修复：
  - P1 multipart 重复 `model` 绕过候选校验：原始表单原样转发，上游按首值解析时 `model=expensive` 后接 `model=cheap` 会让计费按 cheap、执行按 expensive。已改为见到第二个不同取值直接拒绝（同值重复允许），错误可被 `errors.Is(err, ErrBillingModelConflict)` 识别。实测该请求返回 400。
  - P1 产物保存期间取消仍扣费：执行中取消原先只调 `cancel()`，数据库仍是 `running`，结算前的状态复核识别不到。已改为执行中取消也写 `cancelled` 终态（条件更新 `expectStatus=running`，与成功结算互斥），并在结算前检查 `ctx.Err()`。实测取消后任务 `cancelled`、`refunded=t`、`result_storage_keys` 为空、未按成功结算。
  - P1 ZIP 被当主文件：`FindResultURLs` 把 `primary_url`/`zip_url` 扁平化后丢失角色，只回 `zip_url` 时 ZIP 成为 index 0 被标 primary。新增 `mediapayload.FindResultURLsWithRole` + `collectFileArtifacts`，主文件缺失时整单失败退点，ZIP 转存失败不影响主文件交付；同时删除了失效的 `requiredArtifactFailed`（下标判定）。
  - P2 刷新恢复首次查询失败：恢复入口原先先直接 `readGenerationJob`，一次抖动就持久化 `failed` 且 `canPollImageItem` 拒绝恢复。已改为直接复用 `waitGenerationJob`，catch 中查询异常保留 jobId 标 waiting。
  - 新增测试：`TestParseBillingParamsMultipartDuplicateModelRejected`（冲突拒绝 + 同值允许）、`TestFileArtifactRolesPreserved`（角色保留 + 只回 ZIP 的识别）。
- 外部复核确认的 7 项 P1 / 2 项 P2 已全部修复，并逐项在真实环境中验证：
  - P1-1 Gemini 模型以 URL 路径为权威：请求体声明不同模型时返回 400；实测「URL=expensive-model + body=cheap-model」被拒，一致时正常通过。
  - P1-2 Gemini `imageConfig.imageSize` 同步标记图片计价上下文：临时用户模型基础价 1 点、`4K|high` 16 点，实测 4K 请求扣 1600 内部单位、普通请求扣 100，确认按档位计价而非基础价。
  - P1-3 时长校验：`seconds=1` + `duration=30`、`duration=3601` 均返回 400，合法 `seconds=6` 正常受理；multipart 表单同样拒绝非法与冲突时长。
  - P1-4 排队取消竞态：排队取消改为条件更新 + `cancelRunning` 回落；实测取消后任务 `cancelled`、`result_storage_keys` 为空、无产物文件。
  - P1-5 下载 context 贯穿：`Import`/`Download`/`NewRequestWithContext` 全链路传 ctx，并在成功结算前复核任务仍为 running。
  - P1-6 前端查询失败语义：`waitGenerationJob` 只以终态结束，查询异常继续重试并带 `GENERATION_QUERY_UNAVAILABLE` 标识；快速创作页保留 jobId 标 waiting，画布保留任务继续轮询。
  - P1-7 文件主产物：`requiredArtifactFailed` 让主文件（index 0）转存失败直接整单失败退点。
  - P2-8 超限截断：`LimitReader(上限+1)` 多读 1 字节并明确报错，不再静默截断。
  - P2-9 调度窗口：SQL 里先排除已达单用户并发上限的用户（`saturatedUsers`）。
  - 新增测试：`billing_params_test.go` 覆盖模型冲突/非法时长/4K 计价上下文，`generation_job_guard_test.go` 覆盖主产物与调度排除，前端 `generation-job-poll-retry.test.ts` 覆盖查询异常识别。前端 60 pass / 0 fail，Go 三包全绿。
- 候选渠道重试已用 Playwright + 真实浏览器验收（两种场景）：提交阶段失败（用户模型无对应 MOAI 分组）仍会换下一个候选并只落 1 条任务；提交后失败（排队超时 1 秒）只发出 1 次 POST、只落 1 条任务，未换候选。7 条候选循环（画布图片/视频、快速创作图片/蒙版/记录重试/视频/音频/文件）语义已统一。
- 第四轮、第五轮复核各确认 1 项 P1，详见第七、八节；第六轮、第七轮各 1 项 P1，详见第九、十节。
- 第六轮复核确认 1 项 P1（成功结算事务失败时误删产物），详见第九节。

---

## 七、第四轮复核：取消/超时退款后仍保留已保存的产物（P1）

**状态：已修复，真实端到端验证通过。**

**判定**：`Import` / `saveBytes` / `storeRemote` 内部只在保存前后检查 ctx。产物一旦通过检查写入 `user_files` / `user_resources`，
随后 `runJob` 发现取消或超时就按失败结算并退点，`return` 之前没人删这批产物。结果：任务 `cancelled`/`failed` 且 `refunded=t`，
用户仍能从素材库取到内容。

**位置**

- [generation_job_service.go:702-720](server/internal/service/generation_job_service.go:702)：`runJob` 的三条退出分支（超时结算、取消、状态已被其它路径裁决）直接 `return`，没有清理 `result.Items`。
- [generation_job_service.go:1181](server/internal/service/generation_job_service.go:1181)：`collectResult` 的提前返回丢弃已存下的条目。
- `finish` 的所有失败/取消调用点都传 `result=nil`，因此无法在 `finish` 内部清理。

**修复**

1. 新增 `discardItems(job, items)`：按结果条目删除 `user_files` 与 `user_resources`，单条失败只记日志、不中断。
2. 在 `runJob` 的超时、取消、状态已被裁决三条分支调用；并在成功结算后复核最终状态——条件更新落败时 `RowsAffected==0` 且不报错，
   不查状态就无法发现「取消抢先、产物已留下」。
3. `collectResult` 转存循环里，单次转存失败后补一次 ctx 判断：命中取消/超时即清理已保存条目并返回，不再只是 `continue`（否则第一个产物已保存、第二个下载期间取消时会被留下）。

**真实验收**（专用账号 `FCWXRACE`，验证后连同其记录一并删除；admin 数据未触碰）

- 取消：上游返回一快一慢两个结果地址，第一个产物落库后取消。修复前 `files=2 res=2`（退款后仍余 2 条产物）；修复后 `files=0 res=0 refunds=1 balance=500`。
- 超时：临时把 `runTimeoutSeconds` 调到 30（已批准），命中同一窗口 → `status=failed`、`files=0 res=0 refunds=1`；随后设置复原为 10800。
- 服务端日志确认清理分支真的执行（`任务取消胜出，已清理已保存产物`），不是「恰好没走到那条路径」。

**新增测试** `generation_job_discard_test.go`（6 个用例，内存 SQLite 跑真实 SQL）：产物清理、多产物全清、空 key 不误删、取消后清理且退款恰一次、超时后清理且退款恰一次、取消抢先于成功结算。
变异验证：把 `discardItems` 改成空操作 → 5 个用例立刻失败。

**当时遗留**：取消清理的用例只手工插入记录再调用删除函数，没有复现真实时序；第五轮补充了完整链路用例（见第八节）。

---

## 八、第五轮复核：文件任务重复转存，退款后仍留下文件和素材（P1）

**状态：已修复，完整执行链验证通过。**

**判定**：`collectResult` 先跑「按下标取地址」的通用循环，文件任务随后再跑按角色转存（`primary_url` / `zip_url`），
同一份主文件和 ZIP 被下载保存两遍。第二批覆盖 `items` 后第一批存储键丢失；而 `Import` 每次用 `kind:新ID` 生成新键，
两批是真的两条记录。后果：成功时留下 4 条文件记录而任务只登记 2 份；取消/超时只能清第二批，第一批仍留在素材库；
上游地址只能用一次时，第二次转存还会把已成功取得的主文件判为失败。

**位置**

- 修复前：[generation_job_service.go:1225](server/internal/service/generation_job_service.go:1225) 通用循环先存一批，[generation_job_service.go:1250](server/internal/service/generation_job_service.go:1250) 再按角色存一批并覆盖 `items`。
- 修复后：[generation_job_service.go:1212](server/internal/service/generation_job_service.go:1212) 文件任务在通用循环之前分流。

**修复**：文件任务在通用循环之前直接分流到 `collectFileArtifacts`，每个产物只下载、保存一次；删除循环之后那段重复处理。统一的取消/超时清理逻辑保持不变。

**真实验收**（复用复核方保留的隔离脚本，仓库外 overlay，不改产品代码）：

| 场景 | 修复前（复核实测） | 修复后 |
|---|---|---|
| success | `primary=2 zip=2 files=4 resources=2 items=2` | `primary=1 zip=1 files=2 resources=1 items=2` |
| cancel | `files=2 resources=1` | `did not reach second ZIP download` |
| timeout | `files=2 resources=1` | `did not reach second ZIP download` |

取消/超时场景报「等不到第二次 ZIP 下载」，正是第二次下载不存在了。

**新增测试** `generation_job_file_discard_test.go`（3 个用例，真实 `runJob → execute → collectResult`，本地 `httptest` 上游 + 内存 SQLite）：

- 正常完成：每个地址只请求一次、`files=2`、`resources=1`、`items=2`、`refunds=0`、`balance=800`、`settled=true`。
- ZIP 下载期间取消：`cancelled`、退款恰 1 条、`balance=900`、`files=0`、`resources=0`。
- ZIP 下载期间超时：`failed`、退款恰 1 条、`balance=900`、`files=0`、`resources=0`。
- 存储层是 PG 专有 SQL，测试内用 GORM Raw 回调把 `NOW()` 换成 `CURRENT_TIMESTAMP`、去掉 `?::jsonb`；产品 SQL 未改。
- 变异验证：还原成「先通用循环、后角色转存」的旧结构，成功用例打印 `primary=2 zip=2 files=4 resources=2`（与复核表格完全一致）并失败。
- 同时删除复核指出的假时序用例（原 `generation_job_discard_test.go:213`，只插记录再调清理函数）。
- 说明：取消/超时用例单独不区分新旧实现（旧结构下取消命中的是通用循环里第一次 ZIP 下载），真正作为重复转存护栏的是成功用例；这一点已写进用例注释。

**本轮验证**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 65 个用例）；`npx tsc --noEmit` 0 错误；
前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。

---

## 九、第六轮复核：成功结算事务失败时误删产物，用户两头落空（P1）

**状态：已修复，注入数据库错误的端到端用例验证通过。**

**判定**：这是第四轮「成功结算后复核最终状态」那道守卫引入的回归。成功结算用条件更新，事务若因数据库错误回滚，
任务仍停在 `running`——既没结算成功，也没退点。守卫把「不是 succeeded」一律当成「结算未生效」并删除已保存产物，
于是用户既拿不到结果又损失点数，而且任务不会在当前执行器里自动重试结算。

**位置**

- 修复前：[generation_job_service.go:753](server/internal/service/generation_job_service.go:753) `finish` 事务失败只记日志；
  [generation_job_service.go:760](server/internal/service/generation_job_service.go:760) 复核状态时 `final.Status != succeeded` 就 `discardItems`，把 `running` 一并删掉。
- 修复后：[generation_job_service.go:753](server/internal/service/generation_job_service.go:753) 起按终态分流，`running` 走 `settleFailedAfterSettlementError`。

**修复**：结算后复核状态分三种情况处理，不再笼统删除：

1. `succeeded`：成功已提交，保留产物。
2. `failed` / `cancelled`：已被取消、超时或恢复路径落成终态并退点，清理产物。
3. `running`：说明成功结算没生效，**先补失败结算把点数退回**，确认真的落到终态后才清理产物。

补结算最多尝试 3 次、间隔 200ms 递增（用户已确认该取值），用于吸收瞬时错误。多次仍失败时保留产物并记录错误，
不再用「删产物」当收尾——数据库持续不可用至少让用户还拿得到结果。若补结算时发现任务已被其它路径结算，
则按实际终态处理，不重复退款。

**新增测试** `generation_job_settlement_error_test.go`（2 个用例，真实 `runJob → execute → collectResult`，
通过 GORM Update 回调注入 `credit_transactions` 写入错误；产品代码未改）：

- 一次性错误：补失败结算重试成功 → `status=failed`、`refunded=true`、退款流水恰 1 条、`balance=900`、`files=0 resources=0`。
- 持续错误：补结算也失败 → `status=running`（不伪造终态）、无退款流水、`balance=800`、**产物保留**（`files=2 resources=1`）。
- 变异验证：还原成「非 succeeded 就删产物」的旧守卫，两个用例都失败，且打印出现象与复核描述完全一致：
  `status=running refunded=false refunds=0 balance=800 files=0 resources=0`（任务卡 running、没退款、产物被删）。

**遗留（已由第七轮处理）**：若数据库持续不可用导致任务停在 `running`，重启恢复（`recoverInterrupted`）会把它标记失败并退点，
但该路径拿不到 `result_storage_keys`（结算已回滚），产物不会被清理。第七轮改为结算前先持久化产物键、恢复时优先补成功结算，详见第十节。

**本轮验证**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 67 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。

---

## 十、第七轮复核：服务重启恢复可能退款却留下已保存的产物（P1）

**状态：已修复，内存库跑真实 `recoverInterrupted` 验证通过。**

**判定**：产物键只写在成功结算的同一个事务里。事务因数据库持续不可用回滚时，「产物已保存」没有任何持久记录。
此时进程重启，`recoverInterrupted` 对既没有上游任务 ID、也没有轮询地址的任务一律当作中断任务，
调用 `finish` 标失败并退款；但它拿不到产物键，也不执行清理——结果就是「点数退了，用户仍能从素材库拿到生成结果」。

**位置**

- [generation_job_service.go:465](server/internal/service/generation_job_service.go:465) `recoverInterrupted`：只按「有没有上游任务地址」分流。
- [generation_job_service.go:489](server/internal/service/generation_job_service.go:489)：中断任务直接 `finish` 失败退款，无产物清理。

**预期语义（用户已明确）**：该场景应优先恢复成功结算——上游已生成成功、文件也已保存，失败的只是服务端写入结算状态。
重启后按持久化的产物信息重新尝试结算为成功，用户正常拿到结果、已扣点数不变；只有产物无法恢复或验证不完整时才判失败（退款并删除产物）。
核心规则：结果与扣费必须一致，不能退款后仍留着结果，也不能扣了点却把结果删掉。

**修复**

1. 结算前先持久化产物键：新增 `persistResult`，`runJob` 拿到结果后、走任何结算分支之前把 `result_storage_keys` / `result_json` / `result_kind` 落库（条件更新，只写仍是 queued/running 的任务，不动 status 与计费）。
2. 恢复时按产物键分流：`restoreResult` 重建结果、`artifactsComplete` 逐个校验存储里的键是否存在。
   - 齐全 → 补成功结算（不退款，结果照常交付）；
   - 缺失 → 按失败退款并清理残留（**先退款落终态，再删产物**，反过来一旦结算失败就变成资损）；
   - 结算写入仍失败 → 保持 `running` 等下次启动重试（此时已扣点且产物可访问，不是资损）。
3. 已有持久化产物的异步任务不再回到轮询队列，避免同一结果被重新下载、重复保存。
4. `finish` 在失败/取消时清空结果字段，否则重启会读到「已退款但仍有产物键」的过期记录并据此补成功结算。

**隔离验证**（内存 SQLite，跑真实 `recoverInterrupted`）

| 场景 | 结果 |
|---|---|
| 产物齐全 | `succeeded`、`refunded=false`、退款流水 0、`balance=800`、产物保留 |
| 产物缺失 | `failed`、`refunded=true`、退款流水 1、`balance=900`、产物清零 |
| 结算仍失败 | 保持 `running`、无结算标记、产物保留 |
| 无产物也无上游任务 | `failed` + 退款 1 条（维持原语义） |

变异验证：去掉产物键分流（还原旧逻辑），前两个用例立即失败，并复现复核描述的现象：
`status=failed refunded=true refunds=1 balance=900 files=1 resources=1` —— 退款了却留下 1 条文件与 1 条素材记录。

**本轮的已知遗留（已由第八轮处理）**：产物保存完成到 `persistResult` 落库之间若恰好崩溃，或 `persistResult` 自身失败（数据库不可用），
重启仍拿不到产物键，只能按失败退款，那批产物可能残留。第八轮改为在产物落库时同事务写入 `user_files.job_id`，按任务反查兜底，详见第十一节。

**本轮验证**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 71 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。

---

## 十一、第八轮复核：产物键未落库时，重启退款仍可能留下产物（P2）

**状态：已修复，内存库按真实恢复逻辑验证通过。**

**判定**：第七轮的兜底依赖 `result_storage_keys`，但这一列是结算前才写的。若进程恰好在「产物已保存、产物键未落库」之间崩溃，
或该次写库因数据库错误失败，任务记录上就没有任何产物凭据，`recoverInterrupted` 只能把它归入 `broken` 退款，
而退款后的文件仍留在 `user_files` —— 复核复现为 `status=failed refunded=true balance=900 refunds=1 files=1 resources=1`。

**位置**

- `runJob` 的 `persistResult` 调用点（产物键落库）与 `storage.Save`（产物落库）之间存在的窗口。
- 修复后：`storage_service.go` 的 `upsertFile` 写入 `job_id`；恢复逻辑见 `settleOrphanedArtifacts` / `jobArtifactItems`。

**修复**

1. `user_files` 新增 `job_id`：与文件内容在 `StorageService.Save` 的同一个事务里写入（`SaveInput.JobID`），
   生成任务的两条保存路径（`saveBytes`、`storeRemote` → `Import`）都带上 `job.ID`。
2. 建表与增量迁移同时落地：`schema.sql` 的新库建表带该列，`ensureUserFileJobID` 为已存在的库补列并建 `(user_id, job_id)` 索引。
3. 恢复分流新增一档：任务没有产物键、但按 `job_id` 查得到产物 → 退款并把该任务写过的文件、素材一并删除。
   这种情况无法确认产物是否完整（没有上游结果可对照），按成功结算会变成「扣了点只交付一部分」，退款则必须不留结果。
4. 该档排在「按上游任务续跑」之前：否则续跑会把同一结果再下载保存一遍。
5. 产物键存在但不完整的分支，额外按 `job_id` 兜底清理，覆盖「键丢失、只留下文件」的情形。

**隔离验证**（内存 SQLite）

| 场景 | 结果 |
|---|---|
| 产物键缺失、按 `job_id` 查得到产物 | `failed`、退款 1 条、`balance=900`、`files=0 resources=0` |
| 真实文件任务成功跑完 | 两条产物的 `job_id` 都等于任务 ID |

变异验证：去掉 `job_id` 反查分支，用例立即失败并复现复核现象：
`status=failed refunded=true refunds=1 balance=900 files=2 resources=2`（退款了，产物还在）。

**遗留**：本轮之后，「产物存在」与「可反查」已经是同一次写库，原窗口关闭。理论上仍要求任何新增的产物保存路径都传 `JobID`，
否则该路径不受兜底保护（已写入 AGENTS.md 规则）。

**本轮验证**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 73 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
启动日志 `数据库结构就绪`，线上库已补 `user_files.job_id`（`text not null default ''`）与索引 `idx_user_files_job_id`，
`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。

---

## 十二、第九轮复核：反查产物失败被当成「没有产物」继续退款（P2）

**状态：已修复，注入查询错误的恢复用例验证通过。**

**判定**：`jobArtifactItems` 在数据库查询失败时只记日志并返回 `nil`，调用方无法区分「确实没有产物」和「查询失败」。
于是恢复流程可能把有产物的任务归入无产物任务并退款（退款后仍能取到结果）；也可能在退款后再查一次，查询失败就拿不到产物键，留下「已退款仍有产物」。
同一类问题还有一处：`artifactsComplete` 校验查询失败时返回 `false`，会被当成「产物不完整」，把可能是完整的结果判失败并删除。

**位置**

- `jobArtifactItems`（按 `job_id` 反查产物）与 `artifactsComplete`（校验产物是否齐全）：错误被退化成空结果/未完成。
- 恢复分流与 `settleOrphanedArtifacts`：前者据此判「无产物」，后者在退款之后才去查产物键。

**修复**

1. 两个函数都改为返回错误：`jobArtifactItems` → `([]GenerationJobItem, error)`，`artifactsComplete` → `(bool, error)`。
2. 恢复分流新增 `deferred` 分支：反查失败的任务保持 `running`，不退款也不清理，等下次启动恢复重试。
3. 完整性校验失败同样保持 `running`，不再当成「产物不完整」去退款。
4. 反查结果在分类阶段就查好并随任务带到清理阶段（`orphanedArtifacts`），退款后不再查库；退款后的兜底反查失败只记录，不影响已按已知键完成的主清理。

**隔离验证**（内存 SQLite，注入 `user_files` 查询错误）

| 场景 | 结果 |
|---|---|
| 反查产物时查询失败 | `running`、无退款流水、`files=1 resources=1` 保留 |
| 完整性校验时查询失败 | `running`、无退款流水、`files=1 resources=1` 保留 |
| 其余恢复用例（齐全/缺失/结算仍失败/无产物无任务） | 结果不变，全部通过 |

变异验证（把错误吞掉还原成旧行为）：两条用例立即失败，并复现两种后果——
反查失败时 `status=failed refunded=true refunds=1 files=1 resources=1`（退款了产物还在）；
校验失败时 `status=failed refunded=true files=0 resources=0`（把可能完整的结果判失败并删除）。

**本轮验证**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 75 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
启动日志 `数据库结构就绪`，`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。

---

## 十三、第十轮复核：退款成功但产物删除失败后不会自动重试（P2）

**状态：已修复，SQLite 触发器挡住删除的恢复用例验证通过。**

**判定**：退款在事务里提交，产物删除在事务之外。删除遇到数据库错误时只记日志，而任务已经落 `failed`/`cancelled`；
`recoverInterrupted` 只扫 `queued`/`running`，因此这个任务永远不会再被处理，残留产物长期留在素材库里——
正是「退款了却还能拿到结果」。复核复现为 `status=failed refunded=true refunds=1 balance=900 files=1 resources=1`。

**位置**

- `discardItems`：删除失败只 `log.Printf` 后 `continue`，没有留下任何可重试状态。
- `settleOrphanedArtifacts` / 取消、超时、补退款等所有「先退款再删产物」的路径，都有同样的窗口。

**修复**

1. `generation_jobs` 新增 `cleanup_pending`：失败/取消落终态时在**同一个事务**里置真，成功结算置假。
2. `discardItems` 改为返回是否全部删除成功；全部成功才清标记，任何一条失败都保留标记。
3. 启动恢复新增 `retryPendingCleanup`：先扫 `cleanup_pending = true` 的任务，按 `job_id` 反查产物并重试删除。
   反查失败同样保留标记（不把「查不到」当成「已清空」）。重试只删产物，不碰点数，天然不会重复退款。

**隔离验证**（内存 SQLite，用 `BEFORE DELETE` 触发器挡住 `user_files` 删除）

| 阶段 | 结果 |
|---|---|
| 第一次恢复（删除被挡） | `failed`、退款 1 条、`balance=900`、`files=1`、`cleanup_pending=true` |
| 第二次恢复（故障解除） | `files=0 resources=0`、退款流水仍为 1 条、`balance=900`、`cleanup_pending=false` |

变异验证：去掉启动时的重试调用，第二次恢复后仍为 `files=1 resources=1 pending=true`，用例失败——
即复核描述的「退款成功但产物留在库里」。

**本轮验证**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 76 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
启动日志 `数据库结构就绪`（`cleanup_pending` 由 AutoMigrate 补列），`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。

---

## 十四、第十一轮复核：扣点与任务创建不是原子操作（P1）

**状态：已修复，注入 `generation_jobs` 插入失败的用例验证通过。**

**判定**：`Create` 先在独立事务里扣点，再单独插入 `generation_jobs`。进程若在两步之间退出，重启后没有任务可恢复，
点数流水却已经扣款，这笔消费也没有关联任务供现有恢复流程处理；入队失败时的补退点是另一次独立写，
退款本身因数据库故障失败时只记日志，没有后续补偿。

**位置**

- `Create` 中 `s.credits.ChargeForGeneration(...)` 与 `s.db.Create(&job)` 是两次独立提交。
- `CreditService.Charge` 自己开事务，无法并入调用方事务。

**修复**

1. `CreditService` 拆出事务内实现：`chargeInTx(tx, ...)`、`chargeForGenerationInTx(tx, ...)`、
   `userModelCostInTx(tx, ...)`、`userModelAllowsCandidateInTx(tx, ...)`；原有 `Charge` / `ChargeForGeneration` /
   `UserModelCost` / `UserModelAllowsCandidate` 保留为「自己开事务」或只读的包装，其它调用方行为不变。
2. 新增 `ChargeForGenerationInTx(tx, input)` 供创建任务使用：价格查询、候选校验、扣款全部走同一个 `tx`，
   避免在外层事务里再调用会自己开事务的方法（那等于没有合并）。
3. `Create` 把「扣点 + 任务插入」放进 `s.db.Transaction`，先扣点再插入，任一步失败整体回滚；
   删掉原来的补退款分支——事务回滚就是补偿，也不需要担心补退款失败。

**隔离验证**（内存 SQLite，真实计费链路：渠道 → 密钥 → 渠道模型 → 用户模型 → 候选；按次价格 100 点）

| 场景 | 结果 |
|---|---|
| 注入 `generation_jobs` 插入失败 | 返回错误、`jobs=0`、消费流水 0 条、余额仍 500 |
| 正常创建 | `jobs=1`、消费流水 1 条、余额 400 |

变异验证（还原成两次独立提交）：插入失败后 `jobs=0 consume_rows=1 balance=400`，用例失败——
即复核描述的「扣了点却没有任务」。

**本轮验证**：`gofmt -l .` 干净；`go build` / `go vet` 通过；`go test -count=1 ./...` 三包全绿（service 78 个用例）；
`npx tsc --noEmit` 0 错误；前端 `bun test` 65 pass / 0 fail；完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，
启动日志 `数据库结构就绪`，`/`、`/create`、`/canvas`、`/admin/generation-jobs`、`/admin/channels` 全部 200。
