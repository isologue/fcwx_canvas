# 项目审查清单与变更汇总

本文件维护审查范围、变更、修复进度和验收清单。逐项复现、修复方案及验证证据见 [review-bug.md](review-bug.md)。

## 当前交接

**结论：第 110 轮独立复核通过，关闭第 109 轮两项 P2。** 新账号四种模式无需手选模型即可生成，顶栏余额在生成、退款、确认取消和恢复焦点或联网后与服务端一致。本轮未发现新的主流程阻塞，建议本轮收尾。不含插件和 Agent。

本轮用与 3380/8380 同镜像的隔离副本、Chrome、Postgres 16 和模拟上游复测。15 个任务，12 成功、2 失败全退、1 主动取消不退；实扣净额 15.27 点，两账号逐笔对账一致。前端专项 381 条通过，Go 全量、vet、TypeScript 和两份 Compose 配置通过。未调用付费上游。详见 [第 110 轮](review-bug.md#round-110)。以下为历次修复方记录，环境状态以本轮为准。

本次修复新增 **85 条专项通过**，完整前端回归覆盖 **3211 条**；24 条旧 VM 夹具补齐新增依赖后，所在文件 25 条重跑全过。Go 全量/vet、TypeScript、Next build、Compose 配置通过。已备份本地数据库并完整 `up -d --build` 替换 3380/8380 的旧镜像，三容器正常、页面及 health 均 200。专用新账号浏览器实测默认模型与余额拒绝回执同步通过，零任务/消费，测试数据已按本次 ID 清理，未提交 Git。先前 21 个任务对账为独立审查证据，本次没有重复调用付费上游。

本次优化方相关专项 **358 通过、0 失败**（含新增 10 条）；修改前只读对照复现 10/20 次重复 PATCH，优化后各一次。TypeScript、Next build、Go 全量/vet、两份 Compose 配置通过，tsconfig 未变。完整 Docker 构建启动仍被引擎管道缺失阻塞；审查及待测试文档已更新，未提交 Git。

第 106 轮修复方完整前端回归五片 **3108 通过、0 失败**，收尾新增竞态专项 **8 通过、0 失败**，合计 **3116 通过**，本轮新增 190 条；25 组真实页面 PATCH 重放 Go 合并通过。Go 全量/vet、TypeScript、Next build、两份 Compose 配置和 diff-check 通过，tsconfig 未变。保留上方独立复现证据，不把自测标成独立通过。Docker Linux 引擎管道不存在，完整构建启动受阻，页面/health 连接被拒绝，容器与真实 Postgres/账单未验收。文档已同步，未提交 Git。

| 范围 | 当前结果 | 复核入口 |
| --- | --- | --- |
| 新账号首次生成 | 复核通过：图片、视频、文件（SVG）、音频首次生成的模型、预估与实扣一致 | [109-P2-1](review-bug.md#bug-109-p2-1) |
| 顶栏剩余点数 | 复核通过：单次与批量、失败退款、主动取消、重新聚焦和恢复联网 | [109-P2-2](review-bug.md#bug-109-p2-2) |
| 批量中断后恢复 | 复核通过：单次应用每会话写一次，逐条结案；刷新双入口见第 108 轮 | [107-P3-1](review-bug.md#bug-107-p3-1) |
| 持续断网后直接刷新 | 复核通过：先落本机中断证据，回页仅补保存原操作，成功后清回执；其它未裁决号仍拦截 | [106-P1-1](review-bug.md#bug-106-p1-1) |
| 有图会话刷新后继续生成 | 复核通过：三方排除稳定图片预览差异，保留真实身份冲突 | [105-P1-1](review-bug.md#bug-105-p1-1) |
| submitting 日志已写入但响应丢失 | 原场景通过；持续断网扩展复核通过，见 106-P1-1；零创建、不自动重发 | [105-P1-2](review-bug.md#bug-105-p1-2) |
| 换模式后刷新 | 复核通过：各模式稳定参考及文件类型一起保存，显式清空有效 | [105-P2-1](review-bug.md#bug-105-p2-1) |
| 上传时切模式 | 复核通过：准备和回执绑定原模式，不因同会话切模式失效 | [105-P2-2](review-bug.md#bug-105-p2-2) |
| 删除后迟到的图片重试、蒙版和 MJ 动作 | 原场景通过：同步准备登记，候选及 POST 边界核对归属，缺目标零提交 | [104-P1-1](review-bug.md#bug-104-p1-1) |
| 多标签页追加同一会话 | 原专项通过；第 105 轮扩展已修待复核，保留基线差异与行锁合并及旧操作保护 | [104-P1-2](review-bug.md#bug-104-p1-2) |
| 创建拒绝后保存失败 | 原场景通过：本地保留明确拒绝，恢复只修原操作，失败可重试保存 | [104-P2-1](review-bug.md#bug-104-p2-1) |
| 删除记录异常 | 原场景通过：等待异步成功、失败保留选择，丢回执只读核对且防重 | [104-P2-2](review-bug.md#bug-104-p2-2) |
| 选中会话删除时上传未结束 | 原场景通过：确认成功且仍选中原目标才失效参考准备与草稿 | [104-P2-3](review-bug.md#bug-104-p2-3) |
| 跨模式切会话及文件参考图 | 原专项通过；第 105 轮扩展已修待复核，恢复本模式草稿与文件类型 | [104-P2-4](review-bug.md#bug-104-p2-4) |
| 快速创作恢复后的再次生成 | 原场景通过：统一按账号/提交号结案，保留其它未裁决号 | [103-P2-1](review-bug.md#bug-103-p2-1) |
| 快速创作历史恢复 | 原场景通过：历史和快照未就绪零新号，失败可重读，旧提交只读恢复，新草稿正常保存 | [102-P1-1](review-bug.md#bug-102-p1-1) |
| 图片准备中切换、新建或删除会话 | 原场景通过：只更新原会话、不抢选中，准备中单删和批删暂缓，原 ID 消失零提交 | [102-P1-2](review-bug.md#bug-102-p1-2) |
| 切会话后立即离页 | 原场景通过：草稿按账号/会话匹配，选择同步写入，0/100/420ms 返回只含 B 输入 | [102-P2-1](review-bug.md#bug-102-p2-1) |
| 读取旧图大小期间移除旧图 | 原场景通过：成功或异常均先核对最新集合，保留坏图仍拒绝，移除后有效追加可继续 | [102-P2-2](review-bug.md#bug-102-p2-2) |
| 分两次添加音视频 | 通过：分类队列按选择顺序追加，逆序返回的请求和快照都是 A、B | [101-P2-1](review-bug.md#bug-101-p2-1) |
| 追加时已有图缺少 bytes | 原场景通过：共享读取、失败可重试；读取中移除另见 102-P2-2 | [101-P2-2](review-bug.md#bug-101-p2-2) |
| 追加时已知总量超过 50 MiB | 通过：39+12 MiB 零上传，39+11 MiB 正常加入 | [101-P2-3](review-bug.md#bug-101-p2-3) |
| 跨会话上传占位 | 通过：切会话即清空，旧进度和收尾不改新会话同名上传 | [101-P3-1](review-bug.md#bug-101-p3-1) |
| 快速创作准备中提交 | 通过：相关准备未完成不签发提交号，完成或失败均不自动生成 | [100-P1-1](review-bug.md#bug-100-p1-1) |
| 同会话并行追加参考图 | 图片原场景通过：按选择顺序追加且最终集合不超限；音视频分次添加见 101-P2-1 | [100-P2-1](review-bug.md#bug-100-p2-1) |
| 准备参考期间编辑草稿 | 通过：已就绪草稿正常保存新文字及稳定参考，初始化保护保留 | [100-P2-2](review-bug.md#bug-100-p2-2) |
| 文本流运行中编辑正文 | 通过：原页、回页无变化时引用稳定，保留手动正文 | [99-P1-1](review-bug.md#bug-99-p1-1) |
| 非组视频切备用 | 通过：首选 429 后备用复用同次读取，独立重试另建准备对象 | [99-P2-1](review-bug.md#bug-99-p2-1) |
| 快速创作复用结果图生成视频 | 原场景通过：串行追加与视频提交校验生效；并行追加另见 100-P2-1 | [99-P2-2](review-bug.md#bug-99-p2-2) |
| 刷新中断后清空正文重新生成 | 通过：新操作重建正文基线，清空后生成与保存均能交付 | [98-P1-1](review-bug.md#bug-98-p1-1) |
| 视频多参考实际提交数量 | 通过：数量超限零提交，边界内按顺序发送 | [98-P1-2](review-bug.md#bug-98-p1-2) |
| 视频组多候选准备 | 组内通过：同次准备复用素材，首选 429 能切备用；非组见 99-P2-1 | [98-P2-1](review-bug.md#bug-98-p2-1) |
| 在途改正文后离页再停止 | 原场景通过：保留手动正文并清理运行状态；渲染回归见 99-P1-1 | [98-P2-2](review-bug.md#bug-98-p2-2) |
| 文本请求发出前改提示词 | 通过：候选/读图等待时改写或清空不影响原输入 | [97-P1-1](review-bug.md#bug-97-p1-1) |
| 视频成员的音视频参考 | 原场景通过：失效和空文件阻止全组；多候选复用见 98-P2-1 | [97-P1-2](review-bug.md#bug-97-p1-2) |
| 首段前失败后再编辑 | 通过：草稿与原任务重试输入分开，保存重开一致 | [97-P1-3](review-bug.md#bug-97-p1-3) |
| 切页返回后文本流 | 原场景通过：增量更新，停止保存最新正文；离页前编辑见 98-P2-2 | [97-P2-1](review-bug.md#bug-97-p2-1) |
| 视频和文本引用图片 | 通过：主生成、组、重试均执行单张和总字节限额 | [97-P2-2](review-bug.md#bug-97-p2-2) |
| 混合组非图片成员引用坏图 | 原场景通过：坏图阻止视频/文本所在组，音频不读无用图片 | [96-P1-1](review-bug.md#bug-96-p1-1) |
| 文本首段前编辑提示词 | 原场景通过：POST 发出后改草稿不影响成功交付；前后边界见 97-P1-1、97-P1-3 | [96-P1-2](review-bug.md#bug-96-p1-2) |
| 文本流交接记录 | 通过：有限正文快照，可靠保存后回收，失败和未接收不早删 | [96-P2-1](review-bug.md#bug-96-p2-1) |
| 快速创作追加参考图 | 通过：两入口错误有提示，换会话不提示也不改新计数 | [96-P2-2](review-bug.md#bug-96-p2-2) |
| 混合组图片成员参考图读取失败 | 原场景通过：失败阻止提交，正常创建复用原图；其他能力见 96-P1-1 | [95-P1-1](review-bug.md#bug-95-p1-1) |
| 画布文本离页时尚未提交 | 复核通过：候选、参考和 POST 前检查挂载与请求归属，离页后零新提交 | [95-P1-2](review-bug.md#bug-95-p1-2) |
| 画布文本离页时已经提交 | 原场景通过：交接全文和父子终态，可确认停止原流；在途编辑见 96-P1-2 | [95-P2-1](review-bug.md#bug-95-p2-1) |
| 混合组参考图大小预检 | 原场景通过：已知大小或成功读回大小时超限整组零提交；异常读图见 95-P1-1 | [94-P1-1](review-bug.md#bug-94-p1-1) |
| 准备失败后再次运行组 | 复核通过：四能力准备失败均不残留 loading，修正输入后各提交一次 | [94-P1-2](review-bug.md#bug-94-p1-2) |
| 父配置在新批次准备中停止/刷新 | 复核通过：仅准备的父批次回空闲，面板报价更新也不能从旧悬浮重试直接提交 | [93-P1-1](review-bug.md#bug-93-p1-1) |
| 结果独立重试时从父配置停止 | 复核通过：当前批次准备中停止零提交，旧批次重试不受影响 | [93-P1-2](review-bug.md#bug-93-p1-2) |
| 画布图片准备中停止 | 复核通过：两类 GET 均收到取消，A 迟到不释放 B 的锁 | [93-P2-1](review-bug.md#bug-93-p2-1) |
| 画布旧批次的父配置 | 原场景已修：成功后删除、结果转为独立生成时旧父重试不再提交；父级另起生成中断见 93-P1-1 | [92-P1-1](review-bug.md#bug-92-p1-1) |
| 全景插件 · 失败重试 | 已修待复核：按 writeBackToSelf 复用图片入口，保留节点类型、场景、参考和付款 | [92-P1-2](review-bug.md#bug-92-p1-2) |
| 全景插件 · MJ 混合组 | 已修待复核：面板/组预检/提交共用带全景前缀的最终提示词，预检失败整组零任务 | [92-P1-3](review-bug.md#bug-92-p1-3) |
| 全景插件 · 纯参考输入 | 已修待复核：纯图片参考是有效输入；空输入不残留锁 | [92-P2-1](review-bug.md#bug-92-p2-1) |
| 画布删除结果或停止其重试 | 原场景已修：直接删除待确认结果或停止准备中重试，清父级提示，旧回调零提交 | [91-P1-1](review-bug.md#bug-91-p1-1) |
| 画布原节点重新生成 | 原场景已修：新操作清旧确认，询价失败/保存读回不复活旧付款；同项重试仍保留报价 | [91-P1-2](review-bug.md#bug-91-p1-2) |
| MJ 失败条目遇到调价 | 已修：原候选重新询价，首次只更新本条，第二次确认新版本 | [91-P2-1](review-bug.md#bug-91-p2-1) |
| 画布父配置重试 | 原场景已修：待确认结果仍在且为错误状态时阻止整批重发 | [90-P1-1](review-bug.md#bug-90-p1-1) |
| 画布询价期间离页 | 已修：handoff 保存原节点的结构化付款报价，按同项目/操作恢复 | [90-P1-2](review-bug.md#bug-90-p1-2) |
| MJ 失败后更换协议 | 原场景已修：切非 MJ 协议或不同用户模型首次零提交 | [90-P1-3](review-bug.md#bug-90-p1-3) |
| 面板询价退订 | 已修：effect 清理退订候选和报价请求，旧回执不阻塞重开 | [90-P2-1](review-bug.md#bug-90-p2-1) |
| MJ 失败条目付款 | 原场景已修：已落定的失败项保留本条确认，直接重试不被主面板覆盖 | [89-P1-1](review-bug.md#bug-89-p1-1) |
| MJ 询价取消 | 已修：提交时取消立即退订、无人等待即释放；迟到 A 不影响 B 的缓存、去重和锁 | [89-P2-1](review-bug.md#bug-89-p2-1) |
| 快速创作历史 | 已修：首次/追加/序列化共用配置白名单，真实 PATCH/GET 不含未提交草稿报价 | [89-P2-2](review-bug.md#bug-89-p2-2) |
| MJ 中文展示名 | 已修：显式两字段确认头，中文/emoji/ASCII 均正常；本地头异常未发出就拒绝 | [88-P1-1](review-bug.md#bug-88-p1-1) |
| MJ 点击时的付款方式 | 原场景已修：第一次 await 前冻结报价，绑定/解绑及回页新报价不替旧点击授权 | [88-P1-2](review-bug.md#bug-88-p1-2) |
| MJ 组预检 | 已修：同候选预检报价复用，只询价一次，预检 503 整组零任务 | [88-P2-1](review-bug.md#bug-88-p2-1) |
| MJ 候选报价 | 原场景已修：确认状态不换候选，备用改变付款方式/金额须先展示并重新确认 | [87-P1-1](review-bug.md#bug-87-p1-1) |
| MJ 绑定变更 | 原场景已修：解绑后报价失效；服务端拒绝与实际支付不一致的旧确认 | [87-P1-2](review-bug.md#bug-87-p1-2) |
| 快速创作视频重试 | 已修：刷新/重排仍保留原档，只用同档或可变档备用，无原档零提交 | [87-P1-3](review-bug.md#bug-87-p1-3) |
| 组运行本地错误 | 已修：四能力无模型和 Grok 最终选图超过 5 张均整组零提交 | [87-P2-1](review-bug.md#bug-87-p2-1) |
| 旧版 MJ 定价 | 已修：按基础价乘可见数量，文生图/参考图均不采信隐藏尺寸质量 | [86-P1-1](review-bug.md#bug-86-p1-1) |
| 流式文本调价 | 已修：整批冻结一次报价，代理事务校验版本；调价首次零上游调用零消费 | [86-P1-2](review-bug.md#bug-86-p1-2) |
| MJ II、原生调价 | 已修：报价绑定实际提示词/速度/版本，调价首帧作废旧金额并重新确认 | [85-P1-1](review-bug.md#bug-85-p1-1) |
| 视频、音频、文件调价 | 已修：主生成/重试携带冻结版本，候选涨价先确认，混合组零抢跑 | [85-P1-2](review-bug.md#bug-85-p1-2) |
| 多能力候选 | 已修：五种能力先筛选再排序，服务端扣点前再次拒绝错选 | [86-P2-1](review-bug.md#bug-86-p2-1) |
| 组运行参数预检 | 原六种参数已修：Grok、OpenAI、SD 原用例均整组零任务，修正后各一次 | [86-P2-2](review-bug.md#bug-86-p2-2) |
| OpenAI 图片调价 | 已修：候选同步最新价表并核对点击版本；变化先确认，事务再校验，旧任务重放不补扣 | [84-P1-1](review-bug.md#bug-84-p1-1) |
| 蒙版关闭再打开 | 已修：关闭立即解自己的锁并取消 GET，旧 finally 不解新锁、迟到 A 不回写且只提交 B | [84-P2-1](review-bug.md#bug-84-p2-1) |
| 画布首次局部修改 | 已修：先校验协议及渠道再关蒙版/建子节点，原输入保留且复用已确认候选 | [83-P1-1](review-bug.md#bug-83-p1-1) |
| 同一渠道变更协议 | 已修：同步真实渠道并按同一快照构造图片请求；未对齐时整组零提交 | [83-P2-1](review-bug.md#bug-83-p2-1) |
| 混合组计价预检 | 已修：图片变化、空/混合/失败均整组零提交，通过后复用冻结候选与数量 | [82-P1-1](review-bug.md#bug-82-p1-1) |
| 图片重试与局部修改 | 已修：快速创作重试、快速创作蒙版与画布结果重试保留原输入，协议变化后等待再次确认 | [82-P1-2](review-bug.md#bug-82-p1-2) |
| 图片协议加载失败 | 已修：主按钮和 Enter 在协议未知时不提交，恢复后先看到 4 点再确认 | [81-P1-1](review-bug.md#bug-81-p1-1) |
| 普通文本节点 | 已修：普通文本隐藏次数并保持单次；配置节点 1/3/15 次的预估和请求数一致 | [81-P2-1](review-bug.md#bug-81-p2-1) |
| 多能力模型分档 | 已修：图片双 Auto、音频、文本/文件取基础价；只有真实视频使用视频默认或指定档位 | [80-P1-1](review-bug.md#bug-80-p1-1) |
| 音频预估 | 已修：隐藏 1/4 张、6/30 秒均不影响单次语音总价；三入口与快速创作详情一致 | [80-P2-1](review-bug.md#bug-80-p2-1) |
| 图片分档定价 | 已修：Auto + 16:9 + 高按实际 1824×1024 估 4 点；自定义像素和降档与真实扣款一致 | [79-P1-1](review-bug.md#bug-79-p1-1) |
| 图片批量预估 | 已修：按次/按秒的 1/4 个图片任务均估 2/8 点，详情不再引用视频秒数 | [79-P2-1](review-bug.md#bug-79-p2-1) |
| 画布停止 | 恢复轮询读取同任务最新取消意图；GET/取消先后均正确交付 cancelled/succeeded/failed | [78-P2-1](review-bug.md#bug-78-p2-1) |
| 刷新恢复 | 非主动 cancelled 在创建等待、查号、恢复轮询均保留原错误；查号期间确认停止按最新意图处理 | [78-P3-1](review-bug.md#bug-78-p3-1) |
| 提交与重试 | 松开或失焦结束拖动重新检查保存；首选/备用两阶段保存失败清 pending，部分成功仍只重试失败项 | [75-P2-2](review-bug.md#bug-75-p2-2) · [75-P3-1](review-bug.md#bug-75-p3-1) |
| 删除与提交 | preparing 刷新不查号、可删除；submitting 的 404/超时仍按原号核对迟到任务，不误取消、不重发 | [74-P2-1](review-bug.md#bug-74-p2-1) |
| 画布历史 | 删除前态立即入栈；四类结果双间隔交叉与初始空历史的快速撤销/重做均恢复内容、连线、父子状态 | [74-P2-2](review-bug.md#bug-74-p2-2) |
| 并行文本 | 删除重试项后按存活结果汇总，删光空闲，保留有效兄弟与新批次状态 | 无新增 |
| 组运行 | 直接上游优先、预检与 POST 前输入变化回归通过 | 无新增 |
| 图片节点 | 上传图可空提示词提交；覆盖旧结果和空白无输入不提交 | 无新增 |
| 配置节点 | 历史成功不阻挡重试，本批成功或在途仍阻止整批重发 | 无新增 |
| 结果重试 | 保留原模型、视频时长及档位；视频/音频重试不再重复追加文字 | 无新增 |
| 快速创作 | 图片、视频、音频、文件单条取消确认回归通过 | 无新增 |

**维护方式：** 新缺陷只在 [缺陷记录](review-bug.md) 登记一次，本页按编号链接。修复后更新变更摘要，复核后再更新结论；保留未验证的边界。历史章节中的“本轮”“当前状态”、分支及测试数字只代表当时的快照。

**第 91 轮构建与运行验证**：TypeScript、Next build、Go 全量与 vet、两份 Compose 配置及 diff-check 通过。完整 `docker compose -f .\docker-compose.local.yml up -d --build` 成功；Go 容器未自动更新镜像，已仅强制重建 server，不删除卷。三容器正常，Postgres/Go 健康；8380 的 `/api/health`、3380 的 `/go-api/health`、`/create`、`/canvas` 和三个抽查静态脚本均 200，前后端运行镜像 ID 与新构建标签一致。没有登录真实账号或调用付费上游，不将 HTTP 200 等同于登录后的交互验收。`web/tsconfig.json` 与本轮备份哈希相同；两份 todo 无需调整，两份 pending-test、CHANGELOG 和 AGENTS 已同步。未提交 Git。

## 审查清单

- [ ] **同类问题一次查全**：发现一个问题后，先列出所有同类调用方，按「快速创作 / 画布 × 图片各协议 / 视频 / 语音 / 文本 / 文件 × 主生成 / 编辑 / 重试 / 组运行」检查适用组合。跟到建任务与流式代理两个出口；标明已实测、仅看代码和不适用。按根因归并，不按数量截断，不将同一问题按页面分轮上报。

- [ ] **生成与计价**：分别核对快速创作和画布的手动操作。对比点击时的模型、数量、时长、清晰度、预估点数、实际 JSON / multipart、任务记录及余额流水。
- [ ] **价表未变的对照**：切换绑定状态、重排首选与备用、重试历史失败任务时，核对实际付款方式和档位。缓存中有报价不代表用户已确认；模型不可用、选中参考图超限等本地错误要断言其他成员也未提交。
- [ ] **提交与重试**：区分未发出、明确拒绝、提交待确认和已受理。只给明确未受理的条目换候选；已受理的任务不自动重跑。
- [ ] **状态与恢复**：模拟历史记录和模型列表延迟返回、切页、刷新、取消、重试；同时检查当前选中会话、输入参数、任务号和结果，不能只数列表条目。
- [ ] **结算与产物**：正常成功保留结果；用户主动取消不退点；任务失败、自动超时按规则退款。核对余额、流水次数、产物清理与重启恢复，区分查询异常和任务失败。
- [ ] **验证与交接**：记录自动化命令、模拟范围及实际验证结果；未验证的真实上游行为单独注明。

## 历史清单索引

| 专题 | 清单与变更 | 缺陷及验收证据 |
| --- | --- | --- |
| 生成、协议、画布与快速创作 | [改动清单](#flow-2) · [审查优先级](#flow-3) · [限制](#flow-4) · [复核汇总](#flow-8) · [提交体验及后续修复](#flow-10) | [生成流程归档](review-bug.md#flow-bugs) · [上轮复核](review-bug.md#bug-flow-57) |
| 后端生成任务 | [改动清单](#jobs-2) · [审查优先级](#jobs-3) · [限制](#jobs-4) · [处理结果](#jobs-7) | [后端任务归档](review-bug.md#jobs-bugs) |

---

<a id="flow"></a>

## 生成流程 · 历史清单与修复汇总

> **当前状态：第八轮复核的 P1（JSON 重复计费字段）已修复并补回归；用户已确认并落地其剩余边界——跨路径计费字段冲突与非法 JSON 均按严格方案拒绝，非计费重复 key 保持宽松；第七轮的 4 个 P1、2 个 P2 已修复。用户新增的「MJ Fast 用户可切换 + 用户模型倍率」已实现（原生 AnyModelX、默认 2.00、全部 Relax 费用乘倍率、渠道密钥不再配置 MJ 速度），并用临时账号完成 1 次真实 V8.2 Fast 生图（2.5 倍、扣 95 点、上游 mode=fast）。另修复画布上传 16MB 视频卡在「服务器处理中」（Next 10MB 代理上限 + Go 15MB 读取上限；已用同一份 16.1MB 视频经 Next 完整上传核对哈希，见 [缺陷记录第十八节](review-bug.md#bug-flow-18)），以及 iOS HEVC 视频预览黑屏（上传自动转 H.264、保留原文件、旧节点明确提示；16.9MB HEVC 实测 4.22s 完成并可在 Chrome 播放，见第十九节）。此前真实 V8.2 探测（2 生图、2 U1、1 V1）验证 U1–U4/V1–V4/重抽格式；Creative/Subtle、Pan、Zoom 仍未出现，待真实响应核对。** 详情见 [缺陷记录第十四节](review-bug.md#bug-flow-14)、[缺陷记录第十五节](review-bug.md#bug-flow-15)、[缺陷记录第十六节](review-bug.md#bug-flow-16)、[缺陷记录第十七节](review-bug.md#bug-flow-17)、[缺陷记录第十八节](review-bug.md#bug-flow-18)、[缺陷记录第十九节](review-bug.md#bug-flow-19)。本文件是相对 v0.21.9 的审查清单。
> **本轮追加（工作区相对 `c1469a8f`，未 commit / 未 push / 未推镜像）：生成提交体验优化 P0→P2 已实现并自测，审查清单见第十节、自测记录见 [缺陷记录第二十节](review-bug.md#bug-flow-20)。第十节覆盖本轮新增的 submitId 幂等、不确定态核对、快速创作反馈与画布节点锁；第一至九节是此前 Midjourney / Fast / 视频上传 / 折叠拖拽等工作的审查记录，已随 `c1469a8f` 提交，其中的旧文件数、旧测试数和“工作区未提交”描述仅代表当时快照。**
> 后端生成任务改造的清单与复核记录已合并至[后端清单](#jobs)和[后端缺陷记录](review-bug.md#jobs-bugs)。
>
> 供外部 AI 审查使用。请按「审查优先级」逐块看，不要只看 diff 行数。
>
> - 仓库：`infinite-canvas`（方寸万象 / FCWX）
> - 分支：`fcwx`
> - 基线：`381cc0d0 release: v0.21.9`
> - 改动状态：**工作区未提交**（未 commit / 未打 tag / 未推镜像）
> - 规模：截至本次更新，`git status` 为 62 个已跟踪文件修改（+4116 / −1235，含删掉旧位置的 `midjourney-params.tsx`）、37 个未跟踪文件（含 2 份审查文档、新增源码/测试）；下表多数行数为前几轮快照，精确清单以 `git status` 与文末「九、当前工作区文件清单」为准。
> - 范围说明：仅覆盖相对 v0.21.9 的未提交改动；已发布的 v0.21.6～v0.21.9（参考资源上传占位、画布粘贴修复等）不在本文范围。
> - 本文更新内容：Midjourney 原生异步协议（`midjourney_native`）、MJ 参数版本选择、按图拆分动作、分图/四宫格切换、结果信息行按提示词解析、统一模型列表拉取，以及此前画布切页交接/取消确认等已落地改动。

---

<a id="flow-1"></a>

### 一、这波改动要解决什么

1. **Midjourney II 协议（`midjourney_ii`）**：新增第三种图片协议，走 MJ Proxy（`POST /mj/submit/imagine` 提交、`GET /mj/task/<id>/fetch` 轮询）。上游返回 `{code:1, description, result:"<taskId>"}`，终态返回 `id/status/imageUrl/imageUrls/buttons/failReason` 等字段，与原来的 OpenAI Images 协议完全不同。支持文生图、`base64Array` 垫图、U1–U4 放大、V1–V4 变体、重抽（🔄）等动作按钮；`--ar` / `--hd` / `--q` 映射到现有「清晰度|质量」档位价。
2. **兼容 New API 的 `text/plain` JSON**：MOAI（New API 系）的 `/mj/submit/*` 把 JSON 原样写回但不带 `application/json`，之前被当成媒体字节校验，报「上游响应不是有效的媒体文件」。现在 2xx 响应按内容识别 JSON；非媒体响应失败时错误信息带 Content-Type 与响应片段。
3. **MJ 动作计费与路由加固**（本轮补齐）：动作任务只带 `taskId/customId`，档位必须按源任务提示词算；同时动作必须回到生成源任务的渠道。此前存在「动作请求体塞 prompt 可伪造低档位」和「用户模型多候选时动作可能发到非源任务渠道」两个问题，现已修。
4. **动作按钮体验**：按钮按上游 `buttons` 原样展示，每个按钮有中文悬停说明；需要弹窗补参数（Vary Region / Custom Zoom）或返回视频（Animate）的动作当前禁用并提示原因。
5. **调用日志 API 接口路径**：`ai_call_logs` 新增 `api_path`，后台「调用日志」详情展示「API接口路径」；历史任务日志按 `generation_jobs.target_url` 回退显示；搜索框支持按路径过滤。
6. **兑换码复制所选**：管理后台兑换码列表勾选/全选后点「复制所选」，每行一个复制到剪贴板；每页条数新增 200 档。
7. **构建**：`server/Dockerfile` 加 `ARG GOPROXY`，本地 compose 默认 `https://goproxy.cn,direct`，避免容器内 `proxy.golang.org` 不可达导致构建失败。
8. **Midjourney 原生异步协议（`midjourney_native`，AnyModelX）**：第三种 MJ 协议，走 `POST /v1/midjourney/tasks` 提交、`GET /v1/midjourney/tasks/<id>?split=1` 轮询四张无损单图、`POST /v1/midjourney/tasks/<id>/actions` 执行 U/V、高清放大等续作；支持 V8.2/V9（`--v 9`）、Relax/Fast 速度（渠道密钥级配置）、`--hd` 双倍计价、按源任务按钮 `operation` 分别计价（标准、HD、U1、变体、重抽、平移、外扩、高清放大）；`REQUIRES_REVIEW` 停止轮询、保留任务号并退款；旧代理拒绝 `/v1/midjourney/` 请求。
9. **MJ 参数版本选择**：「MJ 参数」新增版本下拉（默认 V8.2 / V8.2 / V8.1 / V9 / V7 / Niji 8 / Niji 7）；切换版本自动替换 `--v/--version/--niji`；V9/V7/Niji 7 自动清掉并隐藏 `--hd`，V9 气泡内提示无 U/V 动作；原生协议不显示 `--q`。
10. **按图拆分动作与分图/四宫格切换**：4 张单图结果下，当前图只展示属于自己的 U_i/V_i（及单图上的 Creative/Subtle/平移/外扩），重抽等整组动作放行尾；旧 4 图记录按按钮序号自动补分组；原生协议额外转存上游 `gridImageUrl`（`role=grid`），结果下方可在「分图 / 四宫格」间切换并记住偏好；四宫格下列出全部 U1–U4/V1–V4/重抽。
11. **MJ 结果信息行改为按提示词解析**：不再显示通用配置的 `高 · 2K · 1:1`；新记录逐条保存最终提示词（含系统提示词），旧记录回退日志 prompt，展示 `模型 · 版本 · 比例 · HD · 质量 · MOAI 余额`（如 `Midjourney · V8.2 · 9:16 · HD`）。
12. **模型列表拉取统一**：所有协议先走 OpenAI 兼容 `GET {Base URL}/v1/models`（Bearer 鉴权）；仅 Gemini 在该接口不可用时回退 `/v1beta/models`；Midjourney 原生与 MJ II 均可直接拉取。
13. **画布异步生命周期与切页接管（此前轮次已落地，本轮保留）**：`generationOperationId`、`generationSubmissionPending`、`generationCancellationPending`、模块级 handoff（`projectId/nodeId/operationId/jobId`）、取消确认期间保留任务 ID、节点删除与切页卸载分离等；外部复核第五、六轮问题已修复，见 [缺陷记录第十一节](review-bug.md#bug-flow-11)、[缺陷记录第十二节](review-bug.md#bug-flow-12)。

**明确不动**：旧 `midjourney` 协议（OpenAI Images 兼容）的请求与计费行为保持不变（仅结果信息行改为按提示词参数展示）；文本流式生成仍走 `/api/ai-proxy`；BYOK 判定规则不变（余额不足不回退平台点数）。

---

<a id="flow-2"></a>

### 二、改动功能清单

#### A. Midjourney II 协议解析（后端）

| 文件 | 行数 | 内容 |
|---|---|---|
| `server/internal/mediapayload/mediapayload.go` | +282 / −6 | MJ Proxy 与原生协议解析：`IsMidjourneyURL` / `MidjourneyTaskID` / `MidjourneyActions`；`IsMidjourneyNativeURL`（`/midjourney/tasks`）、`CaptureTask` 原生顶层 `id`、`DerivePollURL` 原生 `/midjourney/tasks/<id>?split=1`、`MidjourneyNativeActions`（`actions[]` 及已落库 `buttons` 回读）、`NormalizeMidjourneyOperation`、`FindGridURL`（`gridImageUrl`）；`TaskStatusGroup` 增加 `failure/modal/requires_review`；`FindResultURLs` 支持 `imageUrl`/`imageUrls`/`data[].url` 与 URL 数组；`HasPayloadError`/`PayloadError` 读 MJ 信封与原生失败原因。 |
| `server/internal/service/generation_job_service.go` | +251 / −5 | MJ II 动作回源/计费（**见 P0-1**）；原生协议的提交规范化、动作回源校验、`REQUIRES_REVIEW`、四宫格转存；`resultUpdates`/`restoreResult` 持久化 `result_json = {items, mj:{taskId, buttons}}`（四宫格为额外 `role=grid` item）；`fetchPoll` 对 `/mj/`、原生地址不回退 POST；`responseLooksLikeJSON`、`storeInlineBytes`、`writeCallLog`。 |
| `server/internal/service/midjourney_billing.go`（新，297 行） | 新 | `IsMidjourneyIIFormat` / `IsMidjourneyNativeFormat`、动作 URL 判断与推导（MJ Proxy / 原生）、`MidjourneyBillingCandidates`（MJ II `--ar/--hd/--q`）、`MidjourneyNativeBillingCandidates`（原生版本/`--hd`）、`MidjourneyNativeActionCandidates`、`midjourneyNativeActionOperation`（从源任务按钮取 operation）、`midjourneyPromptFromBody`、`withMidjourneyPrompt`。 |
| `server/internal/service/midjourney_native.go`（新，90 行） | 新 | `credentialMidjourneyMode`（读取密钥 relax/fast）、`normalizeNativeMidjourneyImagineBody`（只保留 `model/prompt/mode/base64Array`）、`parseNativeMidjourneyActionBody`、`nativeMidjourneyActionBody`。 |
| `server/internal/mediapayload/midjourney_test.go`（新，103 行） | 新 | MJ 响应解析、轮询地址推导、状态映射、按钮解析等单测。 |
| `server/internal/service/midjourney_billing_test.go`（新，263 行） | 新 | 档位映射表、档位选价、动作源任务查询、URL 推导、动作注入 prompt 忽略、`responseLooksLikeJSON`、`result_json` 持久化/恢复等单测。 |
| `server/internal/service/midjourney_action_create_test.go`（新，233 行） | 新 | 用内存 SQLite 走真实 `Create` 计费链路：动作回源到源任务渠道、按源 prompt 档位扣费、未知/他人任务拒绝且不扣点。 |
| `server/internal/service/midjourney_native_billing_test.go`（新，212 行） | 新 | 原生档位候选（默认/`--hd`/`--sd`/V9/`--ar`/`--q` 忽略）、`mj:*` 价格键与档位回退、原生请求体/动作体规范化、动作 operation 与 URL 推导、恢复按钮保留。 |
| `server/internal/service/midjourney_native_create_test.go`（新，288 行） | 新 | 内存 SQLite 真实 `Create`：原生 imagine 规范化+速度注入+HD 计费、V9 标准价、动作回源/重写 body/按 operation 计费、伪造按钮/跨协议源/错误目标/伪模型拒绝、预估 `mj:*` 与密钥速度保存。 |
| `server/internal/service/midjourney_fast_test.go`（新） | 新 | MJ Fast：倍率 helper/校验/ceil/默认封顶；2 倍/1.5 倍计费与视图 mode；动作继承源 Fast；非法/非原生 speed；prompt 剥离与 body mode 不可信；Fast 预估=扣费 |
| `server/internal/service/midjourney_native_execution_test.go`（新，333 行） | 新 | `httptest` 模拟 AnyModelX 全链路：提交→IN_PROGRESS→SUCCESS 四单图+四宫格→转存→动作→下一级按钮→结算；`REQUIRES_REVIEW` 停止/保留任务号/退款；`role=grid` 与 5 个产物；`Bearer` 注入。 |
| `server/internal/mediapayload/midjourney_native_test.go`（新，104 行） | 新 | 原生 taskId/轮询地址 `?split=1`、`REQUIRES_REVIEW`、`actions[]` 过滤与 operation 映射、`data[].url`、`gridImageUrl`、已落库 buttons 回读。 |
| `server/internal/handler/proxy_midjourney_block_test.go`（新，49 行） | 新 | 旧代理 `/api/ai-proxy` 拒绝 `/mj/` 请求的回归测试。 |
| `server/internal/handler/storage_handler_test.go`（新，3 个用例） | 新 | 上传读取上限：16MB 视频完整读入、超过通用上限拒绝、读取错误透传；配合真实 16.1MB 视频经 Next 代理的端到端上传验证 |
| `server/internal/service/video_codec.go` / `video_normalize.go`（新） | 新 | MP4 stsd 编码解析（avc1/avc3+mp4a 才原样保留）；HEVC/其他视频 ffmpeg 转 H.264/AAC，超时/失败回退；`video_codec_test.go` 4 例 |
| `web/src/lib/video-playback.ts`（新）/ `canvas-node.tsx` | 改 | 浏览器不播 HEVC 时 `videoWidth=0` 判定与“当前浏览器无法解码此视频”提示；`web/tests/video-normalize-preview.test.ts` 2 例 |

#### B. 计费与渠道配置（后端）

| 文件 | 行数 | 内容 |
|---|---|---|
| `server/internal/service/billing_params.go` | +17 / −1 | `isImageEndpoint` 把 `/mj/submit/` 视为图片接口；MJ `prompt` 提取为档位候选；`/mj/submit/action` 清空请求体推导的档位候选（防伪造）。 |
| `server/internal/service/channel_service.go` | +23 / −2 | `midjourney_ii` / `midjourney_native` 强制 `api_format_mode=manual`；密钥新增 `midjourney_mode`（relax/fast）读写与归一化。 |
| `server/internal/handler/proxy_handler.go` | +12 | `/api/ai-proxy` 直连路径同步识别 `/mj/submit/` 为图片计费上下文、提取 MJ prompt 档位（与任务路径保持一致；MJ 图片实际走任务路径）。 |
| `server/internal/service/generation_job_service.go` | — | 见 A。 |
| `server/internal/service/credit_service.go` | +37 / −10 | 从 `chargeForGeneration` 抽出 `quoteForGeneration`（扣点与预估共用的唯一校验/定价实现），新增 `QuoteForGeneration`（只算不扣）；`SkipCharge` 仅豁免平台扣点、保留用户模型/候选校验（BYOK 专项）；扣点行为不变。 |
| `server/internal/service/generation_estimate_service.go`（新，79 行） | 新 | `EstimateMidjourneyImage`：按渠道协议选择 MJ II 或原生档位/操作价，复用用户模型校验与价格，不扣点/不建任务；BYOK 命中返回 `byok=true, points=0`；管理员渠道模式 0；预估前先完成用户模型授权校验。 |
| `server/internal/service/model_pricing.go` | +73 / −1 | `price_tiers` 支持 `mj:*` 操作价（`mj:imagine/imagine_hd/upsample/variation/reroll/pan/zoom/upscale_hd`）；`NormalizePriceTierKey` / `PriceTiersToCents` 接受；`UserModelUnitPrice` 未配置操作价时按图片档位（1K medium / 2K high / 1K low / 2K medium）或基础价回退；变体/重抽/平移/外扩可沿用 `mj:variation` / `mj:imagine`。 |
| `server/internal/handler/generation_job_handler.go` | +32 | `Estimate`：`POST /api/generation/estimate`，复用 `abortJobError` 错误映射。 |
| `server/internal/router/router.go` | +1 | 注册 `POST /api/generation/estimate`。 |
| `server/internal/service/generation_estimate_test.go`（新，81 行） | 新 | 预估档位/不扣点/不建任务/无流水/候选不匹配/管理员 0 的真实 SQL 测试。 |

#### C. 调用日志 API 接口路径（后端）

| 文件 | 行数 | 内容 |
|---|---|---|
| `server/internal/database/database.go` | +32 | `ensureAiCallLogAPIPath`：启动时检查并按需 `ALTER TABLE ai_call_logs ADD COLUMN api_path text NOT NULL DEFAULT ''`（旧表不在 AutoMigrate 里，幂等）。 |
| `server/internal/database/schema.sql` | +1 | 新建库时 `ai_call_logs` 直接带 `api_path`。 |
| `server/internal/model/core.go` | +2 | `AICallLog.APIPath`。 |
| `server/internal/service/ai_call_log_service.go` | +34 | `AiCallLog`/`RecordAiCallInput` 增加 `APIPath`；`Record` 写入 `api_path`；`List` 用 `LEFT JOIN generation_jobs` 回退历史任务日志的路径，关键词搜索增加 `api_path` 与 `target_url`；`apiPathFromURL` 只取路径（不含域名/查询串）。 |
| `server/internal/handler/ai_call_log_handler.go` | +2 | 前端上报入口接收 `apiPath`。 |
| `server/internal/service/ai_call_log_service_test.go`（新，21 行） | 新 | `apiPathFromURL` 边界用例。 |

#### D. 前端：Midjourney II 与动作按钮

| 文件 | 行数 | 内容 |
|---|---|---|
| `web/src/stores/use-config-store.ts` | +14 / −6 | `midjourney_ii` / `midjourney_native` 类型、默认 Base URL（原生 `https://anymodelx.com`）、归一化、两者不被自动推断降级为旧 `midjourney`、不参与名称不兼容判定。 |
| `web/src/app/admin/channels/page.tsx` | +22 / −2 | 协议选项「Midjourney II」「Midjourney 原生（AnyModelX）」；选中后自动切手动指定；新增「MJ 速度」（Relax/Fast）字段，保存/切换启用携带 `midjourneyMode`。 |
| `web/src/services/api/image.ts` | +115 / −4 | `buildMidjourneyIIRequest`（`/mj/submit/imagine`，`{prompt, base64Array?}`，不传 model/size/quality 等）、`buildMidjourneyNativeRequest`（`/v1/midjourney/tasks`，`{model:"midjourney", prompt, base64Array?}`，不传 size/quality/mode；蒙版报错）、`requestMidjourneyActionJob`（MJ II `/mj/submit/action` `{taskId, customId}`；原生 `/v1/midjourney/tasks/<id>/actions` `{model, action, taskId}`）、`midjourneyApiUrl`；文本生成日志带 `apiPath`；系统提示词拼接改用共享 `withSystemPrompt`。 |
| `web/src/services/api/generation-jobs.ts` | +24 | `GenerationJobMidjourneyActions`、`generationJobMidjourney`（容错解析 `job.result.mj`）。 |
| `web/src/types/image-generation.ts` / `types/canvas.ts` / `services/image-storage.ts` / `lib/canvas/canvas-node-factory.ts` | +12/−1、+9、+4、+6/−2 | 记录项携带 `mj` 与 `mjAction`（动作来源，供失败重试）；画布节点携带 `mj` / `mjAction` / `generationOperationId`（操作版本）；换图/裁剪/成功落地清除 `mjAction` 与操作版本，旧动作/旧取消自然失效。 |
| `web/src/lib/midjourney-actions.ts`（新，261 行） | 新 | `describeMidjourneyAction` / `midjourneyActionTooltip` / `midjourneyActionRetry`；按图拆分动作 `midjourneyButtonSlot` / `splitMidjourneyActionButtons`；旧记录分组补齐 `hydrateMidjourneyResultGroups`；四宫格折叠 `collapseMidjourneyGridItems` / `midjourneyGridAvailable`；结果信息行解析 `parseMidjourneyPromptMeta` / `midjourneyResultMetaParts`。 |
| `web/src/hooks/use-midjourney-estimate.ts`（新，73 行） | 新 | 后端统一费用预估 hook：候选解析 → `POST /go-api/generation/estimate`（250ms 防抖、竞态清理）；自动按全局 `systemPrompt` 拼接最终提示词（与真实请求共用 `withSystemPrompt`），供快速创作与画布共用。 |
| `web/src/lib/generation-prompt.ts`（新，9 行） | 新 | `withSystemPrompt`：系统提示词 + 用户提示词拼接的唯一实现，真实请求与预估共用。 |
| `web/src/lib/canvas/canvas-generation-plan.ts`（新，26 行） | 新 | `resolveCanvasImagePlan`：画布用户模型候选项只解析一次、空候选直接报错停止、数量按真实协议计算（MJ II / 原生固定 1）。 |
| `web/src/components/midjourney-params.tsx`（新，276 行；从 `views/create/components/` 移入） | 新 | `MidjourneyParamsButton` 等 MJ 参数编辑组件，快速创作与画布共用；新增版本下拉（默认 V8.2 / V8.2 / V8.1 / V9 / V7 / Niji 8 / Niji 7）、版本参数替换与清理、原生协议隐藏 `--q`、V9/V7/Niji 7 清掉并隐藏 `--hd`、V9 无动作提示。 |
| `web/src/views/create/index.tsx` | +357 / −82 | `isMidjourneyImage` 含新协议；MJ II / 原生固定 1 个任务、预估价接后端统一接口（BYOK/兜底）、提交时按候选真实协议重算数量；`runMjAction`/`executeMjAction` 追加结果、取消/超时/失败处理、动作重试；统一取消终态；`applyImageJobSuccess` 统一落地并给多图写 `mjSlot/mjTotal/mjGrid`（四宫格不混入分图），旧记录也补齐分组；MJ 记录逐条保存最终提示词与 `midjourney` 标记供信息行解析；`REQUIRES_REVIEW` 任务禁止重试；`prompt` 透传结果区。 |
| `web/src/views/create/components/result-carousels.tsx` | +119 / −11 | 结果底部按当前图渲染动作（`U2/V2` + 分隔线 + 重抽等整组动作）；旧记录补分组；分图/四宫格切换（本地偏好记忆、保持当前任务、网格折叠）；MJ 结果信息行按提示词解析；按钮 Tooltip 中文说明、不支持动作置灰。 |
| `web/src/views/canvas/project.tsx` | +253 / −28 | 画布节点保存 `mj` / `mjAction` / `generationOperationId`；`handleMjAction` 提交动作并把结果写回同一节点：按节点提交锁 + 按钮禁用防连点、提交失败恢复原状态、取消/超时/任务元数据与现有图片任务一致；`settleCanceledCanvasTask` 统一取消终态（操作版本校验、succeeded 恢复/cancelled/failed/running/异常续查），图片/视频生成同样接入；画布候选只解析一次并复用（`resolveCanvasImagePlan`，空候选停止、MJ II 固定 1）；`handleRetryNode` 命中 `midjourneyActionRetry` 时按原动作重试。 |
| `web/src/components/canvas/canvas-node-prompt-panel.tsx` | +43 / −11 | MJ II 收起清晰度/质量/尺寸/数量，改为「MJ 参数」按钮；节点旁预估价接后端统一预估（BYOK/兜底文案）；预估提示词用与生成相同的 `buildNodeGenerationContext`（新增 `connections`）计算上游文本/组装提示词。 |
| `web/src/components/canvas/canvas-config-node-panel.tsx` | +34 / −4 | 配置节点面板同步：MJ II 显示「MJ 参数」按钮、预估价走统一预估（提示词含组装提示词/上游文本），新增 `nodes`/`connections` props。 |
| `web/src/components/canvas/canvas-node-hover-toolbar.tsx` | +36 / −9 | 悬停工具栏动态追加 `mj.buttons`；`ToolbarTool.disabled` 支持置灰；节点任务进行中禁用动作按钮；提示文案改为中文说明。 |
| `web/src/lib/image-generation-log.ts` | +51 / −1 | `effectiveImageCount`（MJ II/原生固定 1）、`generatedImageFromJobItem`、`imageJobExtraItems`（多图追加与去重）、`planInterruptedImageItem`（主动停止 vs 切页中断统一判定）。 |
| `web/tests/image-protocol.test.ts` | +196 | MJ II / 原生请求体构造、动作请求、协议默认值/推断、不兼容判定、文本日志 API 路径等单测；原生 `/v1/midjourney/tasks`、`/actions`、`mj_imagine` 内部模型名与 `model:"midjourney"` 上游字段。 |
| `web/tests/image-log-recovery.test.ts` | +41 / −1 | 切页等待/取消判定、数量固定、多图去重、`mjAction` 压缩保留等单测。 |
| `web/tests/midjourney-action-flow.test.ts`（新，1323 行，46 个用例） | 新 | 按源码标记截取真实组件函数（`generate`/`runMjAction`/`retryImageItem`/`refreshImageItem`/`handleMjAction`/`settleCanceledCanvasTask` 等）并注入最小依赖，覆盖数量（含协议未缓存重算）、动作重试、超时恢复、多图、byok、切页、取消终态、刷新后历史锁、画布连点/提交失败/停止迟到/停止后恢复结果/失败动作原动作重试/旧取消不覆盖新图/取消异常与 running 续查/切页交接/旧记录四宫格；新增 `applyImageJobSuccess` 多图落地、`requestMeta` 最终提示词、`REQUIRES_REVIEW` 禁重试。 |
| `web/tests/midjourney-speed.test.ts`（新，5 个用例） | 新 | Fast 请求速度只对原生、`Fast ×N` 文案、用户模型倍率解析、画布节点/全局速度与生成元数据、`createGenerationJob` speed 查询串；流程测试另补 Fast 生成/重试/刷新/结果 meta |
| `web/tests/midjourney-estimate.test.ts`（新，104 行） | 新 | MJ II / 原生预估与真实请求最终提示词一致性：系统提示词、画布上游文本、二者叠加；VM 运行真实 hook 校验请求体。 |
| `web/tests/canvas-generation-plan.test.ts`（新，33 行） | 新 | 画布候选首次失败停止、恢复后复用候选固定 1 任务、普通协议/渠道模型数量。 |
| `web/tests/midjourney-actions.test.ts`（新，177 行） | 新 | 按钮说明与禁用态、画布失败动作重试；按图拆分动作、旧记录补分组、四宫格折叠/切换条件；结果信息行按提示词解析（版本/比例/HD/质量/默认不显示 2K/1:1/高）。 |
| `web/tests/midjourney-params.test.ts`（新，25 行） | 新 | 版本参数解析/替换/清理：`--v/--version/--niji`、`=` 形式、切 V9→默认 V8.2 不残留 `--v 9`、不重复追加。 |
| `web/src/types/image-generation.ts` | +22 | `mj` / `mjAction` / `mjSlot` / `mjTotal` / `mjGrid`；`ItemRequestMeta` 增 `midjourney`、`prompt`（结果信息行解析真实参数）。 |

#### E. 前端：调用日志接口路径、兑换码复制

| 文件 | 行数 | 内容 |
|---|---|---|
| `web/src/app/admin/channels/page.tsx` | +24 | 协议选项新增「Midjourney 原生（AnyModelX）」；密钥弹窗新增「MJ 速度」（Relax/Fast，仅原生协议生效）；原生与 MJ II 均强制手动协议；保存/切换启用带上 `midjourneyMode`。 |
| `web/src/app/admin/user-models/page.tsx` | +34 | 图片型号价格弹窗新增「Midjourney 原生动作价（可选）」（标准生图 / 原生高清 / U1–U4 / 变体·重抽·平移·外扩 / 高清放大）；留空回退档位/基础价。 |
| `web/src/app/admin/ai-logs/page.tsx` | +6 | 详情弹窗新增「API接口路径」行；搜索占位改为「搜索用户名 / 模型 / 原因 / 接口路径」；标签列宽 `w-20` → `w-24` 防换行。 |
| `web/src/services/ai-call-log.ts` | +2 | 上报入参增加 `apiPath`。 |
| `web/src/services/api/image.ts` | — | 文本生成上报带 `apiPath`（`/v1/responses` 或 Gemini 的 `/v1beta/models/...:streamGenerateContent`）。 |
| `web/src/app/admin/redeem-codes/page.tsx` | +12 | 工具栏新增「复制所选」（未选中禁用，按当前列表顺序每行一个）；每页条数新增 200 档。 |

#### F. 构建、文档、测试

- `server/Dockerfile`（+7）、`docker-compose.local.yml`（+4）、`docker-compose.yml`（+2）：`GOPROXY` 构建参数。
- `docs/index.md`：把过时的「API Key 保存在浏览器、前端直连」说明改为服务端托管密钥/占位符（与 AGENTS 托管口径一致）。
- `CHANGELOG.md`（+27）、`docs/content/docs/progress/pending-test.mdx`（+47）、`docs/content/docs/development/backend-database.mdx`（+23 / −5）、`docs/content/docs/progress/todo.mdx`（+3）：Unreleased 归纳、待测验收点、原生协议端点/状态/四宫格/`mj:*` 价格键/`midjourney_mode` 说明、模型拉取统一、旧记录限制；待办新增原生首版未接能力与画布展示限制。
- 测试：Go 全量通过（`internal/service` 115 个顶层用例、`internal/mediapayload` 13 个、`internal/handler` 12 个）；前端 `bun test` **153 pass / 18 文件**；`tsc --noEmit` 0 错误。测试文件明细见 D 表与下方「九、当前工作区文件清单」。
- 审查文档：`review.md`（本文件）与 `review-bug.md` 已同步原生协议与结果体验补齐；新增记录见 [缺陷记录第十三节](review-bug.md#bug-flow-13)。

---

<a id="flow-3"></a>

### 三、审查优先级

#### P0 — 必须先看（资损 / 越权 / 数据损坏）

##### P0-1 MJ 动作任务的计费与路由（**本轮已加固，请重点复核**）

**位置**：`generation_job_service.go` `Create`（`isMidjourneyActionURL` / `midjourneyActionSource` / `midjourneyActionURLFromSource`）、`billing_params.go` 动作候选清空、`midjourney_billing.go` 的 URL 工具。

**背景**：MJ 动作任务请求体只有 `{taskId, customId}`，没有 prompt。此前实现是「`ParseBillingParams` 能解析到 prompt 就按它算档位；没解析到再按 `taskId` 查源任务 prompt」，并且渠道/目标地址完全采信前端。由此有两个问题：

1. **档位伪造**：客户端在动作请求体里加入 `prompt: "cheap --q 0.25"`（或 `quality`/`size`），`ParseBillingParams` 会按这个 prompt 得到低档位并跳过源任务补齐；上游动作接口不读 `prompt`，实际按源任务档位执行，平台却只扣低档位。同时该伪造 prompt 会被 `withMidjourneyPrompt` 当成「源 prompt」写进 `request_params_json`，链式动作继续沿用。
2. **候选渠道错配**：用户模型带多个候选渠道时，动作提交用前端候选顺序，可能打到并非源任务的渠道（上游报 `task not found`），任务被扣点后执行失败再退款；理论上也允许拿自己的 taskId 向别的渠道提交动作。

**现在的实现**：

1. 只要目标地址命中 `/mj/submit/action`，`Create` 先按 `user_id + body.taskId + kind=image` 查最近的源任务；查不到、或源任务不属于当前用户 → 返回 `ErrJobInvalid`（「找不到对应的 Midjourney 任务，请重新生成后再操作」），**不建任务、不扣点**。
2. 用源任务的 `credential_id` / `model` / `target_url` 覆盖本次输入；动作地址由源地址保留协议、域名与路径前缀后重写为 `/mj/submit/action`；覆盖后重新确认源凭据协议仍是 `midjourney_ii`。
3. `ParseBillingParams` 对 `/mj/submit/action` 一律清空请求体推导的档位候选；`Create` 只用源任务 `request_params_json.prompt`（缺失时回退源任务 `body_bytes` 的 prompt）计算 `MidjourneyBillingCandidates`，源任务没有 prompt 时按基础价。
   - 计费模型固定为源任务模型：记下 `mjSourceModel := source.Model`；`ParseBillingParams` 解析出的请求体 `model` 若与源模型不一致（忽略大小写）直接 `ErrJobInvalid`（「动作请求的模型与源任务不一致」）拒绝；随后 `billing.Model = mjSourceModel`，候选校验、用户模型价、BYOK `Plan` 与任务 `model` 都只用源模型。只绑定便宜模型（如 `cheap-image`）的用户模型因此无法通过候选校验（`ErrUserModelMismatch`），不能给动作少扣点。
4. `request_params_json.prompt` 动作任务也只写源 prompt（不写客户端塞的值），保证后续链式动作（Solo 结果上的 V1–V4 / Vary 等）继续按同一档位计价。
5. 当前 `um`（用户模型 id）仍由前端传入，用于用户模型候选校验与单价；候选校验使用覆盖后的「源凭据 + 源模型」，BYOK 的 `wallet.Plan` 也用覆盖后的凭据/模型。

**已加的自动化验证**：

- `TestCreateMidjourneyActionUsesSourceTask`：源任务 `a cat --hd`（2K|high，500 点），动作请求故意用第二个候选凭据/地址并塞 `prompt:"cheap --q 0.25"`、`quality:"low"` → 任务仍落到源渠道与源地址、记录 prompt 为 `a cat --hd`、余额扣 500（不是 100）、恰好 1 条消费流水。
- `TestCreateMidjourneyActionRejectsCheaperModel`（第一轮复核后新增）：请求体塞 `model:"cheap-image"` → `ErrJobInvalid`「模型与源任务不一致」；`um` 选只绑定便宜模型的用户模型 → `ErrUserModelMismatch`；两者均无任务、无消费流水、余额不变。
- `TestCreateMidjourneyActionRejectsForeignOrMissingSource`：不存在的 taskId / 别人的 taskId → `ErrJobInvalid`，无任务、无消费流水、余额不变。
- `TestParseBillingParamsMidjourneyActionIgnoresInjectedPrompt`：动作请求体塞 prompt/quality/size 时档位候选为空（`midjourney_ii` 与旧 `midjourney` 两种协议值都覆盖）。
- `TestMidjourneyActionSource`：源任务查询按用户隔离。
- 真实 HTTP 验证：用 admin 凭据向 `/api/generation/jobs` 提交不存在的 `taskId` 动作 → 400「找不到对应的 Midjourney 任务」，DB 无新任务、无上游调用。

**请重点复核**：

- 覆盖 `CredentialID`/`Model`/`TargetURL` 之后，`ChargeForGenerationInTx` 的候选校验与管理员/普通用户分支是否都正确？用户切到不含源渠道的另一个用户模型时返回的错误是什么、前端是否能看懂？
- BYOK：`wallet.Plan` 用覆盖后的凭据，是否会绕过分组/绑定校验或把动作记到错误的 MOAI 分组？
- URL 重写：`/mj/` 前缀保留逻辑（`https://host/proxy/mj/submit/imagine` → `https://host/proxy/mj/submit/action`）是否有绕过 `ParseRemoteMediaURL`/SSRF 校验的可能？源地址在创建源任务时已校验，执行时 `ProxyService.Do` 是否还会再校验？
- `isMidjourneyActionURL` 只看路径；若某渠道协议不是 `midjourney_ii` 但地址含 `/mj/submit/action`，会进入回源逻辑并被要求源凭据为 `midjourney_ii`。是否有正常场景被误伤？
- 源任务被删除或源凭据被删/换协议时的错误路径是否清晰；失败是否都在扣点前发生。
- 动作任务本身作为「源任务」的链式查询（按 `upstream_task_id`）是否成立？动作任务 `upstream_task_id` 与外层按钮 `taskId` 是否恒等（已用真实数据核对：`mj.taskId` 与 `upstream_task_id` 一致）。
- 前端两条动作路径（快速创作 `runMjAction`、画布 `handleMjAction`）仍保留「候选循环」；在服务端已回源后，这些循环是否只影响错误提示、不会再造成重复提交/多扣点？

##### P0-2 档位映射与扣费

**位置**：`midjourney_billing.go` `midjourneyPriceTier` / `midjourneyWideAspect` / `midjourneyQualityFromQ`；`billing_params.go`；`generation_job_service.go`。

- 清晰度：`--ar` 比例 ≥ 2:1 或 ≤ 1:2 → `2K`，其余 → `1K`；`--hd` → `2K`。
- 质量：`--q` ≤0.5 → `low`，≤1 → `medium`，≤2 → `high`，其余 → `max`；`--hd` 且未指定 `--q` → `high`；默认 `1K|medium`。
- 档位候选通过现有 `UserModelUnitPrice` 从 `user_models.price_tiers` 选价；`price_tiers` 没配对应档位时按现有兜底逻辑走 `default_quality`/`credit_cost`（配置问题，不是本改动逻辑）。
- Imagine 任务：`ParseBillingParams` 从请求体 prompt 取档位；`Create` 又把服务端解析的 prompt 写进 `request_params_json`。
- 动作任务：见 P0-1，按源 prompt 档位计费。

**请复核**：`--ar` 参数出现在提示词文本中间/多次出现/`--ar=21:9`/`--ar 0:1`/`--q 0`/`--q -1`/`--q 4.5` 等畸形值是否可能得到意外档位；`--hd` 与 `--q` 组合是否符合产品预期；切到 2K 的阈值（2:1）是否合理；`--q` 映射是否与管理员价目表 key 对齐。

##### P0-3 响应解析与错误判定

**位置**：`mediapayload.go`（`MidjourneyTaskID`、`MidjourneyActions`、`TaskStatusGroup`、`FindResultURLs`、`HasPayloadError`、`PayloadError`、`midjourneyErrorText`、`isMidjourneyEnvelope`）；`generation_job_service.go`（`responseLooksLikeJSON`、`execute`、`fetchPoll`、`storeInlineBytes`）。

- 2xx JSON 判定：`responseLooksLikeJSON` = Content-Type 含 `json` 或 body 去空白后以 `{`/`[` 开头。`text/plain` 的 JSON 走 JSON 分支；HTML/空内容/二进制仍走媒体校验并给出带 Content-Type 与片段的错误。
- 提交响应：`{code:1, result:"<taskId>"}`；`code != 1` 的 `description` 作为错误；轮询 `/mj/task/<id>/fetch` 不回退 POST，避免重复提交。
- 终态：`failure/failed/modal` 等判失败；`not_start/submitted/in_progress` 等判等待；`imageUrl`/`imageUrls`/URL 数组都提取。
- 错误文案：`failReason` 优先，其次 `description`；`MODAL`（Vary Region / Custom Zoom 等需要二次确认）明确提示。
- 媒体校验失败时错误文案带 Content-Type 与响应片段（HTML/空响应单独提示）。

**请复核**：`isMidjourneyEnvelope` / `midjourneyErrorText` 对非 MJ 协议的 `{code, description}` 响应是否可能误判为 MJ 错误（影响其它协议失败提示或重试）；`FindResultURLs` 新增「URL 字符串数组」提取是否会让其它协议（视频/文件等）误取额外 URL；`responseLooksLikeJSON` 对以 `{` 开头的二进制/文本是否会有误伤；`MODAL` 作为失败是否会让「Vary Region」这类按钮在未禁用场景下误退点（目前 UI 已禁用，但直接调 API 仍可触发）。**已知取舍**：`MODAL` 判失败并退款，不实现 `/mj/submit/modal`。

##### P0-4 原生协议动作回源、按钮校验与按 operation 计价

**位置**：`generation_job_service.go` `Create` 的 `isMidjourneyNativeActionURL` 分支、`midjourney_billing.go` 的 `midjourneyNativeActionURLFromSource` / `midjourneyNativeActionOperation` / `MidjourneyNativeActionCandidates`、`mediapayload.go` `MidjourneyNativeActions` / `NormalizeMidjourneyOperation`。

**实现**：

1. 目标地址形如 `/v1/midjourney/tasks/<父任务 ID>/actions` 时进入原生动作回源（与 MJ Proxy 的 `/mj/submit/action` 分支分开）。
2. 必须能从请求体取到 `taskId`、`action`（或 `customId`）；按当前用户 + `taskId` 查源任务（`midjourneyActionSource` 已允许原生源地址）；源任务的渠道协议必须是 `midjourney_native` 且源地址含 `/midjourney/tasks`，否则 `ErrJobInvalid`。
3. 动作按钮必须属于源任务 `result_json.mj.buttons`（`customId` 精确匹配），`operation` 归一化（`upsample` / `variation` / `reroll` / `pan` / `zoom` / `upscale_hd`）后还必须与 `customId`（其次按钮标签）可识别的动作一致；伪造、已失效、未知 operation、`customId` 与 `operation` 冲突或无法识别的按钮直接丢弃/拒绝，不扣点、不建任务（第七轮复核 P2-5）。
4. 动作地址由源任务 `target_url` + `upstream_task_id` 推导（保留协议、域名与 `/midjourney/` 前缀），忽略前端传来的 host/路径；渠道、模型、凭据覆盖为源任务的值；`billing.Model = source.Model`、`billing.Qualities = ["mj:"+operation]`、`billing.ImageContext = true`。
5. 上游请求体重写为 `{model:"midjourney", action:"<按钮 id>"}`（不带上游不认的 `taskId`），动作响应新任务号/下一级按钮按原生结果保存（`result_json.mj`）。
6. 源任务模型为空、客户端 `model`（若带）与源模型不同、目标不是动作/创建接口等均拒绝。

**自动化**：`midjourney_native_create_test.go`（`TestCreateMidjourneyNativeActionUsesSourceOperationAndRewritesBody`、`...RejectsForgedButtonAndCrossProtocol`、`TestCreateMidjourneyNativeRejectsWrongTargetAndBodyModel`）、`midjourney_native_execution_test.go`（真实 HTTP 动作链路与下一级按钮），以及 `midjourney_billing_test.go` 的 operation/URL 单测。

**请重点复核**：

- `operation` 现在由 `NativeOperationForButton(customId, label)` 做本地二次校验（先 `customId`，再标签；只认 U/V、重抽、Creative/Subtle、平移、缩放/外扩）；冲突/无法识别会丢弃按钮并在动作提交时再拒绝。剩余兼容风险：如果真实 AnyModelX 的某些动作 `customId` 与标签都不含可识别关键词，该按钮会被隐藏（需用真实 V8.2 响应核对）；`NativeOperationFromLabel` 的 U/V 正则只认 `U1..`/`V1..`，其它本地化文案不认。
- 原生动作的跨协议拒绝只检查源任务凭据当前协议与源地址；源任务凭据被换成别的 `midjourney_native` 渠道时，动作会按源任务记录的 URL 发；这是否符合预期？
- 动作返回的下一级按钮是否一定属于新任务（目前按新响应重新解析并保存，不合并旧按钮）；V9 无按钮时不展示。
- `midjourneyNativeActionOperation` 只读 `result_json.mj.buttons`；重启补结算时 `restoreResult` 把 `mj` 放回 `Raw`，`MidjourneyNativeActions` 已支持从 `buttons` 回读（单测 `TestResultUpdatesMidjourneyNativeRestoreKeepsButtons`、`TestMidjourneyNativeActionsReadsStoredButtonsForRestore`），需确认不会把按钮清空。

##### P0-5 原生请求规范化、速度注入与操作价计费

**位置**：`midjourney_native.go`、`generation_job_service.go` `Create` 原生 imagine 分支、`billing_params.go`、`model_pricing.go`、`generation_estimate_service.go`。

**实现**：

1. `midjourney_native` 凭据只允许 `/midjourney/tasks` 创建接口（及动作分支）；请求体只保留 `{model:"midjourney", prompt, mode, base64Array?}`，拒绝非 `midjourney` 的 `model` 与空 prompt。**MJ Fast 改造后**：`mode` 由本次请求显式 `speed` 决定（空/`relax` → relax，`fast` → fast；原生 body 自带 `mode` 被忽略，提示词里的 `--fast/--relax/--turbo` 被剥离）；渠道密钥不再读取 `midjourney_mode`（旧列废弃），也不再读取密钥时失败降级。见 P1-11 与 [缺陷记录第十七节](review-bug.md#bug-flow-17)。
2. 内部模型名（`input.Model`，如 `mj_imagine` / `Midjourney`）只用于候选校验、用户模型定价与任务记录；`billing.Model` 覆盖为内部模型，上游 body `model` 固定 `midjourney`。
3. 原生档位：默认/`--v 9`/`--ar`/`--q` → `mj:imagine`；`--hd`/`--sd`（且非 V9）→ `mj:imagine_hd`；候选在 `UserModelUnitPrice` 中优先精确 `mj:*` 价，未配置时回退 `1K|medium` / `2K|high` / `1K|low` / `2K|medium` / 基础价；变体等可沿用 `mj:variation` 或 `mj:imagine`。**Fast 时以上 Relax 价整体 × `user_models.mj_fast_multiplier_bps / 10000` 向上取整**。
4. 动作按 `mj:<operation>` 候选；`price_tiers` 的 `NormalizePriceTierKey` / `PriceTiersToCents` 接受 `mj:*`，后台用户模型弹窗可配置五个动作价（变体/重抽/平移/外扩共用一个 `mj:variation` 入口）。
5. 预估 `EstimateMidjourneyImage` 按凭据协议选择原生或 MJ II 候选，复用 `QuoteForGeneration`，不扣点、不建任务。
6. `--ar` / `--q` 不影响原生价格；`--v 9` 固定标准价；V8.1/V8.2/Niji 8 才支持原生 `--hd`（UI 同步隐藏/清理不支持版本的 `--hd`）。

**自动化**：`midjourney_native_billing_test.go`（候选/回退/覆盖/请求体/动作 operation）、`midjourney_native_create_test.go`（HD 2 倍、V9 标准价、消息模式 fast 注入、预估=扣费）、`midjourney_fast_test.go`（Fast 倍率/向上取整/1.5 倍/默认与封顶、Create/Estimate/视图、Fast 动作继承、非法/非原生 speed、prompt 与 body mode 不可信、旧记录默认 Relax）、`midjourney_native_execution_test.go`（真实 body/mode/Bearer 与结果）。

**请重点复核**：

- **回退可能少收**：如果管理员只设基础价（如当前配置 3800），未配 `mj:imagine_hd` 也没有 `2K|high`，HD 也按基础价；未配 `mj:upsample` 且没有 `1K|low` 时 U1 也按基础价。这是沿用 MJ II 档位回退语义，但 AnyModelX 本身按操作收费（HD=2 倍标准、U1=$0.01、Creative=$0.045/$0.08），请在待测文档提醒管理员必配，并确认是否需要原生协议强制要求配置操作价。
- **Fast/Relax 定价（已改）**：用户确认后不再用两把凭据/两个用户模型；改为请求 `speed` + 用户模型 `mj_fast_multiplier_bps`（默认 2.00，范围 1.00–10.00，全部 Relax 价 ×倍率向上取整；动作继承源速度；BYOK 不扣平台点）。统一倍率会造成 Fast U1 也 ×倍率，而上游 U1 Fast/Relax 同价、Creative 约 1.78 倍；这是确认后的业务简化，详见 P1-11。
- 原生模型名 `Midjourney` 与 `midjourney` 大小写：候选校验按源模型名比较（忽略大小写的地方只覆盖了部分）；原生 imagine 用 `input.Model` 校验，动作回源固定 `source.Model`。是否会出现用户模型候选名大小写不一致导致 `ErrUserModelMismatch`？
- `--hd` 与 `--v 9` 同时出现（旧记录/手写 prompt）按 V9 标准价计费，但上游可能 400 并退款；UI 已隐藏并清掉 `--hd`，是否还需后端直接拒绝而不是交给上游？
- `--version` / `--v` 解析只识别 `--v 9`、`--v=9`、`--version 9`；`--v 09`、`--v 9.0`、`--niji 8 --hd` 等边界是否符合上游实际规则？

##### P0-6 `REQUIRES_REVIEW`、四宫格产物与恢复

- **`REQUIRES_REVIEW`**：`pollUpstream` 遇到 `state == "review"` 直接返回错误，不继续轮询、不自动重发；`runJob` 按失败结算退款，`upstream_task_id` 保留；**第七轮复核 P1-4**：错误文案带「任务号 <id>」，`GenerationJobView` 新增 `reviewTaskId`（仅 failed 且错误含 `REQUIRES_REVIEW` 时返回；`jobViewColumns` 补 `upstream_task_id`），前端 `generationJobFailure` 兼容 `reviewTaskId` 兜底；`retryImageItem` 与画布 `handleRetryNode` 对 `REQUIRES_REVIEW|待确认` 的错误直接提示不要重复提交。**请确认**：当前按失败退款是否符合产品预期；是否需要独立的「待确认」任务状态与人工补结算流程（目前没有）。
- **四宫格**：`collectResult` 在 `FindResultURLs` 得到多张单图且 `FindGridURL` 非空时，额外 `storeRemote` 一张 `Role="grid"` 的产物，排单图之后；转存失败只记日志、不使整单失败；若转存期间取消/超时则清理已保存产物并返回 ctx 错误。`result_storage_keys` 为 4 单图 + 1 四宫格（共 5 项），`result_json.mj` 仍只带 `taskId/buttons`。
- **恢复/清理**：`artifactsComplete` 会校验包括四宫格在内的全部 items；`discardItems`/`jobArtifactItems` 按 items 或 `user_files.job_id` 清理；启动补结算按 `result_storage_keys` 恢复 items，`restoreResult` 从 `result_json.mj` 读回按钮。请复核「四宫格已被成功转存但结算前进程崩溃」时，单图与四宫格是否按同一套成功/失败/清理规则处理。
- **`MidjourneyNativeActions` 过滤**：只保留 `upsample/variation/high_variation/low_variation/reroll/pan/zoom/upscale_hd`，旧式 Upscale 2×/4×、未知 operation、无 operation、`operation` 与 `customId`/标签冲突或无法识别的按钮不展示（避免无法计价或按便宜值计费）；V9 的 `actions: []` 正常返回空。已落库按钮在 `midjourneyNativeActionOperation` 里再次做同样校验。
- 自动化：`midjourney_native_execution_test.go` 覆盖 4 单图+四宫格下载次数（5）、`role=grid`、`REQUIRES_REVIEW` 停止/退款/无产物/不重发；`midjourney_native_test.go` 覆盖 `?split=1`、状态分组、buttons 回读、grid URL。

#### P1 — 重要（功能正确性）

1. **动作按钮前端与任务元数据**
   - 快速创作：`runMjAction` 追加新条目（不覆盖原图）、`onSubmitted` 后失败不换候选、取消调 `cancelGenerationJob`；成功时 `mj` 来自 `generationJobMidjourney(outcome.job)`。
   - 第一轮复核后修复：`runMjAction` 的中断分支不再把所有中断都当成主动停止。切页/卸载导致 `AbortController` 中断时保留 `jobId`、状态 `waiting` 并带 `PAGE_SWITCH_PAUSE_NOTICE`，回来自动续查；只有主动停止或取消单条才调用 `cancelGenerationJob` 并落失败。判定统一抽到 `web/src/lib/image-generation-log.ts` 的 `planInterruptedImageItem`，`runSlot` 与 `runMjAction` 共用，行为与既有 `runSlot` 一致。
   - 画布：`handleMjAction` 把动作结果写回同一节点；`applyCanvasJobMedia` 把 `mj` 写到节点 `metadata.mj` 与图片对象；`imageMetadata` 换图时清掉旧 `mj`。
   - 刷新/历史恢复：`restoreResult` 保留 `mj`；记录从本地历史/服务端日志恢复后按钮仍在；快速创作结果卡按当前图的 `mjSlot/mjTotal` 拆分按钮：`U2/V2` 等图片动作只显示在对应图下方，`重新生成` 等整组动作放行尾；旧 4 图记录按按钮序号自动补分组；单图结果所有续作都在单图下方；四宫格展示时折叠为一张原图并列出全部按钮（见 P1-7）。
   - 不支持动作：`Vary (Region)`（Inpaint → 需 `/mj/submit/modal`）、`Custom Zoom`（需 modal）、`Animate`（返回视频，当前图片任务无法处理）在 `describeMidjourneyAction` 标 `supported:false`，按钮置灰；Web 端仍原样展示这些按钮并带原因提示。
   - 请复核：`runMjAction` / `handleMjAction` 候选循环在服务端回源后的语义；记录内重试/刷新恢复路径；取消中的动作任务是否与现有任务轮询恢复逻辑一致。
2. **`ai_call_logs.api_path` 迁移与回退**
   - 迁移函数幂等；`schema.sql` 新库带列。
   - `List` 的 `LEFT JOIN generation_jobs` 是否影响 `Count`/分页/关键词搜索（现在搜索同时匹配 `l.api_path`、`g.target_url`）。
   - 历史任务日志（列值为空）回退 `target_url` 路径；更早的非任务日志（无 job）显示 `—`，属预期。
   - 前端文本生成上报 `apiPath` 的取值是否与实际请求一致（`/v1/responses`、Gemini `/v1beta/models/<model>:streamGenerateContent`）；文件任务日志（`file_generation_log_service.go`）未带 `apiPath`，显示 `—`。
   - 请复核：`apiPathFromURL` 对带路径前缀/查询串/尾斜杠的地址；`Record` 的 `api_path` 长度截断；`OnConflict DoNothing` 下旧日志不会被回填 `api_path`（依赖 JOIN 回退）。
3. **渠道协议选择**
   - `midjourney_ii` / `midjourney_native` 强制手动指定（后端 `channel_service.go` + 前端自动切 manual）；前端 `createModelChannel` 不再对两者自动推断；`incompatibleModelNames` 不因 `mj_*` 模型名判不兼容；原生默认 Base URL `https://anymodelx.com`。
   - 原生密钥新增 `midjourney_mode`（relax/fast，默认 relax，其它值归一为 relax），保存/列表/更新接口与后台弹窗同步；`schema.sql` 新库带列，旧库由 AutoMigrate 自动补列（本地已验证默认 `relax`）。
   - 请复核：自动推断场景下旧 `midjourney`、`midjourney_ii`、`midjourney_native` 的切换、已有配置归一化、`defaultBaseUrlForApiFormat`；`midjourney_mode` 是否只允许 relax/fast；速度字段是否只影响原生协议。
4. **请求构造**
   - `buildMidjourneyIIRequest`：只发 `{prompt, base64Array?}`；不传 `model`/`size`/`quality`/`count`；参考图转 data URL；蒙版直接抛错（不支持）。
   - `buildMidjourneyNativeRequest`：`POST {base}/v1/midjourney/tasks`，`{model:"midjourney", prompt, base64Array?}`；不传 `mode`（服务端按密钥注入）、不传 size/quality/output_format；参考图转 data URL；蒙版报错；日志 `requestParams` 不塞整段 base64。
   - `requestMidjourneyActionJob`：MJ II `{taskId, customId}` → `/mj/submit/action`；原生 `{model:"midjourney", action, taskId}` → `/v1/midjourney/tasks/<id>/actions`（`taskId` 仅用于服务端回源，后端会重写为 `{model, action}`）；`midjourneyApiUrl` 不补 `/v1`。
   - 请复核：参考图数量/体积、`--ar` 等参数由用户写在 prompt 里（UI 不额外传 size），与「MJ 参数」弹窗/输入提示是否一致；非 MJ 协议路径未受影响。
5. **兑换码复制**
   - `selectedCodes` 按当前列表顺序映射 `selected` 行 id；未选中时按钮禁用；Tooltip 提示；每页条数 200 与后端上限一致。
   - 请复核：分页/筛选/刷新后选中态重置；剪贴板失败提示；「全选」只选当前页（已告知用户；跨页复制未实现）。
6. **旧代理入口拒绝 Midjourney II（第一轮复核 P1-2，已修复）**
   - `proxy_handler.go` `Forward` 在解析 `targetURL` 后立即判断 `service.IsMidjourneyEndpointURL(targetURL)`（`/mj/` 路径，忽略大小写，覆盖 submit/task/fetch），命中即返回 400「Midjourney II 请求请通过生成任务提交」，不进入扣点/BYOK/转发；旧代理里不可达的 MJ 分支已删除（`isImageBillingEndpoint` 不再认 `/mj/submit/`、`extractBillingQualities` 不再解析 MJ prompt 档位）。
   - 原因：此前旧代理不走源任务归属/回源/源档位校验，可拿别人的 `taskId` 并以伪造 `model/prompt` 少扣点；图片生成已统一走生成任务，因此直接禁止旧代理提交 MJ 请求。
   - 请复核：是否有其它调用方（旧客户端/插件/管理员调试）仍通过 `/api/ai-proxy` 访问 `/mj/`；`IsMidjourneyEndpointURL` 大小写/编码路径的判定；400 文案是否足够指引。
   - 原生协议同理：`/api/ai-proxy` 命中 `/v1/midjourney/` 返回 400「Midjourney 原生请求请通过生成任务提交」；`proxy_midjourney_block_test.go` 同时覆盖 `/mj/` 与 `/v1/midjourney/tasks`、动作地址。
7. **原生协议版本参数、按图动作与四宫格（用户验收反馈后补齐）**
   - 版本选择：`MidjourneyParamsButton` 新增版本下拉；`stripMjParams` / `parseMjParams` / `buildMjParamsSuffix` 统一管理 `--v/--version/--niji`，切换版本不残留旧参数；V9/V7/Niji 7 清掉 `--hd` 并隐藏 HD 开关；V9 提示无动作；原生不显示 `--q`；MJ II 其它参数保持不变。
   - 按图动作：`splitMidjourneyActionButtons` 按 `mjSlot/mjTotal` 拆分；按钮归属优先标签 `U1/V1`，其次 customId `::N::`；`reroll` 永远整组；无 slot/旧记录由 `hydrateMidjourneyResultGroups` 按按钮最大序号 + 紧随的无 mj 图片条目补分组（只用于展示，不改持久化）；`mjGrid` 存在且分组多图时显示「展示：分图 / 四宫格」，折叠/展开保持当前任务的选中；偏好写入 `localStorage`（`fcwx:midjourney-result-view`）。
   - 四宫格：`applyImageJobSuccess` 过滤 `role=grid` 不参与分图与 U 序号，四宫格挂到主条目 `mjGrid`；`imageJobExtraItems` 去重仍按单图 `storageKey`；旧记录无 `mjGrid` 不显示开关。
   - 结果信息行：`parseMidjourneyPromptMeta` / `midjourneyResultMetaParts`；新 MJ 记录 `requestMeta` 带 `midjourney:true` + 最终 `prompt`（含系统提示词），旧记录用日志 prompt 回退 + `mj`/模型名识别；MJ 展示模型·版本·比例·HD·质量，不再读通用 `quality/resolution/size`。
   - 请复核：动作拆分用 `customId` 中数字段 + 标签兜底，遇到未知/自定义按钮格式时会不会把按钮分错图或漏显示；`hydrateMidjourneyResultGroups` 对旧记录「主条目后紧跟的图片」假设是否可能误吞同一日志里其它结果；四宫格折叠后 `onSave/onReference/onSplit/onMaskEdit/onDownload` 都作用于网格图是否符合预期；`localStorage` 偏好跨账号共享是否可接受。
8. **模型列表拉取统一（用户要求）**
   - `ChannelService.FetchModels` 所有协议先走 OpenAI 兼容 `GET {base}/v1/models`（Bearer）；仅 Gemini 在 404/错误/空列表时回退 Gemini 原生 `/v1beta/models`；非 Gemini 不回退。
   - 真实密钥只读验证：AnyModelX 原生返回 49 个模型（含 `midjourney`）；MJ II 返回 `mj_edits, mj_imagine, mj_reroll, mj_upscale, mj_variation`；MOAI 上的原生测试密钥 `/v1/models` 为空（该地址本身也不是原生异步端点）。
   - 自动化：`channel_models_fetch_test.go` 覆盖原生走 OpenAI 列表、Gemini 优先 OpenAI 再回退、非 Gemini 不回退；旧「原生请手动添加模型」拦截已移除。
   - 请复核：直连 Google Gemini 的 `/v1/models` 可能 404/401，回退分支是否能正确报复合错误；AnyModelX 返回的模型名（如 `midjourney`）与渠道模型命名、用户模型候选匹配是否顺畅；是否需要按协议过滤模型列表。
9. **第七轮外部复核修复（4 个 P1、2 个 P2，已补回归）**
   - **P1-1 BYOK 代理写请求绕过授权**：`CreditService` 新增 `AuthorizeGenerationWrite`（设置 `BillableWrite=true`、`SkipCharge=true`，复用 `quoteForGeneration` 做用户模型启用/候选/模型识别校验，不扣点）；`ProxyHandler.Forward` 在 `wallet.Plan` 命中 BYOK 后，对非 GET/HEAD 写请求先调用 `authorizeGenerationWrite`，失败 403、不进入 `forwardBYOK`；GET/HEAD 跳过；管理员不选用户模型的渠道调试例外保持不变。multipart 解析前移到 BYOK 判断之前，保证 BYOK 也能拿到 model 做候选校验。
   - **P1-2 multipart 重复 `model`**：`bufferMultipartBody` 改为保留首个非空值；后续相同值（忽略大小写）接受，不同值返回 `service.ErrBillingModelConflict`（不再最后值覆盖）；空值忽略；超过 4096 字节拒绝；`seconds`/`duration` 冲突包装为 `ErrInvalidBillingSeconds`；`Forward` 映射为 400 并带真实错误，不转发/不扣点。规则与 `ParseBillingParams` 的 `parseMultipartBilling` 对齐。
   - **P1-2 额外收紧 JSON 重复 `model`**：`ExtractJSONModelStrict`（`billing_params.go`，proxy 与生成任务共用）用 JSON token 流检查顶层重复 `model`：不同值/非字符串返回 `ErrBillingModelConflict`，相同值/空值/null 接受，嵌套 `model` 忽略；`ParseBillingParams` 与代理 JSON 路径都改用它，proxy 返回 400。
   - **P1-3 跨协议目标 URL**：`validateGenerationProtocolTarget` 在 `Create` 动作回源后、`ParseBillingParams` 前调用：`midjourney_native` 只允许原生创建/动作；`midjourney_ii` 只允许 `/mj/submit/*`；`gemini` 只允许 Gemini 模型动作（`:generateContent`/`:streamGenerateContent`/`:predictLongRunning`）；其它协议（OpenAI/MiniMax/SD/旧 midjourney）拒绝 `/mj/`、`/midjourney/` 与 Gemini 模型动作；`apiFormat==""`（凭据不可用/管理员调试）跳过校验，普通用户仍会在候选校验被拒。错误统一 `ErrJobInvalid`，在扣点/建任务前返回。
   - **P1-4 `REQUIRES_REVIEW` 任务号**：见 P0-6；后端 `jobView` 返回 `reviewTaskId`、错误文案含任务号，前端类型/兜底文案同步；E2E 断言错误含 `task_review` 与 `jobView.ReviewTaskID`。
   - **P2-5 原生 `operation` 二次校验**：`NativeOperationFromCustomID` / `NativeOperationFromLabel` / `NativeOperationForButton`；`MidjourneyNativeActions` 丢弃冲突/无法识别按钮，`midjourneyNativeActionOperation` 在动作提交时再校验；覆盖 `upscale_hd` 标成 `upsample`、`upsample` 标成 `upscale_hd`、未知 `customId` 等。
   - **P2-6 MJ 速度读取失败静默降级**：见 P0-5；`credentialMidjourneyMode` 读取失败返回明确错误，`Create` 拒绝；仅空/非法值归一回 relax。
   - **测试**：新增 `generation_protocol_target_test.go`（12 个跨协议拒绝 + 3 个匹配通过 + URL 辅助）、`proxy_authorization_test.go`（真实内存 SQLite + BYOK `Plan` + `Forward`：缺 um / 无效 um / 停用渠道模型 403；multipart 重复 model 的 buffer 单测与 `Forward` 400；JSON 重复 model 400）、`midjourney_native_test.go`（operation 冲突/标签兜底）、`midjourney_native_create_test.go`（operation 冲突动作拒绝、速度读取失败 + GORM 回调注入的 `Create` 端到端）、`midjourney_native_billing_test.go`（存储按钮 operation 冲突）、`generation_byok_authorization_test.go`（`AuthorizeGenerationWrite` 12 场景）、`midjourney_native_execution_test.go`（reviewTaskId）、`billing_adversarial_test.go`（JSON 重复 model、`ExtractJSONModelStrict`）；前端 `image-protocol.test.ts` 新增 reviewTaskId 兜底用例（154 pass）。
10. **第八轮外部复核修复：JSON 重复计费字段（1 个 P1 + 真实 V8.2 探测）**
   - **P1 JSON 重复计费字段（已修复）**：新增 `ValidateBillingJSON`（`billing_params.go`，token 流 + `UseNumber`），对顶层 `seconds`/`duration`/`durationSeconds`/`size`/`resolution`/`vquality`/`quality`、`parameters` 下的同名六类字段、`generationConfig.imageConfig.imageSize` 做**路径级**重复 key 校验：不同值 → `ErrBillingFieldConflict`，相同值接受（大小写/数字字符串等价），`null` 与具体值不同也拒绝；非法 JSON 沿用既有宽松行为。`ParseBillingParams` 的 JSON 分支与 `ProxyHandler.Forward` 的 JSON 读取处都在 BYOK/扣点/转发前调用；代理返回 400，生成任务返回 `ErrJobInvalid`，无任务/无扣点/不转发。`ExtractJSONModelStrict` 仍单独校验 `model`；multipart 继续走既有 `parseMultipartBilling`/`bufferMultipartBody`。
   - **测试**：`TestBillingRejectsDuplicateJSONBillingFields`（17 场景，含字段文案断言）、`TestBillingAcceptsEqualDuplicateJSONBillingFields`（5 场景）、`TestValidateBillingJSONIgnoresUnrelatedNestedKeysAndArrays`、`TestCreateRejectsDuplicateJSONBillingFields`（真实 Create 无任务/无扣点）、`TestProxyForwardRejectsDuplicateBillingFields`（真实 Forward 4 场景 400 且无流水）；新增/修改见 `billing_adversarial_test.go`、`generation_protocol_target_test.go`、`proxy_authorization_test.go`。
   - **P2 真实 AnyModelX V8.2 探测（部分验证）**：临时账号 + 真实 AnyModelX 凭据完成 2 次 V8.2 Relax 生图（1:1 与 9:16）、2 次 U1、1 次 V1，共 5 次均 succeeded。真实 `actions`：U1–U4 为 `MJ::JOB::upsample::N::task_...::amx1_N`（operation upsample）；重抽为 `MJ::JOB::reroll::0::...::amx1_0`（reroll，label「重新生成」）；V1–V4 为 `MJ::JOB::variation::1..4::...::amx1_0..`（variation）；5 次原始 `actions` 数与应用解析数一致，无一被误丢。**U1 单图只返回重抽 1 个按钮**（1:1 与 9:16 均如此），未出现 Creative/Subtle、Pan、Zoom，故这些高级按钮真实格式仍未验证。
   - **兼容性补强（标准 Midjourney 文档，非 AnyModelX 实测）**：`NativeOperationFromCustomID` 增加 `upsample` + `subtle/creative` → `upscale_hd`（覆盖 `MJ::JOB::upsample_v7_2x_subtle::...`、`..._creative::...`、`upsample_v6_2x_subtle` 等）；新增 `TestMidjourneyNativeActionsAcceptsRealAnymodelxV82Buttons`、`TestMidjourneyNativeActionsAcceptsHDUpscaleCustomIDVariants` 及映射用例。
- **真实测试清理**：平台测试点数只充到临时账号（5×3800，剩余 1000，随账号删除）；admin 余额未变；按临时 user_id 精确删除 5 条 job、5 条流水、5 条日志、17 条 files、17 条 resources 与临时账号，所有 user_id 表核对为 0。AnyModelX 侧 5 次调用按文档单价估算约 $0.155（实际以 AnyModelX 账单为准）。
   - **用户确认后的边界收紧（2026-12-22，A/C 落地）**：`ValidateBillingJSON(raw, apiFormat)` 现在还会拒绝①跨路径同义计费字段不同值（顶层 `size`/`resolution`/`vquality` vs `parameters.*`、顶层 `quality` vs `parameters.quality`、Gemini `imageSize` vs 其它分辨率字段）和②非法 JSON（语法错误、截断、尾部逗号、尾部多余内容 → `ErrBillingJSONSyntax`）；同值/等价、`null`/空串视为未设置接受；非计费重复 key 保持宽松。service/Create/handler 新增 8+8+3+1 场景及 5 个 handler 场景，详见 [缺陷记录第十六节](review-bug.md#bug-flow-16)。

11. **用户需求：MJ Fast 用户可切换 + 用户模型配置倍率（已实现并真实探测）**
   - **需求确认**：用户侧用按钮切换 Relax/Fast；管理员不再在渠道密钥配 MJ 速度，只在用户模型配 Fast 倍率；Fast = Relax 价格 × 倍率。已确认：第一版仅原生 AnyModelX；默认 2.00、范围 1.00–10.00；全部原生费用（基础/档位/HD/动作/按秒）统一乘倍率；旧双凭据/双用户模型手动合并、旧记录无速度按 Relax；真实消耗需报告。
   - **后端**：`user_models.mj_fast_multiplier_bps`（默认 20000，后台/公开 `mjFastMultiplier`，1.00–10.00 校验）；`userModelCostInTx` 先算 Relax 再 `ApplyMJFastMultiplier`（ceil、异常值保底不低 1 倍/封顶 10 倍/缺省 2 倍）；`ChargeForGenerationInput.MidjourneyMode`；`generation_jobs.midjourney_mode` + 视图 `midjourneyMode`（Get/List 裁剪列已含）；请求 `speed=relax|fast`（Create 查询 / Estimate body）；原生 body 由服务端写 mode、忽略 body mode、剥离 prompt 中 `--fast/--relax/--turbo`；动作继承源任务 mode（客户端 speed 不采信）；非法/非原生 fast → `ErrJobInvalid`；BYOK 免平台点但仍传 mode。
   - **移除旧配置**：`ChannelCredential.MidjourneyMode` 及 service/input/view/后台渠道表单全部移除；`/admin/channels` 不再有 MJ 速度；旧 DB 列保留废弃；`schema.sql` 移除该列、`user_models` 加 `mj_fast_multiplier_bps`；配置导入导出带 `mjFastMultiplier`。
   - **前端**：`AiConfig.mjSpeed`（默认 relax，持久化）；画布节点 `mjSpeed`；`MidjourneyParamsButton` 旁可见 `Relax | Fast ×N` 按钮（仅原生）；预估 hook 传 speed 并显示 `（Fast ×N）`；`createGenerationJob` 查询串带 speed（仅原生由 `midjourneyRequestSpeed` 判定）；任务/记录 `midjourneyMode`；重试沿用原速度、旧记录 relax；刷新恢复回填；结果信息行显示 Fast；后台用户模型定价弹窗新增「MJ Fast 倍率」（1–10、两位小数、保存校验），拖动排序/内联编辑等保存都带该字段。
- **测试**：后端 `midjourney_fast_test.go` 7 个顶层用例（倍率 helper、2 倍/1.5 倍计费、视图/List/Get mode、Fast 动作继承、非法/非原生 speed、prompt 剥离与 body mode 不可信、Fast 预估=扣费）；旧凭据速度 3 个用例删除、HD 用例改为显式 Fast；当前 service 140 / mediapayload 18 / handler 21（含后增大文件上传读取、视频转码等用例）。前端新增 `midjourney-speed.test.ts` 5 例、流程测试 +4 例、预估测试 +1 例、结果 meta Fast；当前 164 pass / 19 文件；tsc 0。
   - **真实验证**：临时 admin/测试账号 + 临时用户模型（基础价 38 点、倍率 2.5、候选 AnyModelX 原生）→ estimate Relax 38 / Fast 95；真实 `speed=fast` V8.2 生图成功：落库 body `mode:"fast"`、job mode=fast、扣 9500 内部单位（95 点）、余额 20000→10500、上游成功。Fast 1 次真实消耗按文档约 **$0.075**（实际以 AnyModelX 账单为准）；临时账号、模型、分组及 1 job/1 流水/1 日志/5 files/5 resources 已按精确 ID 清理，admin 44500/TEST 未变。
   - **未做/边界**：MJ II/旧 midjourney 不支持 Fast；统一倍率 vs 上游按操作差异（U1 同价、Creative 约 1.78 倍）；本次真实 Fast 只验生图，Fast 动作/HD/退款由自动化覆盖未逐项真实消耗；未做浏览器实点 Playwright；旧凭据/旧模型不自动合并、旧记录默认 Relax。

#### P2 — 质量与可维护性

- `proxy_handler.go` 的 MJ 分支已随旧代理拒绝 MJ 请求一并删除；`billing_params.go` 的 `/mj/submit/` 与 `/midjourney/tasks` 图片上下文、prompt 档位解析只服务任务入口（`ParseBillingParams` 目前仅 `Create` 与测试调用）。
- `storeInlineBytes` 错误信息是否会把上游 HTML/敏感内容原样吐给终端用户（目前带片段，长度有限，属排障取舍）。
- `midjourney-actions.ts` 按钮映射的兜底：未知 `customId` 仍可点击、显示 label 或「Midjourney 动作」；`customId` 大小写/`::SOLO` 后缀、`indexAfter` 取第几张的鲁棒性；新增的 `midjourneyButtonSlot` 优先标签、再取 `::N::`，对自定义按钮格式可能分错组，属于启发式取舍。
- 动作失败提示（第二轮已修复）：服务端已把动作回源到源任务渠道，前端不再逐个候选重试；提交阶段被拒（点数不足、用户模型不含源渠道等）直接显示真实错误，不再落成「这个动作暂时没有可用渠道」。快速创作与画布统一为单次动作提交。
- `responseLooksLikeJSON` / `FindResultURLs` 扩展对既有协议测试覆盖是否足够（现有 `image-protocol.test.ts`、`mediapayload` 测试是否都通过）。
- 文档：`CHANGELOG.md` 只保留版本级归纳，`pending-test.mdx` 逐条验收；`todo.mdx` 已记录原生首版未接能力、`REQUIRES_REVIEW` 当前处理、动作价未展示、画布展示限制。
- 构建：`GOPROXY` 默认值仅本地 compose；生产 compose 未强制，若生产环境可达 `proxy.golang.org` 可不设。请确认是否符合部署预期。
- `gofmt -l .` 在当前 Windows 工作区会列出既有 CRLF 文件（行尾导致整文件差异）；本次新增/改写的 Go 文件已 `gofmt` 干净，本次改动逻辑未引入格式问题。审查时不要据此误判。
- 原生协议首版边界：仅文生图/普通垫图 + 动作续作；未接 blend/describe/edit/uploads/video/profiles/batch/webhook/`state` 对账；V9 无续作；`REQUIRES_REVIEW` 按失败退款；旧记录无四宫格、信息行回退日志 prompt；画布不参与分图/四宫格切换。详见第四节。
- 四宫格额外产物使 `result_storage_keys` 从 4 项变 5 项，`generation_jobs` 结果数、画布 `generationJobItems(job)[0]` 依赖单图排在前面；若后续增加新的非展示产物，请统一按 `role` 过滤，不要再假设 items 全是图片。
- 原生动作价回退（未配置 `mj:*`/档位时按基础价）与「Fast 单独建凭据/用户模型」需管理员配置约定，见 P0-5 与待测文档。
- 第七轮已补 handler 级回归（`proxy_authorization_test.go`）：BYOK 写请求授权走真实 `WalletService.Plan` + `Forward`，multipart/JSON 重复 model 走真实 `bufferMultipartBody`/`Forward`；未依赖网络。测试使用 `github.com/glebarez/sqlite` 文件库并在 Cleanup 中关闭连接（Windows 临时文件锁）。
- 跨协议校验在 `Create` 里对 `apiFormat==""` 跳过（凭据不可用/管理员调试）；这是为保留「凭据停用时仍由候选校验报 `ErrUserModelMismatch`」的既有行为与管理员直连调试，若后续收紧需同步调整 `TestBYOKGenerationRequiresUserModelCandidate` 的 disabled-credential/channel 预期。

#### P3 — 风格与规范

- 文案中文、接口在 `services/api/`、页面私有组件未额外拆分；无新增大范围状态。
- 测试命名与项目既有测试风格一致；新测试均用独立内存 SQLite DSN 或纯函数，不依赖 PG 专有语法（`midjourney_action_create_test.go` 只覆盖 Create 事务/计费，未依赖 `::jsonb` 等）。
- `use-config-store.ts` 新增原生协议类型/默认 Base URL/推断例外，并保留原有空行清理；无其它顺手重构。

---

<a id="flow-4"></a>

### 四、已知取舍与限制（不算缺陷，但请确认是否可接受）

1. **MOAI 动作模型取决于分组配置**：MOAI（New API 系）按 `customId` 把动作映射成内部模型做分组校验与计费——`U1–U4 → mj_upscale`、`V1–V4 → mj_variation`、`🔄 → mj_reroll`、`Vary Subtle/Strong → mj_low_variation / mj_high_variation`、`Zoom Out → mj_zoom`、平移 → `mj_pan`、`Vary (Region)/Custom Zoom → mj_modal`、`Animate → mj_video`。当前测试分组只开了 `mj_edits, mj_imagine, mj_reroll, mj_upscale, mj_variation`；因此 Vary/ Zoom / Pan 等按钮点了会报 `Model mj_xxx is not configured for group ...`（可在 MOAI 分组补模型后使用）。`mj_edits` 属于 `/mj/submit/edits`，当前按钮用不到。我们请求体只发 `taskId/customId`，不传 `model`。
2. **平台动作定价**：MJ II 仍按用户模型「源任务档位价」统一收费（MOAI 侧 upscale 通常比 imagine 便宜）；原生协议已支持按操作 `mj:*` 单独定价，未配置时按档位/基础价回退。若 MJ II 也要按动作拆分价格，需要后续扩展。
3. **UI 暂不支持的动作**：Vary (Region)、Custom Zoom（需 `/mj/submit/modal` 二次提交蒙版/参数）、Animate（视频结果）已置灰；即使 MOAI 分组开放 `mj_modal`/`mj_video` 也暂时点不了，待后续实现。`Vary (Subtle/Strong)`、Zoom Out、Pan 在 UI 未禁用，但受第 1 条模型配置限制。原生协议动作按钮只展示上游返回且 `operation` 可归一的按钮。
4. **源任务依赖 `upstream_task_id`**：动作回源要求源任务行存在且记录到 `upstream_task_id`；历史/异常数据缺该字段时动作会返回「找不到对应的 Midjourney 任务」。
5. **输入参数映射是启发式**：`--ar` 超宽/超长→2K、`--hd`→2K|high、`--q`→low/medium/high/max 是本地约定，非上游价格表；阈值、档位 key 需与管理员 `price_tiers` 配置匹配。
6. **旧非任务日志的接口路径无法回填**：`ai_call_logs` 里更早的、没有对应 `generation_jobs` 的记录（本地约 24 条 image / 5 条 video）`api_path` 为空，详情显示 `—`；文件任务日志（`file_generation_log_service.go`）也未带路径。
7. **兑换码复制只覆盖当前页**：表头全选仅当前页；跨页复制未实现（可把每页条数调到 200 或生成后用「复制全部」）。
8. **BYOK 余额不足不回退平台点数**（既有规则，本次只在文档中明确）：绑定 MOAI 且渠道命中 BYOK 匹配后整单走 MOAI 余额，余额不足任务失败、不扣平台点数；要用平台点数需解绑或调整匹配。
9. **旧代理入口不再接受 Midjourney II 请求**（第一轮复核后）：`/api/ai-proxy` 命中 `/mj/` 路径直接返回 400「Midjourney II 请求请通过生成任务提交」；旧代理只保留文本 SSE 等既有用途。若存在依赖旧代理访问 `/mj/` 的外部客户端/插件，需同步改用 `/api/generation/jobs`。
10. **Midjourney II 费用预估（已补齐）**：新增后端 `POST /api/generation/estimate`，按提示词 `--ar/--hd/--q` 推导档位并复用扣点同一套候选校验/档位价（`CreditService.QuoteForGeneration`，只算不扣、不建任务）；快速创作与画布节点面板均显示后端预估价（`≈ N 点`），BYOK 显示「使用 MOAI 余额」，加载中/失败兜底「按实际参数计费」。非 MJ 协议仍沿用原前端预估。
11. **画布节点失败后的「重试」语义（已补齐）**：节点元数据保存 `mjAction`，`handleRetryNode` 命中 `midjourneyActionRetry` 时按原动作（`taskId`/`customId`）重新提交；普通图片、换图/裁剪、普通生成/重试会清除该来源。
12. **画布图片参数弹层（已补齐）**：选中 MJ II 时收起清晰度/质量/尺寸/数量，改为「MJ 参数」按钮（与快速创作共用组件）；画布一次生成固定 1 个节点/任务；预估价走统一预估接口。
13. **任务生命周期仍是两套实现（技术债）**：快速创作与画布各自维护提交/停止/取消终态/恢复/重试逻辑。第四轮已把取消终态、操作版本、旧结果丢弃等语义对齐，但后续同类改动容易只修一边；已记入 `todo.mdx` 评估抽公共逻辑。
14. **原生协议首版范围**：AnyModelX 只接入 `/v1/midjourney/tasks` 文生图/普通垫图与 `/actions` 续作；blend、describe、edit/蒙版、uploads、video、profiles、batch、`/seed`、`/refresh`、`/videos`、Webhook 与 `state` 对账均未接入。`/v1/midjourney/canvas/*` 也未接。
15. **V9 无续作**：AnyModelX 文档明确 V9 只支持标准生图/普通垫图，不支持 `--hd`/`--q`/个性化与付费续作；V9 的 `actions` 为空，因此结果下面不会出现 U/V/Creative 等按钮（已用用户真实 V9 任务核对：响应 `actions: []`）。需要动作请用默认 V8.2 / V8.1 / Niji 8。
16. **`REQUIRES_REVIEW` 按失败退款**：当前处理是停止轮询、保留 `upstream_task_id`、任务失败并退款、不自动重发，前端重试按钮直接提示不要重复提交；第七轮后错误文案带任务号、任务视图返回 `reviewTaskId`，用户可拿任务号联系管理员；未实现人工核对/补结算状态。若上游实际已出图但要求人工核对，退款后不会补扣/交付，需要管理员线下处理。风险与取舍需产品确认。
17. **原生动作价未配置会少收**：原生 HD 应为标准价 2 倍、U1 约 $0.01、Creative/Subtle $0.045/$0.08；若管理员只设基础价、既不配档位也不配「Midjourney 原生动作价」，HD/U1 等都会按基础价扣。这是沿用既有档位回退逻辑；待测文档已要求管理员配置，是否改为原生协议强制配置/阻止无价提交需确认。
18. **Fast 与 Relax 定价（已改为用户切换）**：不再用两把凭据/两个用户模型。原生 MJ 由请求 `speed=relax|fast` 选择速度；Fast 价格 = 现有 Relax 价格（基础价/档位/HD/动作价/按秒）× 用户模型 `mj_fast_multiplier_bps/10000`（默认 2.00，范围 1.00–10.00，向上取整）；动作继承源任务速度；BYOK 不扣平台点但仍传 Fast。MJ II/旧 midjourney 第一版不开放；旧记录无 mode 按 Relax；旧的 `channel_credentials.midjourney_mode` 列保留但废弃。统一倍率与上游按操作差异不同（U1 Fast 同价、Creative 约 1.78 倍），属于用户确认的简化。
19. **旧记录展示限制**：本次之前生成的 MJ 任务没有四宫格原图（`role=grid`）也没有逐条最终提示词；旧记录只能分图展示（无四宫格切换），信息行回退用该条日志当前 prompt 解析（同一条旧日志换过多个 prompt 时旧条目可能显示最新 prompt）。新记录两者都逐条保存。
20. **画布不参与分图/四宫格动作拆分**：画布一个 MJ 任务仍只落一个图片节点，节点展示首图 `generationJobItems(job)[0]` + 全部动作按钮；U1–U4 在节点工具栏都可用，但没有按图拆分、四宫格切换或一任务拆四个节点。快速创作已支持。已记入 `todo.mdx`。
21. **模型列表拉取**：统一走 OpenAI 兼容 `/v1/models`；直连 Google Gemini 原生接口时会回退 `/v1beta/models`。MOAI 上的原生测试密钥 `/v1/models` 返回空（该地址 `/v1/midjourney/tasks` 也报 Invalid URL，并非 AnyModelX 原生端点）；MOAI 仍应使用 `Midjourney II` 协议。
22. **BYOK 代理写请求授权（第七轮已补）**：`/api/ai-proxy` 命中 BYOK 后，非 GET/HEAD 写请求同样校验 `um`/用户模型/候选/模型可识别，失败 403、不进入转发；GET/HEAD 跳过；管理员不选用户模型的渠道调试例外保留。若某个外部写接口不传 `um`（正常页面路径都会传），会由原先放行变为 403，需要确认是否有此类调用方。
23. **跨协议目标校验（第七轮已补）**：生成任务按「渠道协议 ↔ 目标接口」强校验；`apiFormat==""`（凭据不可用/管理员未选用户模型的调试）跳过校验，普通用户仍会在候选校验被拒。若存在 OpenAI 协议密钥访问自定义 MJ/Gemini 网关的旧用法，会被拒绝，需要改用对应协议渠道；无协议标识的纯管理员直连不受影响。
24. **JSON 重复/跨路径计费字段与非法 JSON（第八轮 + 用户确认后收紧）**：`ValidateBillingJSON(raw, apiFormat)` 对 `model` 之外的 `seconds`/`duration`/`durationSeconds`/`size`/`resolution`/`vquality`/`quality`、`parameters.*`、Gemini `generationConfig.imageConfig.imageSize` 做路径级重复 key 校验；**跨路径**上，顶层与 `parameters` 的分辨率/尺寸组、quality 组取值不一致也拒绝，Gemini 的 `imageSize` 与其它分辨率字段不一致也拒绝（`null`/空串视为未设置；同值/等价接受）；**非法 JSON**（语法错误、截断、尾部逗号、尾部多余内容）返回 `ErrBillingJSONSyntax`，不再回退 1 秒或继续转发。**仍保持宽松**：非计费路径/数组内同名 key（如 `options.size`、`seed`）不参与；合法非对象 JSON（数组/标量）与空请求体沿用原行为；跨字段组合（如 `size` 与 `quality` 同时给出不同语义值）属于正常候选取最高价；顶层与 `parameters` 之外的其它未知重复 key 不作通用拒绝。
25. **操作 `customId`/标签兼容性（第七、八轮）**：原生动作必须能由 `customId`（优先）或标签识别出标准 operation；`NativeOperationFromCustomID` 只解析动作段（`MJ::JOB::<action>::...`/`MJ::<action>::...`），随机 taskId 中出现 `upsample`/`creative` 等词不会误判。第八轮真实 V8.2 探测验证了 U1–U4/V1–V4/重抽格式（`MJ::JOB::<op>::N::task_<id>::amx1_N`），均与解析一致；本次 U1 单图只返回重抽，**Creative/Subtle、Pan、Zoom 的真实格式尚未出现**。已覆盖标准 Midjourney `upsample_v7_2x_subtle/creative`、`upsample_v6_2x_subtle`、`upscale_hd` 等高级放大命名（文档依据，非 AnyModelX 实测）；未知 customId+未知标签仍会丢弃按钮（不会错价）。
26. **速度读取失败（已随 Fast 改造废弃）**：原 `credentialMidjourneyMode` 已随渠道密钥速度字段移除；现在速度来自请求 `speed`（非法值 400/`ErrJobInvalid`），不存在「读密钥速度失败降级」路径。旧的 P2-6 读取失败用例与实现已删除，改由 `speed` 校验与 Fast 测试覆盖。

---

<a id="flow-5"></a>

### 五、验证状态（我这边已做的）

**静态检查 / 单测**

- `go build ./...`、`go vet ./...` 通过；`go test ./... -count=1` 全部通过（**当前** `internal/service` 140 个顶层用例、`internal/mediapayload` 18 个、`internal/handler` 21 个；下方各轮数字是历史快照）。
- `cd web; .\node_modules\.bin\tsc.cmd --noEmit` 0 错误；`npx --yes bun test` **166 pass / 0 fail**（20 个文件；含 `midjourney-action-flow.test.ts` 50 个、`midjourney-actions.test.ts` 16 个、`midjourney-params.test.ts` 3 个、`midjourney-speed.test.ts` 5 个、`video-normalize-preview.test.ts` 2 个、`image-protocol.test.ts` 27 个）。第五轮另复跑前端时序、Go 计费对账及独立 Chrome 模拟断网恢复，见 [缺陷记录第十一节](review-bug.md#bug-flow-11)。
- 格式：本次新增/改写的 Go 文件 `gofmt` 干净；`gofmt -l .` 仍会列出 36 个既有 CRLF 文件（见 P2 说明）。

**自动化/真实环境验证（本轮及之前）**

- 本机 `docker compose -f .\docker-compose.local.yml up -d --build` 成功，server 健康检查 200、`/`、`/create`、`/canvas`、`/admin/ai-logs`、`/admin/redeem-codes` 等页面 200。
- 请求失败/绕过路径验证：admin 凭据提交不存在 `taskId` 的 MJ 动作 → HTTP 400「找不到对应的 Midjourney 任务」，无任务、无流水、无上游调用。
- 第一轮复核修复后真实验证：admin 向 `/api/ai-proxy` 提交 `/mj/submit/action` → 400「Midjourney II 请求请通过生成任务提交」；admin 用既有源任务向 `/api/generation/jobs` 提交带 `model:"cheap-image"` 的动作 → 400「动作请求的模型与源任务不一致」；两次均无新任务/扣点/上游调用。评审 overlay 复现：P1-1 在 `Create` 被拒、P1-2 返回 400 且 `upstream_calls=0 / balance=1000`；P2-1 用同款 Node VM 模拟卸载验证（卸载 → 保留 `jobId` 等待且不调用取消；主动停止/取消单条 → 取消后台并落失败）。
- 第二轮复核修复后：`web/tests/midjourney-action-flow.test.ts` 用源码标记截取真实 `generate` / `runMjAction` / `retryImageItem` / `refreshImageItem` / `handleMjAction` 等函数并注入最小依赖，覆盖：MJ II count=4 只提交 1 个任务（普通协议仍 4 个）、动作失败重试仍为原动作且不调普通生图（2 候选只尝试 1 次、真实错误「点数不足」）、等待超时保留 `jobId` 等待、动作多图落地与 byok 校正、刷新恢复补齐多图并去重、切页不取消/取消单条才取消、画布并发连点只建 1 个任务、画布提交失败恢复原状态。全部通过。
- 第三轮复核修复后：同一流程测试新增 7 个用例并全部通过——协议未缓存（`effectiveCount=4`、候选返回 `midjourney_ii`）只提交 1 个任务；取消接口返回 `succeeded` 时展示成功结果、返回 `failed` 时展示真实错误、请求异常时保留 `jobId` 等待恢复，且取消请求严格只发一次；模拟刷新（内存锁清空）后历史同源 waiting 动作阻止新动作；画布提交中停止（jobId 迟到）只补取消且不写回节点；画布已提交任务停止且取消返回 `succeeded` 时恢复结果。
- 发版前补齐后：Go `go test ./...` 全通过（新增 `TestEstimateMidjourneyImage`：档位 `--hd`=5 / `--ar 21:9`=3 / 无参数=1 / `--q 0.25`=1，预估不扣点、不建任务、无消费流水，候选不匹配 403、管理员渠道模式 0）；本地 HTTP smoke：`POST /api/generation/estimate` 用本地 `mj_imagine` 返回 `points=32`、错误模型 403、未登录 401；浏览器快速创作选 `mj_imagine` 显示 `≈ 32 点`、数量隐藏、「MJ 参数」按钮存在；画布动作失败重试路由由 `midjourneyActionRetry` 纯函数测试 + 画布 VM 用例（失败保留 `mjAction`、重试按原动作、成功清除）覆盖。
- 第四轮修复后：`canvas-generation-plan.test.ts` 覆盖「首次候选查询失败 → reject、不按 count=4 回退；恢复后复用候选固定 1 个任务」；`midjourney-estimate.test.ts` 覆盖系统提示词/画布上游文本/两者叠加时预估提示词与 `buildMidjourneyIIRequest` 请求体逐字一致、真实 hook 发送给预估接口的 prompt 自动带系统提示词；画布 VM 新增 5 个用例覆盖旧取消覆盖新动作/替换图、取消 failed/running/异常；全部通过；重建后快速创作页面 smoke 仍显示 `≈ 32 点`、数量隐藏、「MJ 参数」按钮，`/create`、`/canvas`、`/api/health` 200。
- 真实 MOAI 记录（修复 `text/plain` JSON 后）：`23:38:05` imagine 成功、`23:41:32` U1 动作成功（请求体仅 `taskId/customId`，服务端按 `mj_upscale` 路由）；此前 `23:34:26` 因分组缺 `mj_upscale` 失败并已退点。核对源任务 `mj.taskId` 与 `upstream_task_id` 一致、`request_params_json.prompt` 存在。
- Mock MJ 端到端（此前）：文生图 `--ar 21:9 --hd` 扣 5 点（2K|high）、U1 按源档位扣 5、V1、提交失败退款、轮询失败退款、`text/plain` JSON、`base64Array` 参考图、画布节点 U1 写回与悬停说明/禁用态；本轮改动后以单测覆盖了相同的计费与回源路径（Mock 联调环境已清理，脚本不在仓库内）。
- 调用日志接口路径：启动迁移后确认 `ai_call_logs.api_path` 存在；历史任务日志回退显示 `/mj/submit/imagine`、`/mj/submit/action`；按路径搜索 `/mj/submit/action` 返回 2 条；用临时账号上报文本日志验证写入 `apiPath=/v1beta/models/...:streamGenerateContent` 后清理；浏览器打开 `/admin/ai-logs` 详情确认「API接口路径」显示。
- 兑换码：浏览器勾选 1 行 → 复制 `JXCB-7UDG-EKTA`、提示「已复制 1 张」；表头全选 → 复制全部行；未选中按钮禁用。
- 测试数据：临时账号/日志/任务均已清理；只读查看了 admin 数据，未用 admin 做写类/销毁型验证。
- **原生协议与结果体验补齐（本轮）**：
  - 后端：`midjourney_native_*` 单测/真实 SQL 创建/`httptest` 端到端全部通过；覆盖原生请求体规范化与 speed 注入、HD 2 倍/V9 标准价、动作 operation 计价、伪造按钮/跨协议源拒绝、`REQUIRES_REVIEW` 停止退款、四宫格 `role=grid` 5 产物、恢复按钮保留、模型拉取统一。
  - 前端：`midjourney-actions.test.ts` 16 例、`midjourney-params.test.ts` 3 例、`midjourney-action-flow.test.ts` 46 例、`image-protocol.test.ts` 26 例全部通过；新增覆盖按图拆动作、旧记录补分组、四宫格折叠、结果信息行、版本参数、原生请求/动作、MJ 多图落地与 `requestMeta`。
  - 真实上游只读验证：用本地已配置的 AnyModelX/MJ II 密钥调用「拉取模型」接口，分别返回 49（含 `midjourney`）与 5 个模型；未做真实 V8.2 动作生图；用户已有的 V9 任务记录（`65db111de65f91c5e457103c` 等）证明 V9 `actions: []`、无按钮。
  - 浏览器验收（专用测试账号 + 合成日志，验收后已按精确 ID 清理）：分图第 1 张 `U1|V1|重新生成`、第 2 张 `U2|V2|重新生成`；四宫格模式 `U1 U2 U3 U4|重新生成|V1 V2 V3 V4`；旧记录自动拆分且无四宫格开关；结果信息行新记录 `Midjourney · V8.2 · 9:16 · HD`、旧记录 `Midjourney · V8.2 · 9:16`；快速创作预估仍显示 `≈ 32 点`；`/create`、`/canvas` 均 200。
  - 第八轮已补真实 AnyModelX V8.2 探测（2 生图、2 U1、1 V1，均成功；见 [缺陷记录第十五节](review-bug.md#bug-flow-15)）；仍未做：Creative/Subtle、Pan、Zoom 高级按钮响应与扣费、真实 `REQUIRES_REVIEW` 复现、真实四宫格转存（当前用 mock 上游验证 `gridImageUrl` 与 `role=grid`）。
- **第七轮外部复核修复（4 P1 / 2 P2）**：
  - 后端：`go test ./internal/mediapayload ./internal/service ./internal/handler -count=1` 全通过；新增 `proxy_authorization_test.go`（真实内存 SQLite + BYOK `Plan` + `Forward`：缺 um / 无效 um / 停用渠道模型 → 403；multipart/JSON 重复 model → 400；buffer 单测）、`generation_protocol_target_test.go`（12 个跨协议拒绝 + 3 个匹配通过）、`billing_adversarial_test.go` 补 JSON 重复 model 与 `ExtractJSONModelStrict`、`midjourney_native_test.go` 补 operation 冲突/标签兜底、`midjourney_native_create_test.go` 补速度读取失败与 operation 冲突动作、`generation_byok_authorization_test.go` 补 `AuthorizeGenerationWrite` 12 场景、`midjourney_native_execution_test.go` 补 `reviewTaskId`。
  - 前端：`image-protocol.test.ts` 新增 `reviewTaskId` 兜底用例；`tsc` 0 错误；`bun test` 154 pass / 18 文件。
  - 未做真实网络复验：BYOK/跨协议/重复字段的拒绝均在内存 SQLite + 真实 handler/service 调用中验证，未访问真实 MOAI/AnyModelX；真实上游回归仍按第十三、十四节待办。
- **第八轮外部复核修复（1 P1 + 真实 V8.2 探测）**：
  - 后端：`ValidateBillingJSON` 路径级重复校验 + 代理/任务调用点；新增/扩展 `TestBillingRejectsDuplicateJSONBillingFields`（17 场景）、`TestBillingAcceptsEqualDuplicateJSONBillingFields`（5 场景）、`TestValidateBillingJSONIgnoresUnrelatedNestedKeysAndArrays`、`TestCreateRejectsDuplicateJSONBillingFields`、`TestProxyForwardRejectsDuplicateBillingFields`；新增真实 V8.2 按钮格式用例与 HD customId 变体用例。`go test ./... -count=1` 通过（当前 service 128 / mediapayload 18 / handler 17）。
  - 真实 AnyModelX V8.2 探测（2026-12-22，临时账号，5 次任务全部成功）：1:1 生图（9 按钮）、U1（仅重抽 1 按钮）、V1（9 按钮）、9:16 生图（9 按钮）、9:16 U1（仅重抽 1 按钮）；原始 `actions` 与解析数量全部一致。**未返回 Creative/Subtle、Pan、Zoom**，高级按钮真实格式仍待后续响应。
  - 清理：临时账号及其 5 job、5 流水、5 日志、17 files、17 resources 已按 user_id 精确删除并核对为 0；admin 余额仍 44500、TEST 账号未动。AnyModelX 侧 5 次调用按文档单价估算约 $0.155，实际以账单为准。
  - 前端本轮无改动：`tsc --noEmit` 0；`bun test` 154 pass / 18 文件。
  - 未做：真实 Creative/Subtle/Pan/Zoom 响应、真实 BYOK 转发、真实 `REQUIRES_REVIEW`。
- **用户确认后的边界收紧（2026-12-22）**：
  - 后端：`ValidateBillingJSON(raw, apiFormat)` 增加跨路径冲突检查（顶层 vs parameters 的 size/resolution/vquality、quality；Gemini imageSize vs 其它分辨率字段）与非法 JSON 拒绝（`ErrBillingJSONSyntax`）。新增 `TestBillingRejectsCrossPathBillingConflicts`（8 场景）、`TestBillingAcceptsEquivalentOrUnsetCrossPathBillingFields`（8 场景）、`TestCreateRejectsMalformedBillingJSON`（3 场景）、handler `TestProxyForwardRejectsCrossPathAndMalformedBillingJSON`（5 场景）；`TestValidateBillingJSONIgnoresUnrelatedNestedKeysAndArrays` 增加 5 个非法 JSON 与 4 个合法非对象用例；`TestParseBillingParamsInvalidBodyFallsBack` 拆为 `EmptyOrNonObjectBody` 与 `RejectsMalformedJSON`。`go test ./... -count=1` 全通过（当前 service 132 / mediapayload 18 / handler 18）。
  - 前端本轮无改动：`tsc --noEmit` 0；`bun test` 154 pass / 18 文件。
  - 本地 Docker 已重新构建；`/api/health`、`/create`、`/canvas` 均 200；`git diff --check` 通过。
  - 仍未关闭：真实 AnyModelX Creative/Subtle/Pan/Zoom 响应格式；真实 BYOK 转发与 `REQUIRES_REVIEW`。
- **用户新需求：MJ Fast 用户切换 + 用户模型倍率（2026-12-22）**：
  - 后端：`mj_fast_multiplier_bps` 字段/校验/导出导入；Fast 计费（Relax 价 ×倍率、ceil、1.5/2 倍、默认/封顶）；任务 `midjourney_mode` + 视图；Create/Estimate `speed`；动作继承；prompt speed flags 剥离与 body mode 不可信；删除渠道密钥速度字段与 3 个旧用例。`go test ./... -count=1` 全通过（当前 service 140 / mediapayload 18 / handler 21）。
  - 前端：Fast 切换按钮、预估联动、请求 speed、重试/刷新/画布节点继承、结果信息行 Fast、后台用户模型倍率输入、密钥页移除 MJ 速度；新增 5 个纯函数/请求用例 + 4 个流程用例 + 1 个预估用例；`tsc --noEmit` 0；`bun test` 166 pass / 20 文件。
  - 真实探测：临时 admin 账号 + 临时用户模型（38 点、2.5 倍）→ estimate Relax 38 / Fast 95；真实 `speed=fast` V8.2 生图成功，落库 body mode fast、扣 9500（95 点）、上游成功。新增 AnyModelX 消耗 1 次，按文档约 $0.075（实际以账单为准）；临时账号/分组/模型/job/流水/日志/files/resources 已按精确 ID 清理；admin 44500 与 TEST 未动。
  - 本地 Docker 已重建，`/api/health`、`/create`、`/canvas`、`/admin/channels`、`/admin/user-models` 均 200。
  - 未做：MJ II/旧 midjourney Fast；真实 Fast 动作/HD/退款（自动化覆盖）；浏览器实点 Playwright。
- **画布大文件上传卡在「服务器处理中」（2026-12-22，已修复）**：
  - 根因：Next 16 rewrite 默认 `proxyClientMaxBodySize=10MB`，16.1MB 视频在 `/go-api/storage/files` 被截断并告警，Go 一直等不到完整正文；且 Go 上传入口拿参考图 15MB 上限去 `LimitReader` 所有类型上传，会把 16MB 视频截成 15MB。
  - 修复：Next `experimental.proxyClientMaxBodySize: "512mb"`；Go `MaxUploadBytes=500MB` 通用上限（参考图仍 15MB），`readUploadContent` 多读 1 字节判超限；新增 `storage_handler_test.go` 3 例（16MB 完整读取、超限、读错误）。
  - 实测：同一份 `testvideo.mp4`（16,903,891 字节）经 Next 端口 3380 上传 HTTP 200；DB bytes=16,903,891、下载 SHA-256 一致（`EB7307…D8C2`）；耗时 28.32s（DB 0.76s，其余为同步 WebDAV）；App 不再出现 10MB 告警。临时普通账号/文件/素材已按 user_id 清除，admin 44500 与 TEST 未动；无 AnyModelX 消耗。
  - 未做：未把 WebDAV 同步改为异步；>500MB 超限仅单测覆盖，未真实上传超大文件。

- **iOS HEVC 视频预览黑屏：上传自动转 H.264（2026-12-22，已实现）**：
  - 根因：`testvideo.mp4` 是 HEVC/hvc1（不是 H.264）；Chrome 返回 `canPlayType(hvc1)=""`，不触发 error 但 `videoWidth=0`，音频/时间正常所以黑屏。原文件第 2 秒帧正常；同 Chrome 播 H.264 正常。
  - 后端：`video_codec.go` 解析 MP4 `stsd`（avc1/avc3 + mp4a/无音轨才原样保留）；`video_normalize.go` 用镜像内 ffmpeg 把 HEVC/其他视频转 H.264/AAC（veryfast CRF20/yuv420p/High/faststart，超时 3 分钟，失败回退原文件标 Unsupported）；原文件存 `original:<key>`（仅 user_files）；上传响应/资源 metadata 带 originalStorageKey/originalBytes/originalMimeType/videoCodec/sourceVideoCodec/transcoded/videoUnsupported；`server/Dockerfile` 改 `alpine:3.21.3` + ffmpeg。
  - 前端：视频上传后用服务端规范化 URL（不用本地 HEVC Blob）并从规范化文件读尺寸；节点保存原文件信息，下载优先原视频；旧/失败视频用 `videoWidth===0 && readyState>=2` 显示“当前浏览器无法解码此视频”提示，不再纯黑；快速创作视频参考 MIME 用规范化后的 video/mp4。
  - 实测：同一 16.9MB HEVC 经 Next 上传 HTTP 200、**4.22s**（原 28.32s）；canonical 2,188,989 字节 H.264 High/yuv420p/AAC 590×902；原文件 16,903,891 字节另存且下载 SHA-256 一致；Chrome 无头截图正常出图。临时账号/2 files/1 resource 已清理，admin/TEST 未动；无 AnyModelX 消耗。
  - 测试：service 新增 4 例（MP4 编码解析、H.264 保留、失败回退、真实 HEVC 转码），web 新增 2 例（元数据、HEVC 判定）；当前 service 140 / mediapayload 18 / handler 21，web 166 pass / 20 文件，tsc 0。
  - 边界：旧 HEVC 节点不自动迁移，需点“替换视频”重传；参考缩略图等其它 `<video>` 未逐一加提示；同步转码受 3 分钟超时限制；编码判断只看 stsd sample entry，未做 HDR/10-bit 深检，异常由 `videoWidth=0` 提示兜底；未做浏览器实点整个画布上传流程的自动化。


---

<a id="flow-6"></a>

### 六、给审查者的建议提问

1. `Create` 的动作回源覆盖（credential / model / targetURL）后，候选校验、用户模型价、BYOK 路由、管理员分支是否还存在绕过或越权？`TaskID` 只按当前用户 + `kind=image` 查是否足够（是否还需限定 `source.Model` / `source.TargetURL` 属于 MJ II）？
2. `isMidjourneyActionURL` 仅按路径判断是否有误伤/绕过？前缀保留的重写是否可能构造出非预期 host 或路径？
3. `--ar` / `--hd` / `--q` 的解析是否存在少扣/多扣边界？`--q` 非法值、重复参数、`--ar` 畸形比例、大小写/等号形式是否都符合预期？
4. `responseLooksLikeJSON` 与 `isMidjourneyEnvelope` / `midjourneyErrorText` 是否会影响其它协议的错误识别/重试？`FindResultURLs` 的数组扩展会不会多提取 URL？
5. `MODAL` 判失败退款、`Animate` 禁用、动作按钮只支持图片结果，这几条边界是否可接受？直接调 API 触发 MODAL 任务会立即失败退款，是否符合预期？
6. `ai_call_logs` 的 `LEFT JOIN generation_jobs` 回退与关键词搜索是否会拖慢列表或影响分页计数？旧表补列在 PostgreSQL 大表上的锁/耗时是否可接受（当前行数很小）？
7. 第二轮已修：动作提交收敛为单次（服务端固定回源渠道/模型）、提交前失败直接展示真实错误。是否还需要按错误类型（点数不足 / 模型不含源渠道 / 绑定失效）做更细的引导？
8. 兑换码「复制所选」只选当前页是否满足需求；是否需要跨页全选/按筛选全部复制？
9. 动作模型固定为源模型后：请求体带不同 `model` 一律拒绝、便宜用户模型在候选校验处被拒——是否还有「同密钥下多个用户模型都能匹配源模型」的价差空间（那应视为管理员定价配置）？
10. 旧代理整体拒绝 `/mj/` 是否影响任何既有调用方（旧客户端、插件、管理员调试）；`IsMidjourneyEndpointURL` 覆盖路径（submit/task/fetch、大小写、编码）是否足够？
11. `planInterruptedImageItem` 是否完整覆盖 `runSlot`/`runMjAction`/取消单条/停止全部/切页恢复；画布动作路径是否也有同类「切页误取消」风险（当前画布 `handleMjAction` 走既有 `startGenerationRequest` 与卸载清理逻辑，未改动）？
12. 原生动作只校验「源任务按钮里有这个 customId」和「operation 受支持」，不校验客户端自报 operation/价格；`operation` 完全信上游。若上游按钮 operation 与收费不符，平台会跟着错价——是否需要平台侧按 customId 规则二次校验（如 `upsample`/`variation`/`upscale_hd` 的前缀）？
13. 原生动作地址由源任务 `target_url` + `upstream_task_id` 推导；如果源任务在 AnyModelX 侧已过期/被删，或用户在不同 AnyModelX 账号间切换（源任务属于旧 Key），返回的上游错误是否会正确展示并退款？
14. 原生动作价回退：未配置 `mj:*` 时 HD/U1 等退回基础价，是否接受？是否需要在创建任务时对「原生 + 需要档位但没配」直接报配置错误，避免先少收再补？
15. `REQUIRES_REVIEW` 按失败退款是否可接受？是否应保留为「待确认」状态、允许管理员人工核对后补成功/退款，而不是立即退款？前端目前只阻止重试，不提供人工处理入口。
16. 分图/四宫格/按图动作是纯前端展示层拆分，服务端只多存一张 `role=grid`；旧记录靠按钮序号 + 后续图片条目启发式补分组。是否接受这种展示层启发式，还是应在服务端结果里直接持久化 `slot/total`（新记录已有，旧记录无法回溯）？
17. 画布不参与分图/四宫格切换，是否需要在下一轮把画布也补齐（四宫格节点或一任务拆四个节点）？
18. BYOK 代理写请求现在必须带有效 `um`；管理员不选用户模型的渠道调试与 GET/HEAD 查询跳过校验。是否存在不传 `um` 的合法写接口（尤其是非图片/文本的 POST）会被误伤？是否要对「模型不可识别」的 BYOK 写请求直接 403（当前是）？
19. 跨协议校验把 `apiFormat==""` 放行；普通用户仍由候选校验兜底、管理员可直连调试。是否需要进一步对管理员未选用户模型的目标也按 URL 推断协议并拒绝 MJ/Gemini 专用地址？
20. ~~第七轮只收紧 JSON 重复 `model`；跨路径 `size`/`quality` 不同值取最高；非法 JSON 宽松回退~~ **用户已确认并落地**：路径级重复、跨路径计费字段冲突、Gemini `imageSize` 与分辨率字段冲突、非法 JSON 均拒绝；非计费重复 key 保持宽松（避免误伤上游扩展字段）。
21. 真实 V8.2 探测中 U1 单图只返回「重新生成」，未出现 Creative/Subtle/Pan/Zoom；是否需要在之后某次真实响应出现这些按钮时再补一轮格式核对（或由用户用测试 Key 触发并保留日志）？
22. 用户已确认可以真实消耗，后续每次探测结束后报告真实调用次数与估算金额；目前用的是已配置的 AnyModelX 管理凭据（仅临时账号使用，已发生 5 次真实调用，按文档估算约 $0.155，实际以 AnyModelX 账单为准）。

---

<a id="flow-7"></a>

### 七、审后待办 / 需要用户拍板

- [x] 原生协议动作计费已拆成 `mj:*` 操作价/档位（MJ II 仍统一按源任务档位；是否给 MJ II 也拆需确认）。
- [ ] 是否实现 `Vary (Region)` / `Custom Zoom` 的 modal 蒙版流程，以及 `Animate` 的视频结果处理。
- [ ] 是否按 MOAI `/v1/models` 自动置灰当前分组未开放的动作按钮并提示去分组补模型。
- [ ] 兑换码是否要「复制当前筛选全部（跨页）」。
- [x] 动作回源后前端已展示真实失败原因（第三轮修复）。
- [ ] 真实 AnyModelX 验收：用测试 Key 跑 V8.2 生图 → U1 → Creative/Subtle，确认按钮、四宫格、扣费与结果信息行；跑 V9 确认无按钮。当前只验证了 mock 链路与既有 V9 记录。
- [ ] 当前原生用户模型「Midjourney」基础价 3800、`price_tiers` 为空：需配置「Midjourney 原生动作价」/档位，否则 U1、HD、Creative 都按 38 点扣；是否改为强制配置？
- [ ] `REQUIRES_REVIEW` 是否保持“失败+退款+保留任务号”，还是新增待确认状态/管理员人工核对入口。
- [x] 第七轮外部复核 4 个 P1（BYOK 代理授权、multipart 重复 model、跨协议 URL、REQUIRES_REVIEW 任务号）与 2 个 P2（operation 二次校验、速度读取失败）已修复；另额外收紧 JSON 重复 model。
- [x] 第八轮复核 P1（JSON 重复计费字段：seconds/duration/size/resolution/vquality/quality、parameters.*、Gemini imageSize）已修复并补回归；真实 V8.2 探测验证 U1–U4/V1–V4/重抽格式，5 次响应原始 actions 与解析数量一致。
- [x] 用户确认后收紧：跨路径同义计费字段冲突（顶层 vs parameters、Gemini imageSize vs 分辨率字段）与非法 JSON 语法/尾部垃圾均直接拒绝；非计费重复 key 保持宽松；补 service/Create/handler 回归。
- [ ] 真实 V8.2 的 Creative/Subtle、Pan、Zoom 高级按钮仍未被本次探测返回；需在出现这些按钮的真实响应中核对 customId/标签能否被 `NativeOperationForButton` 识别，必要时补映射；HD 变体映射目前依据标准 Midjourney 文档。
- [ ] 画布是否也支持分图/四宫格（当前仅快速创作）。
- [x] 用户已确认 MJ Fast 方案：原生 AnyModelX 用户切换、不再用渠道密钥 MJ 速度、用户模型 Fast 倍率（默认 2.00、1.00–10.00、全部 Relax 价统一 ×倍率）、动作继承源速度、旧配置手动合并、旧记录默认 Relax；已实现并真实 Fast 探测（见 [缺陷记录第十七节](review-bug.md#bug-flow-17)）。
- [ ] v0.22.0 发版（提交、tag、推分支、推镜像）等待用户授权；目前改动未提交。

---

<a id="flow-8"></a>

### 八、外部复核记录

| 轮次 | 日期 | 评审结论 | 发现 | 处理 |
|---|---|---|---|---|
| 第一轮 | 2026-12-17 | 需要修改 | P1-1 动作请求体伪造 `model` 仍按便宜模型扣费；P1-2 旧代理 `/api/ai-proxy` 绕过源任务归属与源档位校验；P2-1 快速创作动作切页误取消后台任务 | 已全部修复并复验，详见 `review-bug.md`：动作计费模型固定为源模型（请求体带不同 model 直接拒绝、便宜用户模型候选校验不通过）；旧代理拒绝全部 `/mj/` 请求并清理不可达 MJ 分支；`runMjAction` 复用「主动停止 vs 切页卸载」判定 |
| 第二轮 | 2026-12-17 | 需要修改 | P1-1 MJ II 下隐藏数量仍生效（一次点击建 4 个任务）；P1-2 动作失败重试退化成普通生图；P1-3 画布连点动作重复建任务；P2-1 画布提交失败卡 loading；P2-2 等待超时误判失败；P2-3 多图恢复只剩第一张；P2-4 MJ II 预估费用与后端档位不一致；P2-5 动作结果 byok 标识继承源图；P3-1 吞真实错误并重复无意义候选；P3-2 文本日志 API 路径缺 Base URL 前缀 | 已全部修复并复验，详见 [缺陷记录第七节](review-bug.md#bug-flow-7)：`effectiveImageCount` 统一数量；`mjAction` 随条目保存、重试按原动作重提交；画布按节点提交锁 + 按钮禁用 + 失败恢复原状态；动作超时保留 `jobId` 等待；`applyImageJobSuccess` + `imageJobExtraItems` 统一成功落地与多图去重；MJ II 显示「按实际参数计费」；byok 以本次 job 为准；动作单次提交并展示真实错误；日志路径取自实际上游 URL |
| 第三轮 | 2026-12-17 | 需要修改 | P1-1 协议未加载完成时一次提交多条 MJ 任务（`effectiveCount` 闭包过期）；P1-2 画布提交期间点停止，迟到 jobId 仍写回节点且后台未取消；P1-3 取消接口返回 succeeded 时前端仍显示已取消（且取消请求发两次）；P2-1 刷新后动作防重复提交锁失效 | 已全部修复并复验，详见 [缺陷记录第八节](review-bug.md#bug-flow-8)：`generate` 按候选真实 `apiFormat` 重算提交数量；`settleCanceledCanvasTask` + 各 `onSubmitted` 的 aborted 补取消；统一 `cancelSubmittedImageJob`（只发一次、按服务端终态落地）；`hasPendingMjAction` 历史记录兜底锁。新增 7 个流程回归用例 |
| 第四轮 | 2026-12-17 | 需要修改 | P1-1 画布候选首次查询失败仍按旧数量提交 4 个 MJ 任务；P1-2 预估与正式生成提示词不一致（系统提示词/画布上游文本未计入预估）；P1-3 旧任务取消响应迟到覆盖新图/替换图；P2-1 画布取消失败或返回 running 丢失 jobId 与轮询 | 已全部修复并复验，详见 [缺陷记录第十节](review-bug.md#bug-flow-10)：`resolveCanvasImagePlan` 候选只解析一次、空候选直接报错、子节点复用候选；`withSystemPrompt` 与 `buildNodeGenerationContext` 统一预估/请求最终提示词；`generationOperationId` 操作版本 + 统一取消终态（succeeded 恢复/cancelled/failed/running/异常续查）；新增 11 个用例（流程 5、预估 4、候选计划 2） |
| 第五轮 | 2026-12-17 | 需要修改 | P1-1 候选查询期间停止仍提交；P1-2 旧手动刷新覆盖新图；P2-1 20 次查询失败后丢失任务 ID | 见 [缺陷记录第十一节](review-bug.md#bug-flow-11)：提交前中断检查、按任务与操作版本统一写回、暂停后保留 jobId；自动化及模拟 Chrome 均验证 |
| 第六轮 | 2026-12-17 | 需要修改 | P1-1 POST 返回 jobId 前切页，后台成功结果无法接回；P2-1 取消响应返回 succeeded 前切页，成功结果无法恢复 | 见 [缺陷记录第十二节](review-bug.md#bug-flow-12)：POST 前持久化操作意图；模块级 handoff 按项目/节点/操作版本登记迟到 jobId、取消状态和终态；取消确认期间保留 jobId，仅同一操作能应用结果。流程回归和独立 Chrome 两条切页时序均通过 |
| 原生协议与体验补齐（本轮） | 2026-12-22 | **待外部复核**（自测通过） | 用户验收反馈：V9 无动作按钮、动作按钮未按图拆分、希望可选分图/四宫格、结果信息行串用通用 `高·2K·1:1`、模型拉取被拦 | 见 [缺陷记录第十三节](review-bug.md#bug-flow-13)：新增原生异步协议与按 operation 计价；版本选择；按图拆分动作与旧记录补分组；四宫格转存与分图/四宫格切换；信息行按提示词解析；模型拉取统一走 OpenAI `/v1/models`。全部自测通过，真实 V8.2 生图/扣费待用户用测试 Key 验收 |
| 第七轮 | 2026-12-22 | 需要修改（4 P1、2 P2） | P1-1 BYOK 代理写请求绕过 `um`/候选授权；P1-2 `/api/ai-proxy` multipart 重复 `model` 末值覆盖；P1-3 生成任务未校验渠道协议与目标 URL 跨协议；P1-4 `REQUIRES_REVIEW` 提示保留任务号但用户拿不到；P2-5 原生动作计费完全信上游 `operation`；P2-6 MJ 速度读取失败静默降级 Relax | 已全部修复并补回归，详见 [缺陷记录第十四节](review-bug.md#bug-flow-14)：`AuthorizeGenerationWrite` + BYOK 写请求授权；multipart 首值保留/冲突拒绝 + JSON 重复 model 额外收紧；`validateGenerationProtocolTarget`；错误文案 + `reviewTaskId`；`NativeOperationForButton` 二次校验；速度读取失败拒绝任务。新增 handler/service/解析器用例 |
| 第八轮 | 2026-12-22 | 仍需修改（1 P1、1 P2） | P1 JSON 重复计费字段（`seconds`/`duration`/`size`/`resolution`/`vquality`/`quality`、`parameters.*`、Gemini `imageSize`）仍被末值覆盖；P2 真实 AnyModelX V8.2 动作按钮格式未验证 | P1 已修复：`ValidateBillingJSON` 路径级重复校验（service + handler，返回 400/ErrJobInvalid，无任务/扣点）；新增 17+5+1+3+4 项回归。P2 已用真实 AnyModelX 测试 Key 完成 5 次探测（2 生图、2 U1、1 V1）：U1–U4/V1–V4/重抽真实格式已验证且原始 actions 与解析一致；本次 U1 单图只返回重抽，未出现 Creative/Subtle/Pan/Zoom，高级按钮仍待核对；已按标准文档补 HD customId 变体映射。详见 [缺陷记录第十五节](review-bug.md#bug-flow-15) |
| 第八轮待确认项落地 | 2026-12-22 | 用户确认并要求收紧 | A 跨路径同义计费字段冲突；C 非法 JSON；B 非计费重复 key | 按用户确认：A（顶层 vs parameters 的 size/resolution/vquality、quality；Gemini imageSize vs 分辨率字段）与 C（语法错误/截断/尾部逗号/尾部垃圾 → `ErrBillingJSONSyntax`）均拒绝；B 保持宽松。新增 service/Create/handler 回归，详见 [缺陷记录第十六节](review-bug.md#bug-flow-16) |
| 用户需求：MJ Fast 切换 | 2026-12-22 | 用户确认方案并要求实现 | 用户要 Relax/Fast 按钮；不再在渠道密钥配 MJ 速度；改在用户模型配 Fast 倍率，Fast 按 Relax×倍率计费 | 已实现并真实探测：原生 AnyModelX 可切换；用户模型 `mj_fast_multiplier_bps`（默认 2.00，1.00–10.00）；全部 Relax 费用 ×倍率（ceil）；动作继承源速度；BYOK 不扣平台点；移除密钥 MJ 速度字段；Create/Estimate `speed`；前端按钮/预估/重试/画布/信息行/后台倍率输入；真实 Fast 2.5 倍探测扣 95 点、body mode=fast。详见 [缺陷记录第十七节](review-bug.md#bug-flow-17) |
| 画布 16MB 视频上传卡死修复 | 2026-12-22 | 用户反馈排查 | 画布上传 16.1MB 视频进度 100% 后一直「服务器处理中」 | 根因：Next 16 rewrite 默认 10MB 代理上限 + Go 上传入口错误套用 15MB 参考图读取上限；修复：Next 512MB、Go 500MB 通用上限、超限 413、参考图仍 15MB；同一 16,903,891 字节视频经 Next 上传成功、下载哈希一致，临时数据已清理。详见 [缺陷记录第十八节](review-bug.md#bug-flow-18) |
| iOS HEVC 视频预览黑屏 | 2026-12-22 | 用户反馈排查 | 上传成功但视频预览纯黑；`.mp4` 实际是 HEVC/hvc1 | 上传自动归一化：H.264/AAC 保留，其他视频 ffmpeg 转 H.264（原文件另存 original:<key>），前端用服务端地址、旧节点显示无法解码提示；参数/下载/参考说明见 [缺陷记录第十九节](review-bug.md#bug-flow-19) |

**第五轮（2 项 P1、1 项 P2）**：候选查询期间停止、旧手动刷新覆盖新图片、取消失败后持续断网丢失任务 ID。复核重点：`runCanvasMediaJob`、`applyCanvasOutcome`、`pollCanvasGenerationTask`、`resetInterruptedGeneration` 与实际 POST 前的停止检查。修复及复验数据见 [缺陷记录第十一节](review-bug.md#bug-flow-11)。

第一轮复核中「已验证正常」的点（本次未改动相关逻辑）：任务入口拒绝不存在/他人源任务；正常动作回源渠道且伪造 `prompt/quality` 无效；`text/plain` JSON 识别；MJ 按钮信息保存与恢复；新协议不被自动降级；全量 Go/TS/前端测试与两份 Compose 校验通过。

修复后的验证状态见第五节；外部复核脚本位于评审方临时目录（`%TEMP%\fcwx-mj-ii-review`、`%TEMP%\fcwx-mj-round3-91d67911`、`%TEMP%\fcwx-mj-round4-3b2694a6`），未纳入仓库。第三轮、发版前补齐与第四轮的记录见 [缺陷记录第八节](review-bug.md#bug-flow-8)、九、十节。

**原生协议与体验补齐（本轮）未经外部复核**：仅由我方完成代码审查、自动化测试、真实模型列表拉取与浏览器合成日志验收；详细自测范围、真实上游边界与待复核风险见 [缺陷记录第十三节](review-bug.md#bug-flow-13)。

**第七轮外部复核（4 P1、2 P2）已修复并自测复验**：修复细节、回归用例与未真实网络复验的边界见 [缺陷记录第十四节](review-bug.md#bug-flow-14)。

**第八轮外部复核（1 P1 JSON 重复计费字段 + 1 P2 真实 V8.2 按钮未验证）**：P1 已修复；P2 已完成真实 AnyModelX V8.2 探测（U1/V1/重抽已验证，本次未返回 Creative/Subtle/Pan/Zoom），详见 [缺陷记录第十五节](review-bug.md#bug-flow-15)。

回归测试入口：`web/tests/midjourney-action-flow.test.ts`（按源码标记截取真实函数）、`midjourney-estimate.test.ts`、`canvas-generation-plan.test.ts`、`image-log-recovery.test.ts` 和 `image-protocol.test.ts`。

原生协议回归入口：

- `server/internal/service/midjourney_native_billing_test.go`、`midjourney_native_create_test.go`、`midjourney_native_execution_test.go`、`server/internal/mediapayload/midjourney_native_test.go`。
- `web/tests/midjourney-actions.test.ts`（按图拆分/四宫格/信息行）、`midjourney-params.test.ts`（版本参数）、`image-protocol.test.ts`（原生请求/动作）、`midjourney-action-flow.test.ts`（多图落地/`requestMeta`/`REQUIRES_REVIEW`）。
- 原生真实链路尚未由我方用真实 Key 执行生成；模型拉取已用真实密钥验证。

BYOK 专项回归入口：

- `server/internal/service/generation_byok_authorization_test.go`：普通生成、MJ 动作、费用预估的用户模型/候选校验；合法 BYOK 不扣平台点数，余额为零仍可提交。
- 关注点：BYOK 只设置 `SkipCharge`，不得再用 `BillableWrite=false` 绕过校验；预估须在返回 BYOK 零点数之前完成候选校验。复现与验证见 `review-bug.md` 文末。

---

<a id="flow-9"></a>

### 九、当前工作区文件清单（相对 v0.21.9）

> 统计口径：`git status --short`。共 **62 个已跟踪文件修改**（+4116 / −1235；含 `web/src/views/create/components/midjourney-params.tsx` 删除并把组件移到 `web/src/components/`、`billing_adversarial_test.go`/`billing_params_test.go` 的计费边界用例、MJ Fast 后端/前端/配置导入导出/数据库 schema 改动、大文件上传 Next/Go 上限修复、视频自动转码/旧节点提示）与 **37 个未跟踪文件**（2 份审查文档 + 新增源码/测试，含 `midjourney_fast_test.go`、`midjourney-speed.test.ts`、`storage_handler_test.go`、`video_codec.go`、`video_normalize.go`、`video-playback.ts`、`video-normalize-preview.test.ts`）。当时未改动后端任务审查文档。

#### 后端（Go）

**Midjourney II / 原生协议解析与任务**

- `server/internal/mediapayload/mediapayload.go`：MJ Proxy/原生解析、URL/状态/按钮/四宫格提取
- `server/internal/mediapayload/midjourney_test.go`（新）：MJ Proxy 解析单测
- `server/internal/mediapayload/midjourney_native_test.go`（新）：原生解析单测
- `server/internal/service/midjourney_billing.go`（新）：两种 MJ 协议计费/URL/动作候选
- `server/internal/service/midjourney_native.go`（新）：原生请求体/动作体规范化与速度读取
- `server/internal/service/generation_job_service.go`：动作回源、原生提交/轮询/动作/`REQUIRES_REVIEW`/四宫格/结果与恢复/调用日志
- `server/internal/service/billing_params.go`：MJ II/原生图片上下文与档位候选；第八轮新增 `ValidateBillingJSON`（全部 JSON 计费字段路径级重复校验；用户确认后补跨路径冲突与非法 JSON/尾部垃圾拒绝）与 `ExtractJSONModelStrict`
- `server/internal/handler/proxy_handler.go`：旧代理拒绝 `/mj/` 与 `/v1/midjourney/`；删除不可达 MJ 计费分支
- `server/internal/handler/proxy_midjourney_block_test.go`（新）：旧代理拦截测试

**计费、预估、渠道与凭据**

- `server/internal/service/model_pricing.go`：`mj:*` 操作价与档位回退
- `server/internal/service/credit_service.go`：`QuoteForGeneration`、`SkipCharge` 与 BYOK 授权校验
- `server/internal/service/generation_estimate_service.go`（新）：`EstimateMidjourneyImage`（MJ II/原生）
- `server/internal/service/generation_estimate_test.go`（新）：预估真实 SQL 测试
- `server/internal/handler/generation_job_handler.go`：`POST /api/generation/estimate`、请求头白名单注释
- `server/internal/router/router.go`：注册预估接口
- `server/internal/service/channel_service.go`：MJ II/原生强制手动、`midjourney_mode` 读写
- `server/internal/service/channel_models_fetch.go` + `channel_models_fetch_test.go`（新）：统一 `/v1/models`、Gemini 回退
- `server/internal/model/channel.go`：`midjourney_mode` 字段
- `server/internal/database/schema.sql`：`channel_credentials.midjourney_mode`、`ai_call_logs.api_path`
- `server/internal/service/generation_byok_authorization_test.go`（新）：BYOK 用户模型/候选授权回归

**调用日志 / 迁移**

- `server/internal/database/database.go`：`ensureAiCallLogAPIPath` 幂等补列
- `server/internal/model/core.go`：`AICallLog.APIPath`
- `server/internal/service/ai_call_log_service.go` + `ai_call_log_service_test.go`（新）：`api_path` 写入、历史回退、搜索
- `server/internal/handler/ai_call_log_handler.go`：上报接收 `apiPath`
- `server/internal/handler/proxy_authorization_test.go`（新，第七轮）：BYOK 写请求授权 + multipart/JSON 重复 model 的 handler 级回归
- `server/internal/service/generation_protocol_target_test.go`（新，第七轮）：渠道协议 ↔ 目标 URL 跨协议校验

**MJ 自动化测试**

- `server/internal/service/midjourney_billing_test.go`（新）
- `server/internal/service/midjourney_action_create_test.go`（新）
- `server/internal/service/midjourney_native_billing_test.go`（新）
- `server/internal/service/midjourney_native_create_test.go`（新）
- `server/internal/service/midjourney_native_execution_test.go`（新）：`httptest` 提交→轮询→四宫格→动作→`REQUIRES_REVIEW`
- `server/internal/service/billing_adversarial_test.go`（改，第七、八轮及确认后收紧）：JSON 重复 `model`/`ExtractJSONModelStrict`；重复计费字段拒绝/同值接受/非计费路径忽略；跨路径冲突/等价放行、非法 JSON 与合法非对象用例
- `server/internal/service/billing_params_test.go`（改，确认后收紧）：原 `InvalidBodyFallsBack` 拆为 `EmptyOrNonObjectBody`（空/空对象/合法数组）与 `RejectsMalformedJSON`（语法错误拒绝）

**构建**

- `server/Dockerfile`：`ARG GOPROXY`

#### 前端（Next.js / React）

**协议配置、请求与类型**

- `web/src/stores/use-config-store.ts`：`midjourney_native` 协议/默认 Base URL/推断例外
- `web/src/services/api/image.ts`：MJ II/原生请求构造、动作提交、`withSystemPrompt`、文本日志 `apiPath`
- `web/src/services/api/generation-jobs.ts`：MJ 动作解析（含 `operation`）、中止/任务 ID 校验、角色字段
- `web/src/services/ai-call-log.ts`、`web/src/services/image-storage.ts`
- `web/src/types/image-generation.ts`：`mj`/`mjAction`/`mjSlot`/`mjTotal`/`mjGrid`、`requestMeta.midjourney/prompt`
- `web/src/types/canvas.ts`：画布操作版本/提交与取消标记/`mj`/`mjAction`
- `web/src/lib/generation-prompt.ts`（新）：`withSystemPrompt`
- `web/src/lib/image-generation-log.ts`：固定数量、多图追加/去重、中断计划
- `web/src/lib/midjourney-actions.ts`（新）：按钮说明、按图拆分、旧记录补分组、四宫格折叠、信息行解析
- `web/src/hooks/use-midjourney-estimate.ts`（新）：后端统一预估 hook

**快速创作**

- `web/src/views/create/index.tsx`：MJ II/原生数量与预估、动作提交/重试/取消、多图与四宫格落地、提示词元信息、`REQUIRES_REVIEW` 禁重试
- `web/src/views/create/components/result-carousels.tsx`：按图动作、分图/四宫格切换、MJ 信息行
- `web/src/components/midjourney-params.tsx`（新，从 `views/create/components/` 移入；旧文件删除）：版本/参数面板

**画布**

- `web/src/views/canvas/project.tsx`：任务提交/取消终态/操作版本/handoff/切页接管/删除与卸载分离/MJ 动作与重试
- `web/src/components/canvas/canvas-node-prompt-panel.tsx`、`canvas-config-node-panel.tsx`：MJ 参数按钮与统一预估
- `web/src/components/canvas/canvas-node-hover-toolbar.tsx`：MJ 动作按钮
- `web/src/components/canvas/canvas-node.tsx`：暂停续查文案
- `web/src/lib/canvas/canvas-generation-plan.ts`（新）：候选只解析一次与数量计算
- `web/src/lib/canvas/canvas-generation-helpers.ts`：刷新恢复不误判提交中/已有任务
- `web/src/lib/canvas/canvas-node-factory.ts`：`mj`/`mjAction`/操作版本随图片落地与清理

**管理后台**

- `web/src/app/admin/channels/page.tsx`：协议选项、手动指定、MJ 速度
- `web/src/app/admin/user-models/page.tsx`：Midjourney 原生动作价
- `web/src/app/admin/ai-logs/page.tsx`：API 接口路径列/详情/搜索
- `web/src/app/admin/redeem-codes/page.tsx`：复制所选、每页 200

**Web 测试**

- `web/tests/image-protocol.test.ts`（改，+196）
- `web/tests/image-log-recovery.test.ts`（改，+42/−1）
- `web/tests/midjourney-action-flow.test.ts`（新，46 例）
- `web/tests/midjourney-actions.test.ts`（新，16 例）
- `web/tests/midjourney-estimate.test.ts`（新）
- `web/tests/midjourney-params.test.ts`（新，3 例）
- `web/tests/canvas-generation-plan.test.ts`（新）

#### 文档、规则与审查记录

- `AGENTS.md`：新增画布操作版本/handoff/取消确认与节点删除/卸载分离两条规则
- `CHANGELOG.md`、`docs/content/docs/progress/pending-test.mdx`、`docs/content/docs/progress/todo.mdx`、`docs/content/docs/development/backend-database.mdx`、`docs/index.md`
- `docker-compose.local.yml`、`docker-compose.yml`：`GOPROXY` 构建参数
- `review.md`（本文件，已更新原生协议与当前清单）
- `review-bug.md`（已补第十三节原生协议自测记录）

---

<a id="flow-10"></a>

### 十、本轮追加：生成提交体验优化 P0→P2（工作区未提交）

> **基线**：`c1469a8f`（上一批 Midjourney Fast / 视频上传与转码 / 后台折叠拖拽已提交）。以下仅列本轮相对该基线的改动；第一至九节保留上一批审查记录，旧文件数、旧测试数不再代表当前工作区。

#### 10.1 这波改动要解决什么

1. 快创作的生成按钮点击后没有明确反馈；旧的「同参数 1.5 秒内静默忽略」无法区分处理中、成功还是网络卡住，连点/长按 Enter 也没有可靠的同步锁。
2. 提交发出后遇到断网、超时、5xx、网关错误或 2xx 但没有 `jobId` 时，浏览器无法判断任务是否已在服务端创建；如果直接重试或换候选，可能重复建任务、重复扣点。
3. 快速创作的候选循环会在「已发 POST 但未确认」时换下一个渠道；刷新/切页后也可能丢失 submitId，无法核对原提交。
4. 画布同一节点的普通生成、失败重试、MJ 动作在候选解析/参考图准备阶段没有共享的同步节点锁；整页重载后 `generationSubmissionPending` 只能报「无法确认」，不能按提交标识找回原任务。

#### 10.2 改动功能清单

**后端（Go）**

| 文件 | 内容 |
|---|---|
| `server/internal/model/generation_job.go`（新增长度字段） | `generation_jobs.submit_id`；新增独立 `generation_job_idempotency` 模型（user_id + submit_id 联合主键、fingerprint、job_id、created_at、expires_at） |
| `server/internal/model/core.go` | `NewModels()` 注册幂等账本 |
| `server/internal/service/generation_job_idempotency.go`（新） | submitId 格式/时间戳校验、未来时间拒绝、SHA-256 请求指纹、幂等回查、唯一冲突回查、按 submitId 查询、独立清理、`ON CONFLICT DO NOTHING` 占位 |
| `server/internal/service/generation_job_service.go` | `CreateGenerationJobInput/View` 增加 SubmitID；幂等检查前移到 pending 上限/BYOK/扣点之前；幂等占位 + 扣点 + 建任务同一事务；唯一冲突回滚后回查；清理循环独立清幂等记录；视图返回 submitId |
| `server/internal/handler/generation_job_handler.go` | `POST /api/generation/jobs` 读取 `Idempotency-Key`（回退 query `submitId`）；新增 `GetBySubmit`；409/410/404 错误映射 |
| `server/internal/router/router.go` | 注册 `GET /api/generation/jobs/by-submit/:submitId`（在 `/:id` 之前，已加不冲突路由测试） |
| `server/internal/service/generation_job_idempotency_test.go`（新） | 同键重放只建一次/只扣一次、不同指纹 409、过期 410、任务清理后仍拒绝、失败回滚账本、并发同键、清理、畸形/未来键校验 |
| `server/internal/router/generation_submit_routes_test.go`（新） | 静态段 `by-submit` 与 `/:id` 不冲突 |

**前端（Next.js / React）**

| 文件 | 内容 |
|---|---|
| `web/src/lib/generation-submit.ts`（新） | `createSubmitId`（毫秒 base36 + 随机串）、`childSubmitId`、800ms/3s/15s/30s 反馈时间点、`submissionFeedback` |
| `web/src/lib/generation-pending-store.ts`（新） | localforage 持久化未确认提交快照（提交前写入 IndexedDB，成功/明确拒绝清除，不确定保留） |
| `web/src/services/api/generation-jobs.ts` | SubmitID 输入/视图；`Idempotency-Key` 与 query；`GenerationSubmissionError` 分类（rejected/uncertain/conflict/expired/not_found/in_progress）；`getGenerationJobBySubmitId`；提交前持久化 |
| `web/src/services/api/image.ts` | 请求带 submitId；`requestError` 原样透传 `GenerationSubmissionError`（否则 5xx/断网分类会被包成普通 Error，导致错误地判失败/换候选） |
| `web/src/services/api/video.ts`、`audio.ts`、`editable-files.ts` | 请求选项支持 submitId 并传给 `runGenerationJob` |
| `web/src/views/create/index.tsx` | 提交状态机与按钮状态条；同步单飞锁；慢网文案；离线提示；不确定态 30s 只读核对；刷新恢复；记录内重试复用 submitId；视频/音频/文件开始带 submitId 与不确定提示；MJ 动作带 submitId |
| `web/src/views/canvas/project.tsx` | 普通生成与普通重试接入同一 `mjActionLocksRef` 节点锁；提交中按钮显示「准备中…」；节点级 `generationSubmitId`；`runCanvasMediaJob` 按候选分配 submitId 并在 POST 前持久化；提交不确定时只读核对并接回/明确失败；整页重载按 submitId 恢复 |
| `web/src/types/image-generation.ts`、`web/src/types/canvas.ts` | `requestMeta.submitId`、`CanvasNodeMetadata.generationSubmitId` |
| `web/src/components/canvas/canvas-node-prompt-panel.tsx`、`canvas-config-node-panel.tsx` | 运行中且尚无 generationTask 时显示「准备中…」；`aria-busy` |
| `web/tests/midjourney-action-flow.test.ts` | 新增快速创作单飞、画布节点锁、提交不确定核对、待确认重试复用 submitId 等流程测试；补齐执行新函数所需沙箱依赖 |
| `web/tests/generation-submit.test.ts`（新） | submitId 格式、反馈阈值、Idempotency-Key/query、错误分类、按 submitId 查询的 404/410/5xx 语义 |

**文档**

- `CHANGELOG.md`、`docs/content/docs/progress/pending-test.mdx`、`docs/content/docs/development/backend-database.mdx`、`AGENTS.md` 已同步。
- 本轮审查文档：本文件第十节、[缺陷记录第二十节](review-bug.md#bug-flow-20)。

#### 10.3 审查优先级

##### P0 — 资损 / 幂等 / 并发

1. **幂等占位与扣点、建任务是否真正同事务**：`Create` 在 `s.db.Transaction` 内先 `insertIdempotencyRecord`，再 `ChargeForGenerationInTx`，再 `tx.Create(&job)`；任一步失败整个事务回滚。回归 `TestCreateIdempotentRollsBackRecordWhenJobInsertFails` 断言无幂等记录、无 job、无消费流水、余额不变，之后同键可重新创建。
2. **唯一冲突不能当普通 500**：`ON CONFLICT DO NOTHING` 的 `RowsAffected=0` 返回内部 sentinel 让事务回滚，事务外 `resolveIdempotentConflict` 回查。指纹相同返回原任务，不同 409，原 job 缺失/记录过期 410，连续查不到返回「提交正在处理中」409。请重点看 PostgreSQL 并发事务等待/回滚后的边界。
3. **幂等检查顺序**：检查放在所有规范化完成之后、pending 上限/BYOK/扣点之前。同键重放即使当前余额不足、队列满或 BYOK 绑定变化，也应返回原任务，不能再扣一次；不同键仍走原有校验。指纹覆盖 kind/model/最终 URL/method/Content-Type/鉴权头/body SHA-256/credential/userModel/MJ mode/最终 requestParams（不含由服务端状态推导的 BYOK 路由）。
4. **过期与清理水位**：submitId 带签发毫秒(base36)，超过保留天数（默认 7 天，取任务设置）直接 410；即使幂等记录已清理也拒绝。未来时间超过 5 分钟按 400 拒绝。`expires_at` 从签发时间起算，与任务保留天数相同；任务清理不级联删幂等账本，账本独立清理。清理时把本批最大签发时间写入单行 `generation_job_idempotency_watermark`，因此管理员之后调大保留期也不会复活已清理的旧键（回归 `TestCleanupWatermarkPreventsResurrectingOldKeysWhenRetentionGrows`）。
5. **不确定态禁止换候选/自动重发**：`runSlot` catch 先判断 `isSubmissionUncertain`，记 `lastSlotUncertainRef` 并保留 `submitId`；候选循环看到该标记立即停；只读 `getGenerationJobBySubmitId`，30 秒查不到才允许用户手动重试，手动重试复用原 submitId。任何计时只改文案。请特别核对 `requestError` 是否保留了 `GenerationSubmissionError` 的分类（本轮已修）。

##### P1 — 功能正确性与恢复

1. **快速创作提交锁**：`submit()`/`generate()` 在第一个 `await` 前设置 `submitLockRef`；拿到 jobId（`markAccepted`）或明确未创建才释放，不能用 React state 作为唯一锁。输入法组合期间不触发，长按/连按 Enter 因同步锁只提交一次。
2. **旧任务不被新点击覆盖**：拿到 jobId 后释放锁，允许「再生成一组」；每个条目的轮询仍用各自 controller/jobId。`requestMeta.submitId` 随条目保存；刷新后按它找回原任务。
3. **画布节点锁**：`handleGenerateNode`、`handleRetryNode`（非动作重试）、`handleMjAction` 共用 `mjActionLocksRef`；锁在第一个 await 前占，finally 释放；不同节点互不影响。`runCanvasMediaJob` 在每次候选/动作前分配 submitId，并写入节点 `generationSubmitId`；整页重载的恢复 effect 会按 `by-submit` 找回 job 或明确错误。
4. **画布提交不确定**：`runCanvasMediaJob` 的 catch 对不确定错误保留 loading+pending，按同一 submitId 轮询 30 秒；查到后复用 `bindSubmittedJob` 绑定 owner/任务并接管；过期/查不到才落错误。请重点看与 handoff/取消确认/删除节点旧逻辑的交互。
5. **媒体路径**：视频/音频/文件请求带 submitId；未拿到 jobId 的不确定错误提示「提交结果待确认，请重试」，保留 `meta.submitId` 供手动重试；自动只读核对目前以图片/画布任务为主，媒体路径未做同等自动轮询。

##### P2 — 可访问性、文案与可维护性

- 提交按钮 `aria-busy`/`aria-label`；状态条 `role=status`/`aria-live=polite`；spinner `motion-safe:animate-spin`；按钮/状态条 `data-submission-phase` 供排查。未接第三方埋点系统。
- 状态文案按确认阈值：800ms 网络较慢、3s 请勿重复点击、15s 提交结果核对中、30s 提交结果待确认。
- 离线只提示并禁用新提交，不作为成功/失败判据；恢复在线不自动重发已发出的请求。

#### 10.4 已知取舍与限制

- **媒体自动核对**：快速创作图片与画布图片/视频/MJ 有自动只读核对；视频/音频/文件目前带 submitId、单飞与手动重试复用，但没有像图片那样自动轮询 `by-submit`。
- **请求快照与重试**：`createGenerationJob` 会在 POST 前持久化请求快照到 IndexedDB；刷新恢复用 submitId 只读查询。待确认后的手动重试仍按当前配置重建请求，若用户改过模型/提示词/参考图，服务端会按指纹返回 409，需要重新发起。
- **submitId 时钟**：未来时间超过 5 分钟拒绝；依赖客户端时钟大致正确。
- **清理水位**：`generation_job_idempotency_watermark` 只存已清理幂等记录的最大签发时间，不含请求内容；它会让已清理旧键在之后调大保留期时仍返回 410，这是有意的保守行为。
- **画布节点锁生命周期**：沿用现有 `runCanvasMediaJob`/handler 生命周期（通常到本次等待结束）；拿到 jobId 后不额外释放节点锁，与画布已有 loading 语义一致。快速创作的「再生成一组」是独立行为。
- **第三方埋点**：只有可观测 DOM 状态属性，没有新增 analytics 后端。

#### 10.5 验证状态

- `cd web && tsc --noEmit`：通过；`bun test` **177 pass / 0 fail / 22 files**。
- `cd server && go build ./... && go vet ./... && go test ./... -count=1`：全通过（含新增幂等 service 测试与 router 路由测试）。
- `docker compose -f docker-compose.local.yml up -d --build`：成功，`fcwx-server` healthy、`fcwx-app-1` running；`generation_job_idempotency` 表、索引及 `generation_jobs.submit_id` 列已在本地库确认。
- 真实 HTTP（临时账号，已清理）：过期 submitId + `Idempotency-Key` 提交返回 410；`GET /by-submit/<旧键>` 返回 410；未知 submitId 返回 404。
- Playwright（本地 Chrome，路由拦截，不写真实生成）：
  1. 慢网连点两次：只发出 **1 次 POST**；约 1.2s 显示「网络较慢，仍在提交…」，约 3.3s 显示「请勿重复点击，正在确认…」，拿到 fake job 后按钮变为「再生成一组」。
  2. POST 返回 502：按钮转核对，调用 `/by-submit/` 1 次，成功接回 fake job 后变为「再生成一组」。
  3. 离线：按钮显示「离线」并禁用；恢复在线后变回「生成」。
- 本轮为自测，**尚未进行新一轮外部 AI 复核**；[缺陷记录第二十节](review-bug.md#bug-flow-20)记录详细自测与边界。

#### 10.6 给审查者的建议提问

1. `insertIdempotencyRecord` + 唯一冲突回查在 PostgreSQL 下是否能覆盖「第一个事务尚未提交」「第一个事务回滚」「提交后记录刚被清理」三种窗口？
2. 幂等检查前移到 pending/BYOK 之前，是否会影响正常新提交的授权/限额语义？是否存在重放返回旧任务但旧任务已不应被看到的场景（用户/记录已清理）？
3. 请求指纹是否覆盖了所有会改变实际请求或计费的字段？有没有漏掉某个影响上游执行的 header/参数导致同键不同请求被误当同一请求？
4. 快速创作不确定态 30 秒循环、画布不确定态 30 秒循环是否存在重复 `refreshImageItem`/重复 schedulePoll、或与用户停止/取消/删除节点的竞争？
5. 媒体路径的手动重试复用 submitId 是否足够？是否需要在提交前记录最终请求快照并用它重放，避免当前配置变化导致 409？

#### 10.7 外部复核记录（P1-1～P2-7 已修复）

外部复核结论：**需要修改，暂不建议合并；无 P0，3 项 P1、4 项 P2**。已完成修复并补测试，详细记录见 [缺陷记录第二十一节](review-bug.md#bug-flow-21)：

- **P1-1 multipart 指纹**：multipart 按 part 字段/文件名/part Content-Type/内容 SHA 规范化排序后做指纹，Content-Type 指纹去掉 boundary，headers 指纹去掉 Content-Type；图片 409 先按 submitId 查原任务再决定（不换候选），媒体候选循环遇 conflict/expired 直接停，不再换新键重复建任务。
- **P1-2 画布音频**：音频生成与重试都改走 `runCanvasMediaJob`，`CanvasGenerationTaskMetadata.kind` 增加 audio；持久化 submitId/generationTask，支持按 submitId 恢复、owner 取消与结果写回。
- **P1-3 404 立即失败**：新增共享 `pollGenerationBySubmitId`（404/409/网络异常持续核对到 30 秒），快速创作与画布恢复 effect 都改用它；只有 410 才判过期。
- **P2-4**：快速创作初始化扫描 pending 快照；媒体 pending 且有 submitId 的刷新后不再直接判失败，按 submitId 查回后接回媒体轮询；无对应日志的孤儿快照仍无法挂回 UI。
- **P2-5**：`runSlot` 使用每次 generate/retry 的局部 `slotState`；图片 `activeImageRunsRef` 计数，旧任务结束不再把新任务的 `running`/`abortRef` 清掉。
- **P2-6**：Header 与 query 的 submitId 不一致返回 400。
- **P2-7**：插件图片/视频生成加入 pending submitId map，同内容在不确定期间复用，成功/明确拒绝后清除。

修复后验证：后端 `go build`/`go vet`/`go test ./...` 全通过；前端 `tsc --noEmit` 通过、`bun test` **180 pass / 0 fail / 22 files**；Docker 重建成功。最新改动尚未再次做真实浏览器 502/慢网验收，也尚未经新一轮外部复核。

#### 10.8 第二轮外部复核记录（1 个 P1、1 个 P2，已修复）

- **P1 文件生成不确定提交后重试丢失原任务**：`ItemRequestMeta` 增加并持久化 `clientTaskId`；文件首次生成与同一失败条目重试沿用同一个 `clientTaskId`，请求体指纹不再因 `nanoid()` 变化。文件提交不确定时不再直接落 `failed`，改用同一 submitId 核对 30 秒：查到写回 jobId 并接回媒体恢复；410 才过期；窗口结束保持 `pending`，刷新后继续核对。文件同键 409 先按原键查询接管原任务，不换新键。
- **P2 multipart 指纹忽略同名字段/文件顺序**：`generationBodyFingerprint` 移除排序、保留 part 原始顺序，只忽略 boundary；同序不同 boundary 仍一致，同名 `image[]`/普通字段换序现在指纹不同（409）。新增 `TestGenerationBodyFingerprintPreservesMultipartOrder`。
- 修复后验证：后端 `go test ./...` 全通过；前端 `tsc --noEmit` 通过、`bun test` 180 pass；Docker 重建成功。详见 [缺陷记录第二十二节](review-bug.md#bug-flow-22)。

#### 10.9 第三轮外部复核记录（1 个 P2，已修复）

- **P2 视频/音频不确定提交仍落失败**：`generateVideo` / `generateAudio` 复用文件任务的核对逻辑——不确定时按同一 submitId 核对 30 秒，查到接管、410 过期、超时保持 `pending + submitId`；同键 409 先按原键查询接管原任务。媒体恢复超时也保持 pending，不再落 failed。
- **pending 快照 found 静默忽略**：没有对应日志/媒体条目的 pending 快照查到后台任务时，明确提示 jobId + submitId，并保留快照；不再静默跳过。
- 修复后验证：前端 `tsc --noEmit` 通过、`bun test` 180 pass；Docker 重建成功；后端本轮未改。详见 [缺陷记录第二十三节](review-bug.md#bug-flow-23)。视频/音频无专门 harness，仍未有真实断网 POST 的浏览器验收。

#### 10.10 第四轮外部复核记录（1 个 P1，已修复）

- **P1 取消待确认竞态**：`pollGenerationBySubmitId` 收到取消信号后不立即停止，在取消待确认窗口（默认 120 秒）内继续按 submitId 查找；查到 jobId 后由调用方立即 `cancelRecoveredMediaJob` 补取消，并按服务端终态更新（succeeded 保留 jobId 由媒体恢复显示结果、cancelled/failed 落失败、running/异常保留 cancelPending）。核对超时保持 `pending + cancelPending + submitId`，媒体恢复/全局停止/单条取消都会继续核对；媒体 pending 卡片显示「取消待确认…」。视频/文件/音频核对调用均已传 controller.signal。
- 修复后验证：前端 `tsc` 通过、`bun test` **181 pass**；Docker 重建成功；后端本轮未改。详见 [缺陷记录第二十四节](review-bug.md#bug-flow-24)。

#### 10.11 第五轮外部复核记录（1 个 P2，已修复）

- **P2 刷新恢复取消待确认只用 30 秒窗口**：媒体恢复 effect 对 `cancelPending` 条目改用取消待确认窗口（`signal: AbortSignal.abort()` + `cancelTimeoutMs: 120_000`），不再在 30 秒后再次停住；普通恢复保持 30 秒。
- 测试：取消 helper 用例改为正常窗口 5ms、轮询间隔 20ms、取消窗口 1000ms，预先 aborted；仅取消窗口生效时第二次查询才会发生，断言返回 found 且调用两次。
- 修复后验证：前端 `tsc` 通过、`bun test` **181 pass**；Docker 重建成功；后端本轮未改。详见 [缺陷记录第二十五节](review-bug.md#bug-flow-25)。

#### 10.12 第六轮外部复核记录（1 个 P1，已修复）

- **P1 取消 running/异常后不自动重试**：`cancelRecoveredMediaJob` 改为 5 次带退避自动重试（1/2/4/8 秒等待），期间保持 `pending + cancelPending`，只有服务端明确 `cancelled/failed` 才落终态；`succeeded` 保留 jobId 进入媒体恢复。`cancelMediaItem` 对任何已有 jobId 的取消统一走该流程，不再立即落 failed。用 `mediaCancelInFlightRef` 去重，并给刷新恢复 cancelPending 的媒体按 jobId 限一次自动重试。
- 修复后验证：前端 `tsc` 通过、`bun test` 181 pass；Docker 重建成功；后端本轮未改。详见 [缺陷记录第二十六节](review-bug.md#bug-flow-26)。

#### 10.13 第七轮外部复核记录（7 个 P1、3 个 P2，已修复）

- **P1-1 全局停止**：视频/文件/音频 `stop()` 全部改走 `cancelRecoveredMediaJob`，取消确认前不落失败；外层 aborted+jobId 也走统一取消。
- **P1-2 画布 queued/running 恢复**：按 recovered.status 分流，未完成任务只绑定并 `scheduleCanvasTaskPoll`，不再误判失败。
- **P1-3 画布 30 秒超时**：保留 `generationSubmissionPending + generationSubmitId` 和 loading，不再清恢复标记；只有 410 过期才失败。
- **P1-4 图片提交前停止**：`stop()` 为所有 creating 无 jobId 图片写条目级取消标记；提交核对拿到迟到 jobId 时立即补取消，不接回普通结果。
- **P1-5 媒体查询超时**：已拿 jobId 后 `isGenerationUnfinishedError` 保持 pending + jobId，不写失败。
- **P1-6 2xx 损坏响应**：带 submitId 按 uncertain 核对，不删 pending、不当确定失败；新增测试。
- **P1-7 画布音频候选**：创建/重试均先 `resolveGenerationModels` 解析用户模型候选。
- **P2-8 插件查询失败**：对 `isGenerationUnfinishedError` 保留原 submitId。
- **P2-9 explicitStopRef 污染**：媒体恢复错误文案改用条目级 `itemCanceledRef`。
- 验证：前端 `tsc` 通过、`bun test` **182 pass**；后端 `go test ./...` 全通过；Docker 重建健康。详见 [缺陷记录第二十七节](review-bug.md#bug-flow-27)；新增分支的专门 harness/真实浏览器验收仍待补。

#### 10.14 第八轮外部复核记录（2 个 P1、1 个 P2，已修复）

- **P1 画布提交后停止并刷新**：恢复查到 job 时保留 `generationCancellationPending`，立即 `bindCanvasTask(..., true)` 并 `settleCanceledCanvasTask` 补发取消；超时不再清取消标记，只有 410 才清（曾取消回 idle）。
- **P1 媒体取消返回 succeeded 卡 pending**：清除 `resumedMediaRef` 对应键并主动触发对应 `resume*Task`，成功结果正常落地。
- **P2 重复取消请求**：删除视频/文件/音频 finally 中直接 `cancelGenerationJob`，统一只走 `cancelRecoveredMediaJob`。
- 验证：前端 `tsc` 通过、`bun test` **182 pass**；Docker 重建成功；后端本轮未改。详见 [缺陷记录第二十八节](review-bug.md#bug-flow-28)。

#### 10.15 第九轮外部复核记录（2 个 P1、1 个 P2，已修复）

- **P1 画布提交不确定+当页停止**：核对不再跟随原 signal 终止；取消模式持续按 submitId 查找（页面未卸载且操作未变），查到任务立即补取消；期间保留 `generationSubmissionPending + generationCancellationPending`，只有 410 才清。
- **P1 图片提交不确定超时永久失败**：超时保持 `creating + notice` 与 submitId，不写普通 failed；刷新恢复超时同样保持可恢复状态，恢复正则兼容旧失败文案。
- **P2 画布取消 running/异常后最终 cancelled 显示普通失败**：取消未确认期间保留 cancellationPending，未完成任务轮询不清除；最终 cancelled 走 idle 取消分支，成功仍落结果。
- 验证：前端 `tsc` 通过、`bun test` **182 pass**；Docker 重建成功；后端本轮未改。详见 [缺陷记录第二十九节](review-bug.md#bug-flow-29)。

#### 10.16 第十轮外部复核记录（1 个 P1、1 个 P2，已修复）

- **P1 未确认提交时主按钮可开新任务**：新增 `hasUnresolvedSubmission`（图片 creating+submitId 无 jobId，兼顾视频/文件/音频 pending+submitId 无 jobId），主按钮禁用+显示「核对中」，`submit()`/`generate()` 入口守卫阻止创建新 submitId。
- **P2 同页不自动核对**：图片恢复 effect 增加最多 3 轮有限退避核对（每轮 30 秒，轮间 15s/30s），查到即接回；仍超时保持 `creating + submitId` 可恢复状态；卸载清理定时器。
- 新增测试通过，前端 `bun test` **183 pass**；`tsc` 通过；Docker 重建健康；后端本轮未改。详见 [缺陷记录第三十节](review-bug.md#bug-flow-30)。

#### 10.17 第十一轮外部复核记录（3 个 P1，已修复）

- **P1 图片提交中断遗留任务**：POST 已开始但无 jobId 时，停止/切页不再落普通失败，保留 `creating + submitId`；主动停止/取消带 `cancelPending`；`onPostStarted` 精确标记 POST 已发出；恢复查到任务后取消待确认走补取消，切页走正常接回。
- **P1 多产物部分转存失败仍成功**：普通多产物任一 storeRemote 失败即清理已保存部分并整体失败退款；ZIP/四宫格可选语义不变；新增端到端后端测试。
- **P1 结算失败后误删产物**：timeout/cancel/success 统一按 `settleArtifactsByFinalStatus` 复核终态，只有 failed/cancelled 才删；补失败结算失败保留产物；新增持续失败与补偿成功两组测试。
- 验证：`go vet ./...`、`go test ./... -count=1` 全通过；前端 `tsc` 通过、`bun test` **183 pass**；Docker 重建健康。详见 [缺陷记录第三十一节](review-bug.md#bug-flow-31)。

#### 10.18 第十二轮外部复核记录（1 个 P1、1 个 P2，已修复）

- **P1 图片提交中停止后提交锁不释放**：`stop()` 对 in-flight creating 图片立即释放 `submitLockRef`、提交状态改 rejected「取消待确认…」，写 `cancelPending` 并通过 `imageRecoveryTick` 显式触发核对 effect；新增延迟 POST + 停止的真实流程测试。
- **P2 图片取消失败不重试**：`cancelSubmittedImageJob` 增加 1/2/4/8 秒退避重试（最多 5 次），异常/running 保持 `waiting + cancelPending`，仅服务端明确 cancelled/failed 才落终态，succeeded 正常展示；中断分支不再 await 取消 Promise 阻塞动作；新增取消重试测试。
- 验证：前端 `tsc` 通过、`bun test` **185 pass**；Docker 重建健康；后端本轮未改。详见 [缺陷记录第三十二节](review-bug.md#bug-flow-32)。

#### 10.19 第十三轮外部复核记录（2 个 P1、1 个 P2，已修复）

- **P1 主动停止仍退款**：`finish()` 改为 `cancelled` 不退点并标记 `settled_success=true`，仅 `failed` 退款；`Cancel()` 消息改「点数不予退回」；更新取消相关旧测试并新增排队取消不退款测试。`go test ./...` 全通过。
- **P1 画布取消失败不重试**：`settleCanceledCanvasTask` 增加 1/2/4/8 秒退避重试；期间保留 `generationCancellationPending` 并继续轮询，仅明确终态才结束；新增异常后重试至 cancelled 的流程测试。
- **P2 取消/退款/产物语义**：明确策略——主动取消不退点；成功竞态成功优先保留结果；取消先胜则清理未完成结算的中间产物；所有规则已写入 AGENTS/[缺陷记录](review-bug.md)。
- 验证：后端 `go vet`/全量测试通过；前端 `tsc` 通过、`bun test` **186 pass**；Docker 重建健康。详见 [缺陷记录第三十三节](review-bug.md#bug-flow-33)。

#### 10.20 第十四轮外部复核记录（2 个 P1、1 个 P2，已修复）

- **P1 排队抢跑/取消竞态退款**：新增 `generation_jobs.cancel_requested` 持久化意图；`Cancel` 先记意图再中断，queued 未命中后识别 running 并补 cancelled 结算；取消结算失败保持 running+意图，不降级 failed。
- **P1 取消结算失败执行协程兜底退款**：`runJob` 执行前、execErr、成功结算前均检查取消意图，只补 cancelled（不退点）；`recoverInterrupted` 优先补做取消结算；新增取消失败后恢复补 cancelled 测试。
- **P2 画布刷新不重试取消**：已有 `generationTask` 且 `generationCancellationPending=true` 时，整页恢复直接调用 `settleCanceledCanvasTask`。
- 旧文案「任务已取消，点数已退回」已移除；后端 `go test ./...`、前端 `bun test` **186 pass**、Docker 重建健康。详见 [缺陷记录第三十四节](review-bug.md#bug-flow-34)。

#### 10.21 第十五轮外部复核记录（2 个 P2、1 个测试稳定性问题，已修复）

- **P2 panic 收尾**：`recover()` 改走 `settlePanickedJob`，`cancel_requested=true` 时落 cancelled 不退点，否则 failed 退款；新增 panicked+cancelled、panicked+failed 两个回归。
- **P2 旧文案**：后台生成任务说明、`backend-database.mdx`、`pending-test.mdx` 历史条目、`Cancel` 注释与 AGENTS 统一为「主动取消不退点，failed/超时才退款」。
- **测试稳定**：`dispatchOnce` 增加测试专用 `startJob` 执行器替换点，dispatch 三个用例注入 no-op，连续 `-count=50` 稳定通过。
- 验证：后端 `go vet`/全量测试通过；前端 `tsc` + `bun test` **186 pass**；Docker 重建健康。详见 [缺陷记录第三十五节](review-bug.md#bug-flow-35)。

#### 10.22 第十六轮外部复核记录（2 个 P1、1 个 P2，已修复）

- **P1 画布提前标记 requestStarted**：删除调用 request 前的赋值，仅在 runGenerationJob 真正 POST 前的 `onPostStarted` 回调置 true；video/audio/file 请求补齐回调透传。
- **P1 未确认提交仅检查当前记录/模式**：新增全局 `hasUnresolvedSubmissions` 扫描全部日志与所有媒体类型，主按钮/`submit`/`generate` 全局拦截；图片恢复 effect 扫描全部日志；新增全局门禁单测。
- **P2 局部修改旧失败标志污染**：蒙版局部修改开始及每个候选前重置 submitted/nonRetryable/uncertain/error 标记。
- 验证：前端 `tsc` 通过、`bun test` **187 pass**；Docker 重建健康；后端本轮未改。详见 [缺陷记录第三十六节](review-bug.md#bug-flow-36)。

#### 10.23 第十七轮外部复核记录（1 个 P1、1 个 P2，已修复）

- **P1 onPostStarted 早于真正 POST**：回调移入 `createGenerationJob`，在 `savePendingGeneration` 完成后复查 `signal.aborted`，仅即将 fetch 前触发；`runGenerationJob` 拆分控制选项与纯请求字段；新增「保存快照期间停止：回调 0 次、POST 0 次」测试。
- **P2 局部修改仍用全局候选状态**：彻底移除四个 `lastSlot*Ref` 及全部写入；`runSlot` 只读写传入局部 `slotState`；蒙版局部修改改用独立 `maskSlotState`。
- 验证：前端 `tsc` 通过、`bun test` **188 pass**；Docker 重建成功，server healthy；后端本轮未改。详见 [缺陷记录第三十七节](review-bug.md#bug-flow-37)。

#### 10.24 第十八轮外部复核记录（1 个 P1、1 个 P2，已修复）

- **P1 蒙版局部修改无 submitId**：`confirmMaskEdit` 生成 `maskSubmitId` 写入 `requestMeta.submitId`，首候选传入 `runSlot`，换候选生成新键；不确定时按条目原 submitId 只读找回并继续刷新，不重新提交；新增真实蒙版流程 harness 回归测试。
- **P2 取消后遗留 pending 快照**：`createGenerationJob` 保存快照后复查 signal，若已停止先 `removePendingGeneration(submitId)` 再抛取消；测试断言清理原 submitId。
- 验证：前端 `tsc` + `bun test` **189 pass**；Docker 重建成功；后端本轮未改。详见 [缺陷记录第三十八节](review-bug.md#bug-flow-38)。

#### 10.25 缺陷修复：Midjourney 原生协议调用日志 request_params 缺 model/mode

- `Create` 对 `midjourney_native` 用实际上游规范化请求体补齐日志参数 `model`、`mode`、`prompt`（动作补 `action`），覆盖客户端伪造值，`base64Array` 不写日志；成功与失败日志共用同一份任务 `RequestParams`。
- 新增 `withNativeMidjourneyLogParams`；补充原生 HD fast、relax/fast 对比及成功/失败 `finish → writeCallLog` 回归测试。
- 验证：后端 `go vet` 与全量测试通过；Docker server 重建并 healthy。历史日志不回填。详见 [缺陷记录第三十九节](review-bug.md#bug-flow-39)。

#### 10.26 新增 Grok 图像协议（`grok`，初版；字段按 xAI 文档修订见 10.27）

- 独立于 `openai`：前端精确构造 `{model,prompt,n:1,response_format:"url",size:"9:16",resolution:"2k",quality:"medium"}`，自动项映射 `1:1/1k/medium`，拒绝参考图/蒙版/非法画质；后台新增「Grok 图像（比例+分辨率）」并强制手动协议，快速创作固定单图。
- 后端新增 `GrokAPIFormat`、目标校验（仅 `/images/generations`）、扣点前严格 body 校验与 2K|medium 档位计费；本地 `GROK图片` 凭据已切到 `grok/manual`。
- 真实端到端：通过本地生成任务接口调用 Grok 模型成功，产出 `1584×2816` PNG，任务/日志 `request_params` 完整；测试账号与产物已清理。
- 验证：后端全量 `go vet`/`go test` 通过；前端 `tsc` 通过、`bun test` **193 pass**；Docker 重建健康。详见 [缺陷记录第四十节](review-bug.md#bug-flow-40)。

#### 10.27 按 xAI 文档完善 Grok 协议：文生图 + 图生图

- 按 docs.grok.com：文生图 `POST /v1/images/generations` 使用 `aspect_ratio`（官方枚举；项目 9:21 前置拒绝）、`resolution` 1k/2k、`quality` low/medium/auto；图生图 `POST /v1/images/edits`（JSON，非 multipart），单图 `image:{url:dataURI}`、多图 `images:[{url:...}]` 最多 5 张，`aspect_ratio` auto 时省略以跟随首图；前端 auto quality 生成→low、图生图→medium，日志 `requestParams` 参考图用 `[参考图 N]` 占位。
- 后端目标校验允许 generations/edits；`validateGrokImageBody` 校验字段/枚举/端点与 image/images 互斥、1~5 张；`ParseBillingParams` 对缺省/auto 按文档默认档位归一化后计费（生成 low、编辑 medium，resolution 1k），不改写原始请求体。默认 Base URL 改为 `https://api.grok.com`，本地已有渠道自定义 MOAI base 继续可用。
- 真实端到端：文生图任务成功产出 1584×2816 PNG；图生图 data URI 输入任务成功产出 720×1280 JPEG（跟随首图 9:16）；一次文生图仅转存下载 `imgen.x.ai` 临时 EOF，失败退款并重试成功。测试账号与产物已清理。详见 [缺陷记录第四十一节](review-bug.md#bug-flow-41)。
- 验证：后端全量 `go vet`/`go test` 通过；前端 `tsc` 通过、`bun test` **195 pass / 0 fail**；Docker 重建健康。

#### 10.28 修复 Grok 接入审查问题（2 P1 + 3 P2）

- 预估一致性：新增共享 `web/src/lib/grok-image.ts`；`estimateUserModelCost`/`normalizeImagePricingParams` 统一 Grok auto 默认档位，快速创作预估/详情/记录和画布两面板估价全部使用有效数量与档位单价，参考图变化重算。
- 协议一致性：渠道显式配置协议时始终以管理员配置为准，OpenAI/auto 的 grok 模型不再被前端模型名推断改成 Grok；显式 Grok/manual 仍固定单图。
- 画布：Grok 隐藏数量选择、固定显示/预估 1 张且不改写用户数量偏好；仅有参考图且空提示词时补统一默认提示词。
- 文档：修正 `pending-test.mdx` 三处过期 Grok 规则。
- 验证：前端 `tsc` 通过、`bun test` **198 pass / 0 fail**；后端全量 `go vet`/`go test` 通过；Docker app 重建并 healthy。详见 [缺陷记录第四十二节](review-bug.md#bug-flow-42)。

#### 10.29 恢复 Grok 按数量多图（每任务单图）

- 用户澄清“Grok 不能一次生成多张图”：确认是上一轮人为固定单图，不是 xAI 限制。
- `effectiveImageCount` 移除 Grok；快速创作与画布恢复数量选择、按用户数量拆多个 `n=1` 单图任务（与 OpenAI 等普通协议一致），预估按有效数量 × 归一化档位价；上游单请求 `n>1` 仍未启用。
- 同步更新规则/待测/数据库/变更日志；新增回归断言 Grok `effectiveImageCount("grok",4)=4`、画布计划 `count=4`、4 张预估。前端 `tsc` 通过、`bun test` **198 pass**；Docker app 重建并 healthy。详见 [缺陷记录第四十三节](review-bug.md#bug-flow-43)。

#### 10.30 修复 Grok 第二重复查问题（1 P1 + 3 P2）

- P1-1：新增共享 `buildImageRequestMeta`；快速创作首次/切换候选/失败重试均在 POST 前更新并持久化新 `submitId/model/userModelId/quality/resolution/size` 及 creating 状态；回执丢失/刷新恢复按新键核对，正常回执/记录显示新档位。
- P2-1：画布提交与估价共用 `resolveCanvasImageReferences`：只 @ 文字不算图生图；默认覆盖已有结果按文生图；上传图/保留旧图才按图生图。
- P2-2：快速创作仅参考图+空提示词仅最终协议 Grok 放行进入构造器补默认提示词，其它协议仍拒绝。
- P2-3：画布失败重试先恢复参考图再判断空提示词，仅图片+已恢复参考图允许继续并补默认提示词；提示词缺失不再残留 loading。
- 验证：前端 `tsc` 通过、`bun test` **205 pass / 0 fail / 23 files**；后端全量 `go vet`/`go test` 通过；Docker app 重建并 healthy。详见 [缺陷记录第四十四节](review-bug.md#bug-flow-44)。

#### 10.31 修复快速创作提交状态三处 P1

- P1-1：失败图片重试在候选查询前同步占用 `imageRetryLocksRef`，finally 释放；连点只提交一次，取消后不再尝试下一候选。
- P1-2：批量生成改为逐条目 `submitted/uncertain/error/nonRetryable`，核对只处理 uncertain；A 402 保持 failed/原错误，B 回执丢失仅查 B 并接回，超时不重置 A。
- P1-3：`runSlot` 在 POST 前 await `persistLogNow`，保存失败/取消不发请求；快照保留 logId+itemId+submitId，启动 `pendingScan` 通过 `pendingGenerationOwner` 找回并接回原条目。
- 验证：新增 5 个测试；前端 `tsc` 通过、`bun test` **210 pass / 0 fail / 24 files**；后端全量 `go vet`/`go test` 通过；Docker app 重建并 healthy。详见 [缺陷记录第四十五节](review-bug.md#bug-flow-45)。

#### 10.32 快速创作提交/取消/恢复再修复（4 P1 + 1 P2）

- P1-1：`slotState.cancelled` 成为逐条目取消状态；首次生成/重试/蒙版候选循环只重跑未取消条目，取消后不再切下一候选。
- P1-2：核对无 unresolved 时显式收尾 accepted/rejected 并释放锁（accepted 已置位也可恢复），保护新操作不被旧核对覆盖；覆盖三种批量组合。
- P1-3：所有找回任务分支清理待提交快照；新增提交版本/陈旧快照 helper，`pendingScan`/恢复轮询/核对 await 后复查版本，旧 A 快照不能覆盖重试成功 B。
- P1-4：新增持久化 `submissionPhase`（preparing→submitting）；POST 前 `onBeforePost` 等 submitting 保存，刷新遇 preparing 直接中断可重试，submitting 才按 submitId 核对；初始日志也带 preparing。
- P2-1：候选查询 await 后与进入 runSlot 前复查卸载/取消，runSlot 注册后立即 abort 已卸载 page 的 controller。
- 验证：前端 `tsc` 通过、`bun test` **221 pass / 0 fail / 25 files**；后端全量 `go vet`/`go test` 通过；Docker app 重建并 healthy。详见 [缺陷记录第四十六节](review-bug.md#bug-flow-46)。

#### 10.33 取消+网络异常组合、preparing 重试与 Strict Mode 修复（2 P1 + 2 P2）

- P1-1：不确定回执分支同步持久化取消意图；核对/恢复/冲突/刷新找回统一以最新条目 `cancelPending`/显式停止为准补 `cancelSubmittedImageJob`，取消意图仅服务端明确终态后清除；新增刷新续取消 effect 与点击即持久化；覆盖单张/全局停止取消+回执丢失找回、核对中取消、服务端已成功、重试在途取消。
- P1-2：明确 `rejected/not_found`（含 402）在 `signal.aborted` 前处理，直接 failed 保留原因、清 cancelPending、不 lookup/不 cancel/不锁；单张与全局停止两种 402 回归通过。
- P2-1：preparing 中断恢复清旧提交号并移除恢复去重键，重试生成新 submitId；陈旧快照不再复活无提交号的 failed 条目。
- P2-2：共享卸载 effect setup 复位 `unmountingRef=false`，Strict Mode 重放 setup 不再永久误判卸载。
- 验证：前端 `tsc` 通过、`bun test` **231 pass / 0 fail / 25 files**；后端全量 `go vet`/`go test` 通过；Docker app 重建并 healthy。详见 [缺陷记录第四十七节](review-bug.md#bug-flow-47)。

#### 10.34 Midjourney 动作提交规则与取消标记作用域（2 P1 + 2 P2）

- P1-1：`hasPendingMjAction` 把 `creating + submitId`（无 jobId）视为未完成动作；U1/V1 回执丢失后重复点击不再建第二个任务（MJ II/原生）。
- P1-2：`executeMjAction` 与 `runSlot` 共用 `classifyGenerationSubmissionFailure` 分类顺序；取消/停止同时收到明确 402/expired 直接 failed、保留原因、清取消意图，不核对不阻塞。
- MJ 动作新建/重试统一 preparing→submitting 阶段持久化并复查卸载/停止/取消；`requestMidjourneyActionJob` 透传 `logId/itemId/onBeforePost`。
- P2-1：取消明确终态清除 `itemCanceledRef`；过期终态清 cancelPending/标记；核对期间取消成功后重试使用新提交号并正常提交（单张+全局停止）。
- P2-2：MJ 新动作/失败重试在候选查询返回后复查卸载与取消，切页后不再提交。
- 验证：前端 `tsc` 通过、`bun test` **236 pass / 0 fail / 25 files**；后端全量 `go vet`/`go test` 通过；Docker app 重建并 healthy。详见 [缺陷记录第四十八节](review-bug.md#bug-flow-48)。

#### 10.35 取消/刷新回执绑定 jobId 与 410 过期换号（1 P1 + 1 P2）

- P1-1：`cancelSubmittedImageJob` 每次 await/延迟/写回前校验 `jobId` 归属，旧 A 迟到响应不会覆盖或取消 B；移除 `cancelImageItem` 无条件 finally 清标记；`refreshImageItem` 在 progress/完成后核对 jobId，终态清 cancelPending/submissionPhase/内存取消标记；新重试不继承旧 cancelPending/标记（普通图片+MJ 动作回归）。
- P2-1：新增 `clearSubmitIdMetadata`；所有明确 expired 终态（runSlot/execute/冲突 lookup/核对/恢复/pendingScan/蒙版）清失效 submitId，410 后下一次手动重试生成新 submitId（Grok、MJ 原生、MJ 动作、核对 lookup 回归）；404/不确定仍复用原号。
- 验证：前端 `tsc` 通过、`bun test` **240 pass / 0 fail / 25 files**；后端全量 `go vet`/`go test` 通过；Docker app 重建并 healthy。详见 [缺陷记录第四十九节](review-bug.md#bug-flow-49)。

#### 10.36 结构化过期判断、取消终态防倒退与批量核对轮次（1 P1 + 2 P2）

- P1-1：新增 `isExpiredSubmissionError`（仅 `GenerationSubmissionError.kind==="expired"`）；快速创作核对/蒙版 lookup/画布恢复全部按类型，不再 `/过期/` 匹配中文文案。401 登录过期按 uncertain 保留 submitId 继续核对；410 Gone 也按 expired 清号。
- P2-1：`cancelSubmittedImageJob` 入口/每次 await/延迟后检查同 jobId 条目是否已由手动刷新确认 success/failed 终态；已终态立即退出并清残留取消意图，迟到取消超时不得回退 waiting/cancelPending。
- P2-2：批量 verification 只滚动遍历上轮未确认条目（`pendingEntries/nextPending`）；明确 expired/清 submitId/已终态/被新版本取代条目永久退出，超时只写回剩余条目，A 过期不受 B 下轮核对影响。
- 验证：前端 `tsc` 通过、`bun test` **243 pass / 0 fail / 25 files**；后端全量 `go vet`/`go test` 通过；Docker app 重建并 healthy。详见 [缺陷记录第五十节](review-bug.md#bug-flow-50)。

#### 10.37 快速创作逐条重试与提交恢复

- 生成条目单独保存 `retryContext`。重试保留本条提示词、参考图和蒙版，仍按当前模型计算档位；缺少原输入时不再借用会话最后一次生成。
- 蒙版和批量核对绑定实际候选的提交号，异步返回与超时收尾均复核状态；Go 读回日志保留准备和提交阶段，交由前端分别处理。
- 验证：前端 **250 pass / 0 fail / 25 files**；类型检查、生产构建、Go 测试与本地容器验证均通过。详见 [缺陷记录第五十一节](review-bug.md#bug-flow-51)。

#### 10.38 手动重试接管、切页保存与任务号校验

- 批量生成时，手动重试先接管该条目，原批次不能再自动为它切换渠道。蒙版与批量不再在退出时无条件覆盖整条会话，已卸载页面不写回迟到的核对结果。
- 每次图片提交均按实际候选校验空提示词；创建、按提交号核对都要求响应带有效任务号，缺失则继续核对。
- 新增 5 个回归用例，全量前端 **255 pass / 0 fail / 25 files**。复现和验证见 [缺陷记录第五十二节](review-bug.md#bug-flow-52)。

#### 10.39 取消确认、切页后的提交回执和透明蒙版

- 图片取消重试耗尽仍保留等待状态和原任务号，提示写入 notice，刷新继续确认；Go 读取日志不会把取消确认异常当作生成失败。
- 快速创作图片提交后切页，旧页面不再保存整份图片日志。新页面只接收属于当前用户、会话、条目及提交号的待确认回执，不覆盖已恢复结果。
- 画布和快速创作共用透明 PNG 蒙版，蓝色涂层只用于预览。前端 **258 pass / 0 fail / 25 files**，Go 测试和 Chrome 像素验证通过。详见 [缺陷记录第五十三节](review-bug.md#bug-flow-53)。

#### 10.40 快速创作媒体提交与恢复、画布局部修改重试

- 视频、音频、文件统一按会话、条目、提交号恢复。提交前取消不创建任务，提交后按原任务确认取消，切换候选先保存新号；重试按条目还原输入。文件卡片补齐取消、刷新、重试，Go 恢复时统计媒体状态。
- 画布局部编辑保存原图和透明蒙版的存储键；重试缺蒙版时阻止提交，不退化为普通图生图。
- 前端 **287 pass / 0 fail / 25 files**，Go 全测、类型检查、Next 构建及本地 Compose 重建通过。模拟回执与复现步骤见 [缺陷记录第五十四节](review-bug.md#bug-flow-54)。

#### 10.41 视频档位、慢网取消与 Agent 状态

- MiniMax 按预设尺寸计价，快速创作和画布按视频档位预估。修复 30 秒被截短、方形变横屏、音频切换模型后预估不变。
- 提交前取消立即释放锁，创建回执挂起时可独立核对和取消；Agent 只统计本次命令创建的条目。
- 前端 **303 pass / 0 fail / 26 files**；Go 真实建任务及余额断言、完整构建和容器检查通过。复现与命令见 [缺陷记录第五十五节](review-bug.md#bug-flow-55)。

#### 10.42 Agent 跨页参数、MiniMax 同档切换和离页取消

- Agent 跨页提交以命令参数为准，不继承旧会话的数量和档位；有在途任务的会话不允许单删或批量删除。
- 画布、快速创作的 MiniMax 自动换候选不得改变清晰度；SD 和 MiniMax 识别竖屏像素预设，SD 不支持的尺寸明确报错。
- 手动刷新不打断尚未确认的提交；主动取消后站内切页仍按同账号确认，返回页面复用取消回执。
- 前端 **318 pass / 0 fail / 26 files**，Go 全测、类型检查、Next 构建和本地 Compose 验证通过。复现与命令见 [缺陷记录第五十六节](review-bug.md#bug-flow-56)。
#### 10.43 手动生成主流程修复（不含 Agent）

- 画布视频设置绑定本节点模型，切模型首帧不沿用上个模型协议，打开旧节点不再被全局固定 2K 升档。
- 配置节点切图片/视频/音频/文本按用户模型能力选择，个人模型偏好分别更新，不串写 imageModel。
- 快速创作迟到的历史响应按会话合并，保留新产物和取消待确认状态；卸载及 Strict Mode 的过期响应直接丢弃。
- 视频 API、面板和预估共用清晰度归一化，MiniMax 切 OpenAI/SD 不再发 2Kp，Go 真建任务验证按对应档位扣点。
- 前端 326 通过、0 失败；Go 全测、Vet、类型检查、Next 构建和本地容器检查通过。复现与命令见 [缺陷记录第五十七节](review-bug.md#bug-flow-57)。

---

<a id="jobs"></a>

## 后端生成任务 · 历史清单与处理结果

> **状态：清单内条目均已处理，本文件保留为审查记录。** 逐条结论见各条目标注；汇总见第七节。外部复核已进行到第十一轮（第四轮：退款后产物残留；第五轮：文件任务重复转存；第六轮：成功结算事务失败时误删产物；第七轮：重启恢复退款却留下产物；第八轮：产物键未落库时同样会留下产物；第九轮：反查失败被当成无产物；第十轮：退款后清理失败不会重试；第十一轮：扣点与入队非原子），均已修复，见第七节末尾「后续追加」与第五节验证表。
>
> 供外部 AI 审查使用。请按本文档的「审查优先级」逐块进行，不要只看 diff 行数。
>
> - 仓库：`infinite-canvas`（方寸万象 / FCWX）
> - 分支：`feat/backend-generation-jobs`（基于 `fcwx` 的 `eb656685`，**未提交、未打 tag、未推镜像**）
> - 基线：`eb656685 release: v0.21.5`
> - 规模：40 个文件修改（+1397 / −3796），新增 8 个文件约 2900 行（数字含后续死代码清理）

---

<a id="jobs-1"></a>

### 一、这次改动要解决什么

改造前：非流式生成（同步图片、音频，以及异步图片/视频/文件任务）全部由**浏览器**完成——前端自己直连上游、自己轮询异步任务、自己把结果转存到本站、自己结算点数。后果是：切页 / 刷新 / 关标签页 = 生成中断，结果丢失，点数已扣。

改造后：这些生成全部变成**后端任务**。浏览器只做两件事——提交任务、轮询任务状态。上游请求重放、异步轮询、结果转存、点数扣退全部在 Go 服务端完成。

**明确不动**：文本流式生成（SSE 透传）保持原样，不走队列。

---

<a id="jobs-2"></a>

### 二、改动功能清单

#### A. 新增：任务表与执行引擎（后端）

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

#### B. 新增：管理端配置页（前端）

| 文件 | 行数 | 内容 |
|---|---|---|
| `web/src/app/admin/generation-jobs/page.tsx` | 186（新） | 三块配置面板：并发/排队、执行与轮询、记录保留；6 个数字输入框 |
| `web/src/components/layout/app-sidebar.tsx` | +3/−3 | 侧边栏管理入口「生成任务」 |
| `web/src/components/layout/app-top-nav.tsx` | +1 | `PAGE_TITLES` |
| `web/src/components/layout/mobile-nav-drawer.tsx` | +3/−3 | 移动端导航入口 |

#### C. 新增：前端任务客户端

| 文件 | 行数 | 内容 |
|---|---|---|
| `web/src/services/api/generation-jobs.ts` | 231（新） | 提交/查询/取消/轮询封装；`runGenerationJob` 统一入口；`jobAuthHeaders` |

轮询常量：间隔 1500ms，总超时 20 分钟。

#### D. 改造：四个生成协议接入任务队列

| 文件 | 改动 | 内容 |
|---|---|---|
| `web/src/services/api/image.ts` | +126 | `requestImageJob` + `buildImageJobRequest`；Gemini 目标地址特判 |
| `web/src/services/api/video.ts` | +214/−? | `requestVideoJob`；四种协议构造器（OpenAI / MiniMax / SD / Gemini） |
| `web/src/services/api/audio.ts` | +84/−? | `requestAudioJob` + `buildAudioRequest` |
| `web/src/services/api/editable-files.ts` | +49/−? | `requestFileJob` + `buildFileJobPayload` |

#### E. 改造：快速创作页（最大的页面级迁移）

`web/src/views/create/index.tsx`（+?/−?，净变化约 814 行改动）

- 图片 / 视频 / 音频 / 文件四种模式全部改走 `requestImageJob` / `requestVideoJob` / `requestAudioJob` / `requestFileJob`
- `onSubmitted` 把 `jobId` 立即落进 `user_generation_logs`，供刷新后续查
- 删除：`pollUntilSettled`、`importInBackground`、`fallbackImageLogParams`、`reportImageCall`、全部 `settle*` 系列、`consumePendingGenerationCharges`
- 保留：`fcwx:image-log-updated` / `fcwx:media-log-updated` 事件广播

#### F. 改造：画布（第二大迁移）

`web/src/views/canvas/project.tsx`（733 行改动）

- 新增：`mediaFromJobItem`、`updateCanvasJobProgress`、`failCanvasTask`、`applyCanvasJobMedia`
- 重写：`pollCanvasGenerationTask`、`runCanvasImageGeneration`、`runCanvasVideoGeneration`、音频路径
- `stopGenerationByRunningId` 改为调 `cancelGenerationJob`
- 删除：原有的等待器（waiter）机制
- `web/src/types/canvas.ts`：`CanvasGenerationTaskMetadata` 大幅精简（去掉 `createResponse`/`pollPath`/`pollUrl`/`chargeRequestId`/`logParams`/`logReported`/`requestParams`）
- `web/src/views/canvas/hooks/use-plugin-host.tsx`：插件节点生成改走任务

#### G. 改造：计费与钱包（后端）

| 文件 | 改动 | 内容 |
|---|---|---|
| `server/internal/service/credit_service.go` | +52 | 新增 `ChargeForGeneration`（入队前扣点）；保留旧 `chargeBeforeGenerate` |
| `server/internal/service/wallet_service.go` | +25 | 新增 `RouteForJob`（按持久化的绑定重建 BYOK 路由） |

`ChargeForGeneration` 的跳过规则：非写请求跳过、无 `credential_id` 跳过、管理员无 `um` 跳过；普通用户无 `um` 直接报错 `ErrUserModelRequired`。

#### H. 改造：日志与展示

| 文件 | 改动 | 内容 |
|---|---|---|
| `server/internal/service/generation_log_service.go` | +6/−? | 归一化判定同时认 `jobId`（原先只认旧链路的 `task` 字段） |
| `web/src/lib/image-generation-log.ts` | +4/−? | `canPollImageItem` 接受 `jobId \|\| task` |
| `web/src/types/image-generation.ts` | +11/−? | 增加 `jobId?`、`byok?` |

#### I. 其他

- `server/internal/model/core.go`：`NewModels()` 注册新表
- `server/internal/router/router.go`：装配 service、启动调度器、注册 6 条路由
- `docs/content/docs/development/backend-database.mdx`：新增「2.9 生成任务」章节 + 建表 SQL
- `docs/content/docs/progress/pending-test.mdx`：新增待测清单
- `CHANGELOG.md`：`Unreleased` 归纳

---

<a id="jobs-3"></a>

### 三、审查优先级

#### P0 — 必须先看，看错会直接造成资损或数据损坏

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

#### P1 — 重要，影响功能正确性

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

#### P2 — 需要看，质量与可维护性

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

#### P3 — 可选，风格与规范

**13. 项目规范符合度（对照 `AGENTS.md`）**

- 后端：`handler/` 只做 HTTP、`service/` 放业务、`model/` 只放结构。新代码是否越界？
- 前端：API 调用是否都在 `web/src/services/api/`？页面私有逻辑是否放在页面目录？
- 是否有无必要的转发组件、过多 props 传递？
- 颜色是否只来自 `design-tokens.ts`，是否用了语义 token（`bg-surface`/`text-fg`/`border-line`）？
- 文案是否保持中文？

**14. 命名与注释**

注释是否解释「为什么」而非「做什么」；中文注释风格是否一致。

---

<a id="jobs-4"></a>

### 四、已知的取舍与限制（不算缺陷，但请确认是否可接受）

1. **`headers_json` 明文存请求头（不做密钥脱敏）**。曾实现过「任务结束抹掉鉴权头」的方案，已按要求**完整回退**。理由：真实密钥（托管渠道、MOAI 分组）都由服务端加密存储并注入，浏览器只带占位符；未来不再允许用户自填分组 key（已由 MOAI 个人令牌替代）。因此任务表只会有占位符。**但请审查：如果未来放开本地密钥，这里是否会被重新利用。**

2. **`headers_json` 不是加密列**。若认为敏感等级需要提高，请给出建议。

3. **`task_verify.go` 与新 `mediapayload.go` 并存**（见 P2-9）。**——已不再并存：`task_verify.go` 整体删除。**

4. **历史调用日志的两个耗时字段为 0**。迁移后新建的任务已正确记录「上游结果耗时 / 本地处理耗时 / 总耗时」，旧数据不回溯补算。

5. **`multipart` 请求体上限 192 MiB**，与 `maxJobRequestBodyBytes` 一致。请确认这个上限对视频/大图上传是否合理。

6. **文本流式生成未纳入队列**。若上游文本接口也需要排队，这是后续独立工作。

---

<a id="jobs-5"></a>

### 五、验证状态（我这边已做的）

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

<a id="jobs-6"></a>

### 六、给审查者的建议提问

1. `finish()` 的条件更新 + `RowsAffected` 判断，是否在所有调用路径上都能防住重复退款？有没有「先退款成功、状态更新失败」的窗口？
2. `UserRole` 在建任务时落库、执行时使用，是否存在角色变更导致的越权？
3. `dispatchOnce` 的并发占用是否有 TOCTOU？能否构造出同名任务被执行两次？
4. `billing_params.go` 的计费参数推断能否被构造请求体欺骗？
5. `headers_json` 不脱敏的实际风险边界，在「真实密钥永不给浏览器」的前提下是否可以接受？
6. ~~`task_verify.go` 与 `mediapayload.go` 的重复实现，是否有行为不一致的隐藏 bug？~~ 已随 `task_verify.go` 删除失效。
7. `create/index.tsx` 与 `project.tsx` 的 1500 行改动里，是否残留「前端自己结算」的旧代码路径？

---

<a id="jobs-7"></a>

### 七、处理结果汇总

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
