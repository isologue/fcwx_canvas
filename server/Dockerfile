# Go 后端采用多阶段构建，产出静态二进制，运行镜像只保留可执行文件。
# 用 1.27 系列镜像构建，与 go.mod 的 go 指令同主版本，避免构建时再下载工具链。
FROM golang:1.27.3-alpine AS build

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

FROM alpine:3.21

RUN apk add --no-cache ca-certificates tzdata && adduser -D -u 10001 appuser

WORKDIR /app
COPY --from=build /out/server /app/server

ENV TZ=Asia/Shanghai
USER appuser
EXPOSE 8080

ENTRYPOINT ["/app/server"]