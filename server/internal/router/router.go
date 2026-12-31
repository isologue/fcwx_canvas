package router

import (
	"log"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/auth"
	"github.com/isologue/fcwx/server/internal/config"
	"github.com/isologue/fcwx/server/internal/crypto"
	"github.com/isologue/fcwx/server/internal/handler"
	"github.com/isologue/fcwx/server/internal/middleware"
	"github.com/isologue/fcwx/server/internal/service"
)

// Deps 汇总路由需要的依赖。
type Deps struct {
	DB       *gorm.DB
	Cipher   *crypto.Cipher
	Sessions *auth.Manager
	Config   config.Config
}

// Register 装配全部路由。
func Register(router *gin.Engine, deps Deps) {
	authService := service.NewAuthService(deps.DB, deps.Sessions)
	authHandler := handler.NewAuthHandler(authService, deps.Sessions)

	projectService := service.NewProjectService(deps.DB)
	projectHandler := handler.NewProjectHandler(projectService)

	channelService := service.NewChannelService(deps.DB, deps.Cipher)
	channelHandler := handler.NewChannelHandler(channelService)

	userModelService := service.NewUserModelService(deps.DB)
	userModelHandler := handler.NewUserModelHandler(userModelService)
	configTransferService := service.NewConfigTransferService(deps.DB, deps.Cipher, userModelService)
	configTransferHandler := handler.NewConfigTransferHandler(configTransferService)

	creditService := service.NewCreditService(deps.DB)
	creditHandler := handler.NewCreditHandler(creditService)
	adminCreditHandler := handler.NewAdminCreditHandler(creditService)

	promptService := service.NewPromptService(deps.DB)
	promptHandler := handler.NewPromptHandler(promptService)

	webdavService := service.NewWebdavService(deps.DB)
	storageService := service.NewStorageService(deps.DB, webdavService)
	storageHandler := handler.NewStorageHandler(storageService, webdavService)
	showcaseService := service.NewShowcaseService(deps.DB, storageService)
	showcaseHandler := handler.NewShowcaseHandler(showcaseService)
	siteService := service.NewSiteService(deps.DB, storageService)
	siteHandler := handler.NewSiteHandler(siteService)

	redeemService := service.NewRedeemService(deps.DB, creditService)
	redeemHandler := handler.NewRedeemHandler(redeemService)

	userDataService := service.NewUserDataService(deps.DB)
	userDataHandler := handler.NewUserDataHandler(userDataService)

	aiCallLogService := service.NewAiCallLogService(deps.DB)
	aiCallLogHandler := handler.NewAiCallLogHandler(aiCallLogService)

	remoteDownloadService := service.NewRemoteDownloadService()
	fileLogService := service.NewFileGenerationLogService(deps.DB, aiCallLogService, remoteDownloadService, webdavService)
	fileLogHandler := handler.NewFileGenerationLogHandler(fileLogService)

	importService := service.NewImportService(deps.DB, storageService, remoteDownloadService, webdavService)
	importHandler := handler.NewImportHandler(importService)

	generationLogService := service.NewGenerationLogService(deps.DB)
	generationLogHandler := handler.NewGenerationLogHandler(generationLogService)

	promptSourceAdminService := service.NewPromptSourceAdminService(deps.DB)
	promptSourceAdminHandler := handler.NewPromptSourceAdminHandler(promptSourceAdminService)

	promptSyncService := service.NewPromptSyncService(deps.DB, promptSourceAdminService)
	promptSyncHandler := handler.NewPromptSyncHandler(promptSyncService)

	resourceAdminService := service.NewResourceAdminService(deps.DB)
	resourceAdminHandler := handler.NewResourceAdminHandler(resourceAdminService, storageService)

	// MOAI 绑定与 BYOK：钱包绑定、余额同步、按分组创建 API Key。
	relaySettings := service.NewRelaySettingsService(deps.DB, service.RelaySettings{
		BaseURL:      deps.Config.MOAIBaseURL,
		ConsoleURL:   deps.Config.MOAIConsoleURL,
		HostPatterns: deps.Config.MOAIHostPatterns,
	})
	moaiClient := service.NewMoaiClient(relaySettings)
	walletService := service.NewWalletService(deps.DB, deps.Cipher, moaiClient, relaySettings)
	walletHandler := handler.NewWalletHandler(walletService)

	// 代理层需要扣点，因此在拿到 creditService 之后再构造。
	proxyService := service.NewProxyService(channelService)
	proxyHandler := handler.NewProxyHandler(proxyService, creditService, walletService)

	// 后端生成任务：非流式生成由服务端持有执行，浏览器只提交和查询。
	generationJobSettings := service.NewGenerationJobSettingsService(deps.DB)
	generationJobService := service.NewGenerationJobService(deps.DB, generationJobSettings, creditService, proxyService, importService, storageService, aiCallLogService, walletService)
	generationJobHandler := handler.NewGenerationJobHandler(generationJobService, generationJobSettings)
	generationJobService.Start()

	// 首次启动时把旧 config_json 里的渠道搬到新表并加密密钥。
	if migrated, err := channelService.MigrateLegacy(); err != nil {
		log.Printf("迁移旧渠道失败: %v", err)
	} else if migrated > 0 {
		log.Printf("已迁移 %d 个旧渠道到 channels 表", migrated)
	}

	// 旧「视频创作 / PPT-PSD」工作台的历史记录并入统一生成记录，避免下线后成为看不到也删不掉的僵尸数据。
	if migrated, err := service.MigrateLegacyWorkbenchLogs(deps.DB); err != nil {
		log.Printf("迁移旧工作台记录失败: %v", err)
	} else if migrated > 0 {
		log.Printf("已迁移 %d 条旧工作台记录到统一记录", migrated)
	}

	api := router.Group("/api")

	// 匿名可访问
	api.GET("/health", handler.Health(deps.DB))
	api.POST("/auth/login", authHandler.Login)
	api.POST("/auth/register", authHandler.Register)
	api.POST("/auth/logout", authHandler.Logout)
	api.GET("/auth/session", middleware.OptionalSession(deps.Sessions), authHandler.Session)
	// 首页作品展示，访客可见
	api.GET("/showcase", showcaseHandler.Public)
	api.GET("/showcase/settings", showcaseHandler.PublicSettings)
	api.GET("/showcase/prompts", promptHandler.PublicHomepage)
	api.GET("/showcase/prompts/images/:id", promptHandler.PublicImage)
	api.GET("/showcase/images/:key", showcaseHandler.Image)
	// 站点外观（Logo），访客可见
	api.GET("/site", siteHandler.Public)
	api.GET("/site/logo/:key", siteHandler.Logo)
	api.GET("/site/background/:theme/:digest", siteHandler.Background)

	// 需要登录
	authorized := api.Group("", middleware.RequireSession(deps.Sessions))
	{
		projects := authorized.Group("/user/projects")
		projects.GET("", projectHandler.List)
		projects.POST("", projectHandler.Create)
		// 批量删除与单个删除共存：前者由列表页多选调用。
		projects.DELETE("", projectHandler.DeleteMany)
		projects.GET("/:id", projectHandler.Get)
		projects.PUT("/:id", projectHandler.Update)
		projects.PATCH("/:id", projectHandler.Patch)
		projects.DELETE("/:id", projectHandler.Delete)

		// 用户端：可选模型清单，不含密钥
		authorized.GET("/models", channelHandler.PublicList)
		authorized.GET("/user-models", userModelHandler.PublicList)
		authorized.GET("/user-models/:id/candidates", userModelHandler.Resolve)

		// AI 服务端代理：真实密钥只在 Go 侧注入，浏览器拿不到。
		authorized.Any("/ai-proxy", proxyHandler.Forward)

		// 后端生成任务：提交、查询、取消。浏览器只关心 jobId，执行与转存都在服务端。
		authorized.POST("/generation/jobs", generationJobHandler.Create)
		authorized.POST("/generation/estimate", generationJobHandler.Estimate)
		authorized.GET("/generation/jobs", generationJobHandler.List)
		authorized.GET("/generation/jobs/by-submit/:submitId", generationJobHandler.GetBySubmit)
		authorized.GET("/generation/jobs/:id", generationJobHandler.Get)
		authorized.POST("/generation/jobs/:id/cancel", generationJobHandler.Cancel)

		// 点数：生成前扣点、失败退回、查余额与流水
		authorized.GET("/credits/balance", creditHandler.Balance)
		authorized.GET("/credits/transactions", creditHandler.History)

		// 提示词库：列表、来源、配图。配图由 <img> 直接加载，同样走登录校验。
		authorized.GET("/prompts", promptHandler.List)
		authorized.GET("/prompts/sources", promptHandler.Sources)
		authorized.GET("/prompts/resources/:id/content", promptHandler.Content)

		// 文件存储：上传原始二进制、按 Range 读取、生成 WebDAV 公开地址
		authorized.POST("/storage/files", storageHandler.Upload)
		authorized.POST("/storage/files/public-url", storageHandler.PublicURL)
		authorized.GET("/storage/files/:key", storageHandler.Read)
		authorized.GET("/storage/webdav/status", storageHandler.WebdavStatus)

		// 远端媒体转存：服务端代取，绕开浏览器 CORS 并落到本站存储
		authorized.POST("/storage/images/import", importHandler.ImportImage)
		authorized.POST("/storage/videos/import", importHandler.ImportVideo)
		authorized.POST("/storage/audios/import", importHandler.ImportAudio)
		authorized.POST("/storage/editable-files/import", fileLogHandler.StoreResources)
		authorized.POST("/storage/editable-files/import-urls", fileLogHandler.StoreResourcesByURLs)

		// 兑换码：用户用码充点数
		authorized.POST("/credits/redeem", redeemHandler.Redeem)
		// 兑换码购买地址：钱包里「获取兑换码」按钮跳转用
		authorized.GET("/redeem-config", redeemHandler.PublicSettings)

		// 钱包：平台点数 + MOAI 绑定/余额同步/解绑
		authorized.GET("/wallet/summary", walletHandler.Summary)
		authorized.POST("/wallet/moai/bind", walletHandler.Bind)
		authorized.POST("/wallet/moai/refresh", walletHandler.Refresh)
		authorized.GET("/wallet/moai/usage", walletHandler.Usage)
		authorized.DELETE("/wallet/moai/binding", walletHandler.Unbind)

		// 用户数据：素材库与文本资源
		authorized.GET("/user/assets", userDataHandler.Assets)
		authorized.PUT("/user/assets", userDataHandler.SaveAssets)
		authorized.POST("/user/resources/text", userDataHandler.RegisterText)
		authorized.POST("/user/ai-logs", aiCallLogHandler.Record)

		// 生成记录（图片 / 视频）
		authorized.GET("/user/logs/:kind", generationLogHandler.List)
		authorized.PUT("/user/logs/:kind", generationLogHandler.Save)
		authorized.PATCH("/user/logs/:kind", generationLogHandler.Upsert)
		authorized.DELETE("/user/logs/:kind", generationLogHandler.Remove)

		// 文件任务记录
		authorized.GET("/user/file-generation-logs", fileLogHandler.List)
		authorized.PATCH("/user/file-generation-logs", fileLogHandler.Save)
		authorized.DELETE("/user/file-generation-logs", fileLogHandler.Remove)
	}

	// 管理员
	admin := api.Group("/admin", middleware.RequireSession(deps.Sessions), middleware.RequireAdmin())
	{
		admin.PUT("/site", siteHandler.Save)
		admin.PUT("/site/theme", siteHandler.SaveTheme)
		admin.PUT("/site/background/:theme", siteHandler.UploadBackground)
		admin.DELETE("/site/background/:theme", siteHandler.DeleteBackground)
		admin.GET("/showcase", showcaseHandler.AdminList)
		admin.GET("/showcase/settings", showcaseHandler.AdminSettings)
		admin.PUT("/showcase/settings", showcaseHandler.SaveSettings)
		admin.POST("/showcase", showcaseHandler.Save)
		admin.POST("/showcase/reorder", showcaseHandler.Reorder)
		admin.DELETE("/showcase/:id", showcaseHandler.Delete)
		admin.GET("/channels", channelHandler.AdminList)
		admin.POST("/channels", channelHandler.Save)
		admin.DELETE("/channels/:id", channelHandler.Delete)
		admin.POST("/channels/credentials", channelHandler.SaveCredential)
		admin.DELETE("/channels/credentials/:id", channelHandler.DeleteCredential)
		admin.POST("/channels/credentials/:id/models/fetch", channelHandler.FetchModels)
		admin.POST("/channels/models", channelHandler.SaveModel)
		admin.DELETE("/channels/models/:id", channelHandler.DeleteModel)
		// 渠道配置导入导出（导出包含密钥明文，仅管理员可访问）
		admin.GET("/config/channels/export", configTransferHandler.ExportChannels)
		admin.POST("/config/channels/import", configTransferHandler.ImportChannels)

		admin.GET("/user-model-groups", userModelHandler.AdminList)
		admin.POST("/user-model-groups", userModelHandler.SaveGroup)
		admin.DELETE("/user-model-groups/:id", userModelHandler.DeleteGroup)
		admin.POST("/user-models", userModelHandler.SaveModel)
		admin.POST("/user-models/batch", userModelHandler.SaveBatch)
		admin.DELETE("/user-models/:id", userModelHandler.DeleteModel)
		admin.POST("/user-models/:id/candidates", userModelHandler.SetCandidates)
		// 用户模型导入导出（候选通过渠道/密钥/模型名称解析）
		admin.GET("/config/user-models/export", configTransferHandler.ExportUserModels)
		admin.POST("/config/user-models/import", configTransferHandler.ImportUserModels)

		// 点数运营：给用户增减点数、查看某个用户的流水
		admin.POST("/credits/adjust", adminCreditHandler.Adjust)
		admin.GET("/credits/transactions", adminCreditHandler.AllHistory)
		admin.GET("/credits/:userId/transactions", adminCreditHandler.History)

		// 提示词库管理：查看全部来源、标记删除
		admin.GET("/prompt-resources", promptHandler.AdminList)
		admin.DELETE("/prompt-resources", promptHandler.AdminDelete)
		admin.POST("/prompt-resources/cover", promptHandler.UploadCover)

		// WebDAV 存储连通性测试
		admin.POST("/storage/webdav/test", storageHandler.WebdavTest)
		admin.POST("/storage/webdav/sync", storageHandler.WebdavSync)

		// 调用日志里的媒体预览需要跨用户读取
		admin.GET("/storage", storageHandler.AdminReadFile)

		// 兑换码运营：批量生成、查看、作废
		admin.POST("/redeem-codes", redeemHandler.AdminGenerate)
		admin.GET("/redeem-codes", redeemHandler.AdminList)
		admin.DELETE("/redeem-codes", redeemHandler.AdminRevoke)
		admin.GET("/redeem-config", redeemHandler.AdminGetSettings)
		admin.PUT("/redeem-config", redeemHandler.AdminSaveSettings)

		// 调用日志
		admin.GET("/ai-logs", aiCallLogHandler.AdminList)

		// 生成任务队列参数：并发、排队等待、执行超时、轮询间隔、记录保留
		admin.GET("/generation-jobs/settings", generationJobHandler.ReadSettings)
		admin.PUT("/generation-jobs/settings", generationJobHandler.SaveSettings)

		// 素材管理
		admin.GET("/resources", resourceAdminHandler.List)
		admin.DELETE("/resources", resourceAdminHandler.Delete)
		admin.DELETE("/resources/all", resourceAdminHandler.Clear)
		admin.POST("/resources/cleanup", resourceAdminHandler.Cleanup)
		admin.GET("/resources/settings", resourceAdminHandler.ReadSettings)
		admin.PUT("/resources/settings", resourceAdminHandler.WriteSettings)
		admin.GET("/resources/:id/content", resourceAdminHandler.Content)

		// 提示词来源维护
		admin.GET("/prompt-sources", promptSourceAdminHandler.Read)
		admin.PUT("/prompt-sources", promptSourceAdminHandler.Save)
		admin.POST("/prompt-sources", promptSourceAdminHandler.Replace)
		admin.PATCH("/prompt-sources", promptSourceAdminHandler.Update)
		admin.DELETE("/prompt-sources/:id", promptSourceAdminHandler.Delete)
		admin.POST("/prompt-sources/:id/sync", promptSyncHandler.SyncSource)
		admin.POST("/prompt-sources/sync-all", promptSyncHandler.SyncAll)
		admin.POST("/prompt-sources/sync-due", promptSyncHandler.SyncDue)

		// 用户管理
		admin.GET("/users", authHandler.AdminUsers)

		// MOAI 分组名称（后台配置「中转分组」下拉）
		admin.GET("/relay-groups", walletHandler.RelayGroups)
		admin.GET("/moai-settings", walletHandler.RelaySettings)
		admin.PUT("/moai-settings", walletHandler.SaveRelaySettings)
		admin.POST("/users", authHandler.AdminCreateUser)
		admin.PUT("/users", authHandler.AdminUpdateUser)
		admin.DELETE("/users", authHandler.AdminDeleteUser)
	}
}
