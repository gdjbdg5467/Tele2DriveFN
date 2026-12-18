# Tele2Drive FN

把 Telegram 变成飞牛 NAS（fnOS）上的本地网盘。应用使用你自己的 Telegram 账号，在账号中创建私有频道 `Tele2Drive` 存放文件，并通过 rclone/FUSE 把 WebDAV 后端挂载到 NAS 的本地目录，可在「文件管理 → 我的文件」里像普通文件夹一样读写。

界面为中文单页，保留 Tele2Drive 原项目的图标和视觉风格，登录、存储、同步、设置、日志都在同一页。

> 本项目是第三方适配改造，与 Telegram、飞牛 NAS 及原作者无官方关联。仅建议自用，不要存放唯一副本的重要文件。

## 功能

- Telegram 私有频道存储，文件以消息形式保存，不占用 NAS 存储空间
- 512 KB 流式分块上传、1 MB 分块 Range 下载；超过 1.9 GB 自动拆成多条消息
- 本地目录挂载：rclone + FUSE，文件管理器可直接管理
- WebDAV 服务：`http://<NAS地址>:8978/dav`，也可在系统「添加远程存储」中挂载
- 二维码 / 手机号登录，支持两步验证
- 文件索引本机保存，并定期备份到频道置顶消息，支持从频道恢复
- 可选 AES-256-CTR 加密：上传前加密，密码不落盘
- 从收藏消息、群组、频道导入已有文件，不重复上传
- 文件夹绑定私有频道，重命名/移动只改索引
- 中文单页界面，首屏 CSS/JS 内嵌，避免网关子资源加载失败

## 工作方式

```text
飞牛文件管理 / 本地目录
        │  FUSE
        ▼
rclone mount  ──WebDAV──►  Node.js 服务 (127.0.0.1:8978)
                                  │
                                  ▼
                     Telegram 私有频道 "Tele2Drive"
```

- 应用通过统一网关 `/app/tele2drive` 提供 Web 界面，通过 Unix socket 与 NAS 鉴权体系对接。
- WebDAV 使用 Bearer Token 鉴权，令牌在应用设置页可见。
- rclone 配置使用 `bearer_token`，不要写成 `pass`，否则 rclone 会对明文令牌做反混淆导致 401。

## 构建

环境：Node.js 22+、npm、Python 3、curl、unzip、bash。

```bash
git clone https://github.com/gdjbdg5467/Tele2DriveFN.git
cd Tele2DriveFN
bash build.sh
```

`build.sh` 会下载 fnpack 与 rclone 的对应架构版本、安装依赖、替换跨架构兼容模块，并生成：

```text
Tele2Drive.fpk
```

已构建的 `Tele2Drive.fpk` 放在仓库的 Releases 页面，可直接下载安装测试：

