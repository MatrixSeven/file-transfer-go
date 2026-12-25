# ==============================================
# AMD64 / ARM64 Dockerfile - 基于 build-fullstack.sh 流程
# ==============================================

ARG BUILDPLATFORM
# 前端构建阶段
FROM --platform=$BUILDPLATFORM node:22-alpine AS frontend-builder

# 静态导出脚本需要 Bash；Node 官方镜像已包含 Yarn Classic。
RUN apk add --no-cache bash
WORKDIR /app/chuan-next

# 复制所有源代码（确保获取最新代码）
# 前端依赖和构建
COPY chuan-next/package.json chuan-next/yarn.lock ./
RUN yarn install --frozen-lockfile --network-timeout 300000
COPY chuan-next/ ./

# 临时移除 API 目录进行 SSG 构建（模拟 build-fullstack.sh 的 build_frontend 函数）
RUN yarn test && yarn typecheck && yarn lint
RUN NODE_ENV=production NEXT_PUBLIC_BACKEND_URL= NEXT_PUBLIC_WS_URL= NEXT_PUBLIC_API_BASE_URL= yarn build:static

# ==============================================

# Go 构建阶段
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS go-builder

# 安装构建依赖
RUN apk add --no-cache git ca-certificates tzdata

ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=${GOPROXY}
ENV CGO_ENABLED=0
ENV GOOS=linux

WORKDIR /app

# Go 依赖
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/

# 拷贝前端构建结果
COPY --from=frontend-builder /app/chuan-next/out ./internal/web/frontend/

# 在构建机上运行测试，再为目标架构交叉编译。
RUN go test ./... && go vet ./...
ARG TARGETARCH
RUN GOARCH="$TARGETARCH" go build -trimpath -ldflags='-s -w' -o server ./cmd

# ==============================================

# 最终镜像
FROM alpine:3.25 AS runtime

RUN apk upgrade --no-cache && \
    apk add --no-cache ca-certificates tzdata && \
    adduser -D -u 10001 -s /bin/sh appuser

WORKDIR /app
RUN mkdir -p /app/data && chown appuser:appuser /app/data && chmod 750 /app/data
COPY --from=go-builder --chown=appuser:appuser /app/server ./
COPY LICENSE COMMERCIAL.md ./
ENV CHUAN_DATA_DIR=/app/data CHUAN_OPEN_BROWSER=false
VOLUME ["/app/data"]
USER appuser

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/api/features || exit 1
CMD ["./server"]
