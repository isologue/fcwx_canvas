# Go 后端采用多阶段构建，产出静态二进制，运行镜像只保留可执行文件。
# 用 1.27 系列镜像构建，与 go.mod 的 go 指令同主版本，避免构建时再下载工具链。
FROM golang:1.27.3-alpine AS build

# 构建时 Go 模块代理：默认官方代理；国内网络可在构建参数里传
# GOPROXY=https://goproxy.cn,direct，避免 proxy.golang.org 不可达导致构建失败。
ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=${GOPROXY}

WORKDIR /src

# 先只拷依赖清单，让依赖层能被缓存。
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go mod download

COPY . .
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

FROM alpine:3.21.3

# ffmpeg：上传 HEVC/H.265（iPhone 默认）等浏览器不友好视频时自动转 H.264/AAC 预览，
# 原文件另存；固定在 3.21.3 以带 libx264，并规避旧 tag 本地实际指向 3.20 的包不匹配。
RUN apk add --no-cache ca-certificates tzdata ffmpeg && adduser -D -u 10001 appuser

WORKDIR /app
COPY --from=build /out/server /app/server

ENV TZ=Asia/Shanghai
USER appuser
EXPOSE 8380

ENTRYPOINT ["/app/server"]
