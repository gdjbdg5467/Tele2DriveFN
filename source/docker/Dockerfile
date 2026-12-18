# Tele2Drive —— 通用 Docker 镜像（x86_64 / arm64）
# 与飞牛 fpk 版同一套源码，区别只是入口路径与数据目录。
FROM node:22-bookworm-slim

ARG TARGETARCH=amd64

# fuse3 提供 fusermount3；这里补一个 fusermount 软链，兼容服务端调用
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip fuse3 \
 && ln -sf /usr/bin/fusermount3 /usr/local/bin/fusermount \
 && rm -rf /var/lib/apt/lists/*

# rclone：容器内用它把 WebDAV 通过 FUSE 挂成本地目录
# 注意：downloads.rclone.org 的带版本号地址会 404，只有 rclone-current 可用；
# 解压时用通配符匹配，版本号以包内目录名为准。
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) RC=amd64 ;; \
      arm64) RC=arm64 ;; \
      *) echo "unsupported arch: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/rclone.zip \
      "https://downloads.rclone.org/rclone-current-linux-${RC}.zip"; \
    unzip -j /tmp/rclone.zip "*/rclone" -d /usr/local/bin; \
    chmod +x /usr/local/bin/rclone; \
    rm -f /tmp/rclone.zip; \
    rclone version

WORKDIR /app

# 依赖：跳过可选依赖与构建脚本（arm64 交叉构建时 node-gyp 无法编译原生模块），
# 随后用纯 JS 实现覆盖 websocket 需要的两个加速模块
COPY app/server/package.json ./server/package.json
RUN cd server && npm install --omit=optional --ignore-scripts --no-audit --no-fund \
 && rm -rf node_modules/bufferutil node_modules/utf-8-validate

COPY docker/js-shims/bufferutil ./server/node_modules/bufferutil
COPY docker/js-shims/utf-8-validate ./server/node_modules/utf-8-validate

COPY app/server ./server
COPY app/ui ./ui

# 数据目录（配置、索引、日志）持久化到 /data；挂载点默认 /mnt/tele2drive
ENV TRIM_APPDEST=/app \
    TRIM_PKGETC=/data/etc \
    TRIM_PKGVAR=/data/var \
    TRIM_SERVICE_PORT=8978 \
    TELE2DRIVE_PREFIX="" \
    TELE2DRIVE_SOCKET="" \
    TELE2DRIVE_MOUNT_PATH=/mnt/tele2drive \
    RCLONE_BIN=/usr/local/bin/rclone \
    NODE_ENV=production

RUN mkdir -p /data /mnt/tele2drive

VOLUME ["/data"]
EXPOSE 8978

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:8978/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "/app/server/server.js"]
