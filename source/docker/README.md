# Tele2Drive Docker 版

与飞牛 fpk 版同一套源码，通用 Docker 镜像，支持 x86_64 与 arm64。

## 快速开始

镜像已发布到 Docker Hub（多架构，x86_64 / arm64 自动匹配）：

```bash
docker pull 1dreamfish/tele2drive:latest
```

```bash
mkdir -p tele2drive && cd tele2drive
# 1. 准备环境变量
cat > .env <<'EOF'
TELE2DRIVE_API_ID=你的api_id
TELE2DRIVE_API_HASH=你的api_hash
TELE2DRIVE_UID=1000
TELE2DRIVE_GID=1000
EOF

# 2. 准备好挂载目录（宿主机路径，改成你自己的）
mkdir -p /vol1/1000/Tele2Drive

# 3. 启动
docker run -d --name tele2drive --restart unless-stopped \
  --cap-add SYS_ADMIN --device /dev/fuse \
  --security-opt apparmor=unconfined \
  -p 8978:8978 \
  -v "$PWD/data:/data" \
  -v /vol1/1000/Tele2Drive:/mnt/tele2drive:shared \
  --env-file .env \
  1dreamfish/tele2drive:latest
```

打开 `http://<NAS地址>:8978/` 即可，扫码或用手机号登录 Telegram。

> Web UI 挂在根路径 `/`，与飞牛版的 `/app/tele2drive` 不同。

## 用 docker compose

```bash
cd docker
cp .env.example .env      # 填入 api_id / api_hash
docker compose up -d --build
```

## 必须注意的三件事

1. **FUSE 挂载需要权限**：`--cap-add SYS_ADMIN` 和 `--device /dev/fuse` 缺一不可。
2. **挂载点必须用 `:shared`**：否则容器内的 FUSE 挂载在宿主机上看不到。
3. **`/data` 必须持久化**：配置、Telegram 会话、文件索引都在这里，丢了要重新登录并重建索引。

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `TELE2DRIVE_API_ID` | my.telegram.org 申请的 api_id | 无（必填） |
| `TELE2DRIVE_API_HASH` | api_hash | 无（必填） |
| `TELE2DRIVE_WEBDAV_TOKEN` | WebDAV 令牌，留空自动生成 | 自动生成 |
| `TELE2DRIVE_MOUNT_PATH` | 容器内挂载路径 | `/mnt/tele2drive` |
| `TELE2DRIVE_AUTO_MOUNT` | 登录后自动挂载 | `true` |
| `TELE2DRIVE_UID` / `TELE2DRIVE_GID` | 挂载后文件的属主（宿主机 `id` 查看） | 取挂载目录父级属主 |
| `TELE2DRIVE_SYNC_AUTO` | 自动同步 | `false` |
| `TELE2DRIVE_SYNC_MODO` | `intervalo`（按间隔）/ `horario`（每天定时） | `intervalo` |
| `TELE2DRIVE_SYNC_INTERVALO` | 间隔分钟数 | `60` |
| `TELE2DRIVE_SYNC_HORARIO` | 定时时间 `HH:MM` | `03:00` |
| `TELE2DRIVE_PREFIX` | Web UI 路径前缀，留空为根路径 | 空 |
| `RCLONE_BIN` | rclone 可执行文件路径 | `/usr/local/bin/rclone` |

环境变量只做**首次初始化**，之后以 `/data/etc/config.json` 里保存的为准，在界面上改过的设置不会被环境变量覆盖。

## 不用 FUSE 挂载

如果不想给容器 `SYS_ADMIN` 权限，可以只用 WebDAV：

```bash
docker run -d --name tele2drive --restart unless-stopped \
  -p 8978:8978 \
  -v "$PWD/data:/data" \
  --env-file .env \
  -e TELE2DRIVE_AUTO_MOUNT=false \
  1dreamfish/tele2drive:latest
```

然后在 NAS 的「文件管理 → 添加远程存储 → WebDAV」里填 `http://<NAS地址>:8978/dav`，用户名任意、密码填令牌（界面「设置 → 索引与 WebDAV」可复制）。

## 常用命令

```bash
docker logs -f tele2drive          # 查看日志
docker exec -it tele2drive sh      # 进入容器
curl http://localhost:8978/healthz # 健康检查
docker rm -f tele2drive            # 停止并删除（/data 与挂载目录保留）
```

## 从飞牛 fpk 版迁移

把 fpk 版的数据目录拷到 `/data` 即可，会话和索引都能直接复用：

```bash
# fpk 版路径
/vol1/@appconf/tele2drive/config.json   →  data/etc/config.json
/vol1/@appdata/tele2drive/index.json    →  data/var/index.json
```

注意 fpk 版的 `mountPath` 是宿主机路径，迁移后改成 `/mnt/tele2drive`（或在界面「设置」里改）。

## 自己构建镜像

```bash
# 在包含 app/ 与 docker/ 的目录（项目根目录）执行
docker build -f docker/Dockerfile -t 1dreamfish/tele2drive:latest .

# 多架构
docker buildx build --platform linux/amd64,linux/arm64 \
  -f docker/Dockerfile -t yourname/1dreamfish/tele2drive:latest --push .
```
