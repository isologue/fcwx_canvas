<p align="center">
  <img src="web/public/logo.svg" width="96" alt="方寸万象 logo">
</p>

<h1 align="center">方寸万象</h1>

<p align="center">AI 图片 / 视频创作与无限画布工作台</p>

<p align="center">
  <a href="docs/content/docs/overview/quick-start.mdx">快速开始</a> ·
  <a href="docs/content/docs/overview/features.mdx">功能介绍</a> ·
  <a href="docs/content/docs/canvas/canvas-node-manual.mdx">画布节点手册</a> ·
  <a href="docs/content/docs/overview/docker.mdx">Docker 部署</a> ·
  <a href="docs/content/docs/progress/todo.mdx">待办</a> ·
  <a href="SECURITY.md">安全说明</a>
</p>

## 项目简介

方寸万象把 AI 图片/视频生成、参考图编辑、无限画布编排、提示词库、素材管理和生成记录放在同一个工作台里。适合连续迭代视觉方案，也适合作为团队内部或自托管的 AI 创作平台。

当前版本采用三部分架构：

- `web/`：Next.js 前端，负责页面、画布和用户交互
- `server/`：Go 服务端，负责登录、渠道密钥、点数、生成代理和计费
- `postgres`：保存用户、渠道、用户模型、点数流水、画布和媒体文件

> [!CAUTION]
> 项目仍在持续开发，历史数据格式不保证兼容；升级前请先备份数据库。

## 核心能力

- **无限画布**：多画布项目、节点拖拽缩放、连线、小地图、撤销重做和导入导出。
- **快速创作**：图片、视频、音频和文件生成，支持参考图、提示词和按秒/按次计费。
- **画布助手**：围绕选中节点和上游节点对话、生成结果并插回画布。
- **渠道与用户模型**：管理员维护上游渠道和密钥；用户模型统一决定用户看到哪些模型、点数单价和候选渠道顺序。
- **点数与钱包**：预扣点、失败退款、消费流水、兑换码充值和余额管理。
- **MOAI BYOK**：用户可以绑定自己的 MOAI 账号，用自己的中转站额度生成，不扣平台点数。
- **管理后台**：渠道、用户模型、用户、点数、兑换码、调用日志和资源管理；支持渠道/用户模型配置导入导出。
- **内容资产**：提示词库、我的资产、作品展示、生成记录和 WebDAV 同步。
- **Agent 与插件**：本地 Canvas Agent、MCP 工具和远程节点插件。

完整功能说明见 [功能介绍](docs/content/docs/overview/features.mdx)。

## 快速开始

### Docker Compose 部署（推荐）

需要 Docker Compose。会同时启动 Postgres、Go 服务端和 Next 前端：

```bash
git clone https://github.com/isologue/infinite_canvas.git fcwx
cd fcwx
cp .env.example .env
# 编辑 .env：生产必须设置 ADMIN_PASSWORD、JWT_SECRET、ENCRYPTION_KEY、POSTGRES_PASSWORD
docker compose up -d --build
```

启动后访问：

```text
http://localhost:3380
```

管理员账号由 `.env` 中的 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 初始化。登录后台后：

- 「渠道管理」维护上游地址、密钥、协议和模型
- 「用户模型」配置用户可见的模型、点数单价和候选渠道
- 「默认配置 → 高级设置 → 中转站」维护 MOAI 中转站地址和 BYOK 域名匹配

`ENCRYPTION_KEY` 用于加密渠道密钥和用户中转站令牌，**设置后不要更换**，否则已保存的密文无法解密。

### 本地开发

```bash
# 终端 1：Postgres + Go 服务端
docker compose -f docker-compose.local.yml up -d postgres server

# 终端 2：Next 前端
cd web
bun install
GO_API_ORIGIN=http://127.0.0.1:8380 bun run dev
```

详细步骤见 [快速开始](docs/content/docs/overview/quick-start.mdx)。

## 目录结构

```text
web/          Next.js 前端
server/       Go + Gin + GORM 服务端
docs/         项目文档
canvas-agent/ 本地 Canvas Agent
plugins/      画布节点插件
scripts/      构建和迁移脚本
```

## 文档

- [快速开始](docs/content/docs/overview/quick-start.mdx)
- [功能介绍](docs/content/docs/overview/features.mdx)
- [Docker 部署](docs/content/docs/overview/docker.mdx)
- [画布节点操作手册](docs/content/docs/canvas/canvas-node-manual.mdx)
- [画布快捷键](docs/content/docs/canvas/canvas-shortcuts.mdx)
- [后端与数据库](docs/content/docs/development/backend-database.mdx)
- [待测试变更](docs/content/docs/progress/pending-test.mdx)
- [待办事项](docs/content/docs/progress/todo.mdx)

## 开源协议

本项目使用 MIT License，详见 [LICENSE](LICENSE)。