[下载 Tele2Drive.fpk (v1.0.4)](https://github.com/gdjbdg5467/Tele2DriveFN/releases/download/v1.0.4/Tele2Drive.fpk)

### 目录结构

```text
Tele2DriveFN/
├── build.sh                  # 一键构建脚本
├── source/                   # fpk 项目源码
│   ├── manifest              # 应用元数据
│   ├── config/               # 权限与资源声明
│   ├── wizard/               # 安装/配置向导
│   ├── cmd/                  # 生命周期脚本
│   ├── app/
│   │   ├── ui/               # 中文单页界面与图标
│   │   ├── server/           # Node.js 后端
│   │   └── bin/              # rclone（构建时下载）
│   ├── ICON.PNG
│   └── ICON_256.PNG
└── tools/                    # 打包辅助脚本与跨架构 shim
```

## 安装

### 飞牛应用中心

1. 打开应用中心 → 手动安装 / 本地安装。
2. 选择 `Tele2Drive.fpk`。
3. 填写向导变量：
   - `wizard_api_id`：Telegram api_id
   - `wizard_api_hash`：Telegram api_hash
   - `wizard_mount_path`：本地挂载目录，默认 `/vol1/1000/Tele2Drive`
   - `wizard_webdav_token`：可留空自动生成

### 命令行

```bash
cat > /tmp/tele2drive.env <<'EOF'
wizard_api_id=你的api_id
wizard_api_hash=你的api_hash
wizard_mount_path=/vol1/1000/Tele2Drive
EOF

sudo appcenter-cli install-fpk Tele2Drive.fpk -e /tmp/tele2drive.env
sudo appcenter-cli start tele2drive
```

安装依赖：`nodejs_v22`。服务端口：`8978`。

> 应用以 `run-as: root` 运行，用于创建 FUSE 挂载和映射用户属主。因此这是自用包，使用 `--nosign` 构建，不能提交上架。

## 首次使用

1. 在 [my.telegram.org](https://my.telegram.org/apps) → API development tools 创建应用，取得 `api_id` 与 `api_hash`。
2. 打开应用，在「登录」卡片填写密钥并保存。
3. 用二维码或手机号登录 Telegram。
4. 登录成功后会自动创建私有频道 `Tele2Drive`，并自动挂载到向导指定的目录。
5. 打开飞牛「文件管理 → 我的文件 → Tele2Drive」即可像普通文件夹一样管理文件。

如果首次打开页面样式不完整，关闭窗口重新打开即可；当前版本已把 CSS/JS 内嵌进 HTML，避免该问题。

## WebDAV

设置页会显示 WebDAV 地址和令牌：

- URL：`http://<NAS地址>:8978/dav`
- 用户名：任意
- 密码 / Bearer Token：设置页显示的令牌

rclone 配置示例：

```ini
[tele2drive]
type = webdav
url = http://127.0.0.1:8978/dav
vendor = other
bearer_token = 你的令牌
```

## 加密

「设置 → 文件加密」可开启 AES-256-CTR。开启后新上传的文件在服务端加密后再发给 Telegram，Telegram 侧只保存随机文件名和密文。

- 密码用 scrypt + AES-256-GCM 包裹后保存在配置中，不保存明文。
- 服务重启后需重新输入密码解锁已加密文件。
- 忘记密码无法恢复，请务必妥善保存。

## 权限与安全

- 每个使用者使用自己的 Telegram 账号，频道、会话和索引都保存在本机。
- 应用没有中间服务器，数据直接在 NAS 与 Telegram 之间传输。
- Web UI 通过飞牛统一网关访问；TCP 直连 API 需要令牌。
- 挂载目录必须是你个人空间中的空目录；应用会沿用父目录的用户属主，确保普通用户可读写。
- 卸载应用不会删除 Telegram 频道中的文件。

## 已知限制

- 飞牛官方没有开放“注册为存储空间池”的接口，本应用是挂载到个人目录，并在文件管理中显示，不会出现在存储管理里作为一块新硬盘。
- Telegram 单条消息上限约 2 GB，程序会自动拆分为多段；频繁改动的小文件（数据库、游戏安装目录）不适合该存储。
- 本包为无签名调试包，仅用于本地安装测试。
- 需要设备允许 FUSE 挂载；若挂载失败，请查看应用「存储」页的挂载诊断和日志。

## 致谢

- 原项目：[dimzfrantic/Tele2Drive](https://github.com/dimzfrantic/Tele2Drive)，基于 [Xerife Tech TeleDisco](https://github.com/XerifeTech-code/xerife-teledisco)
- Telegram API 客户端：[GramJS](https://github.com/gram-js/gramjs)
- 本地挂载：[rclone](https://rclone.org/)
- 飞牛打包工具：[fnpack](https://developer.fnnas.com/docs/cli/fnpack/)

本项目保留原项目版权与许可声明，见仓库中的 `LICENSE` 与 `LICENCA.txt`；商标归各自所有者所有。

## Docker 版

除飞牛 fpk 外，还提供通用 Docker 镜像（x86_64 / arm64），可在群晖、威联通、Unraid、树莓派等任何支持 Docker 的设备上运行。

```bash
docker run -d --name tele2drive --restart unless-stopped \
  --cap-add SYS_ADMIN --device /dev/fuse \
  --security-opt apparmor=unconfined \
  -p 8978:8978 \
  -v "$PWD/data:/data" \
  -v /vol1/1000/Tele2Drive:/mnt/tele2drive:shared \
  -e TELE2DRIVE_API_ID=你的api_id \
  -e TELE2DRIVE_API_HASH=你的api_hash \
  1dreamfish/tele2drive:latest
```

Web UI 在 `http://<NAS地址>:8978/`（根路径）。完整说明见 [`source/docker/README.md`](source/docker/README.md)，含环境变量清单、docker compose 用法、免 FUSE 的纯 WebDAV 方式，以及从 fpk 版迁移数据的方法。

镜像地址：`docker pull 1dreamfish/tele2drive:latest`（多架构，x86_64 / arm64）。需要自己构建时，在 `source/` 目录下执行 `docker build -f docker/Dockerfile -t tele2drive:latest .`
