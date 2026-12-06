# toQArt

将图片生成带有自定义内容的 QR 码。

## 特性

- 通过 FFmpeg 读取图片或视频，编码为 QR 码
- **保留原图颜色** — 用原始像素颜色替换黑色模块
- **颜色色调** — 将原图颜色压暗到统一亮度，保留色调同时保证扫码可靠性
- **图片反色** — 预处理时反转图片颜色
- **图案模式** — 基于阈值和网格的装饰性图案
- 支持 WebUI 和命令行两种使用方式
- 配置与 `toqart.toml` 文件合并（优先级：CLI > toml > 默认值）
- WebUI 响应式界面，基于 Esc UI 设计模板，支持 Auto / Light / Dark 与主题色色相
- WebUI 原图 / 阈值 / 结果实时预览，支持拖拽、点击与粘贴上传
- WebUI 请求日志（plain / JSON 格式）
- Makefile 一键构建，支持 systemd 部署

## 快速开始

### 构建

```bash
# 需要 Rust、Go、FFmpeg 开发库

# 使用 Makefile 一键构建（推荐）
make

# 或分别构建
make toqart     # Rust 后端
make webui      # Go WebUI（自动注入编译时间）
make run-webui  # 构建并启动 WebUI
make clean      # 清理构建产物

# 构建产物
# - target/release/toqart     (Rust 后端, ~6.5MB)
# - webui/toqart-webui        (Go WebUI, ~13MB)
```

### 命令行使用

```bash
# 基本用法
./target/release/toqart ./example/101798742.jpg

# 保留原图颜色
./target/release/toqart --color true ./example/101798742.jpg

# 颜色色调模式（与 --color 互斥）
./target/release/toqart --color-tint true --tint-brightness 64 ./example/101798742.jpg

# 调高灰度阈值使 QR 更密集
./target/release/toqart --threshold 180 --content "https://example.com" ./example/101798742.jpg
```

### WebUI

```bash
cd webui
./toqart-webui                              # 默认端口 5462
./toqart-webui --port 8080                  # 指定端口
./toqart-webui --toqart ./bin/toqart        # 指定后端二进制路径（远端部署用）
./toqart-webui --log                        # 启用请求日志（plain 格式）
./toqart-webui --log=json                   # JSON 格式日志
./toqart-webui --log --log-out /tmp/log     # 指定日志文件路径
```

浏览器打开 `http://localhost:5462`。

WebUI 运行时从当前目录读取 `templates/` 与 `static/`（样式、脚本与字体），部署时需要一并保留。

界面使用 [Esc UI](https://github.com/Escape2snap/e5c4p3Template)（MIT）作为设计模板，产物已内置在
`webui/static/esc/`。整套界面的颜色由单一 `--esc-hue` 驱动；亮暗模式与色相写在 localStorage 的
`esc:theme` / `esc:hue` 键里，和同一台机器上的其他 Esc UI 工具共享。项目自己的样式放在
`webui/static/style.css`（写在 `@layer esc.*` 之外），不要直接改 `static/esc/` 里的文件。

**WebUI 特性：**
- **主题** — Auto / Light / Dark 切换 + 色相调节，跟随系统或手动选择，配置持久化到 localStorage
- **实时预览** — 原图 / 阈值 / 结果三个视图，结果生成后自动切换并支持重新生成
- **上传方式** — 拖拽、点击选择，或直接粘贴剪贴板图片
- **构图数据** — 实时显示二维码宽度、图像区域与输出尺寸；内容按 UTF-8 字节计数
- **下载文件名** — 下载按钮使用服务端生成的文件名，包含 QR 参数信息
- **移动端操作** — 窄屏下生成按钮固定在底部，修改参数后不必滚回预览区
- **构建时间** — 启动日志与页面页脚显示构建时间，便于版本追溯

**WebUI 参数：**

| 参数 | 默认 | 说明 |
|------|------|------|
| `--port` | `5462` | 监听端口 |
| `--toqart <path>` | 自动查找 | toqart 后端二进制路径，远端部署时使用 |
| `--log` / `--log=<plain\|json>` | — | 启用请求日志，`--log` 默认 plain 格式 |
| `--log-out <path>` | `./log/{时间戳}.log` | 日志输出文件路径。不指定时自动创建 |
| `--footer <path>` | — | 注入页脚 HTML 文件内容到页面底部，自动适配暗色/亮色模式 |
| `--mem-limit-mb <MB>` | `2048` | 后端子进程地址空间上限（`ulimit -v`），`0` 表示不限制 |
| `--timeout <秒>` | `120` | 单次生成的后端超时（超时返回 504），`0` 表示不限制 |
| `--rate-limit <次数>` | `60` | 每 IP 每分钟请求上限（超出返回 429），`0` 表示不限制 |
| `--max-concurrent <N>` | `4` | 同时运行的后端进程数上限（超出返回 503） |

**日志格式：**

- plain: `[2026-05-02 20:01:30] GET | 127.0.0.1 | index page`
- json: `{"time":"2026-05-02 20:01:30","method":"GET","ip":"127.0.0.1","action":"index page"}`

不指定 `--log-out` 时，日志自动写入 `./log/{启动时间戳}.log`，同时输出到控制台。
IP 获取：默认使用 `RemoteAddr`；仅当连接来自本机回环地址（同机反向代理）时才信任 `X-Real-IP` / `X-Forwarded-For`，避免直连时伪造来源。

### 安全限制

服务端不信任前端的任何取值：所有参数都会在 Go 层与 Rust 层各校验一次，超限请求在进入 FFmpeg / 子进程之前就被拒绝。

| 项目 | 限制 | 超限行为 |
|------|------|----------|
| 上传体积 | 10 MiB | `413` |
| `qr_version` | 1-39（WebUI，自动修正为奇数） | `400` |
| `scale` | 1-24 | `400` |
| `pad_l` / `pad_r` | 0-100，且二者之和小于 QR 宽度 | `400` |
| `x_aspect` / `y_aspect` | 1-100000，且换算出的图像高度须在 1 与 QR 宽度之间 | `400` |
| `threshold` / `color_threshold` / `tint_brightness` | 0-255 | `400` |
| `content` | ≤ 4000 字节，且须能编码进所选版本 | `400` |
| 上传文件名 | 仅保留白名单内的图片/视频扩展名，其余按 `.png` 处理 | — |
| 子进程 | 地址空间上限（默认 2 GiB）、执行超时（默认 120 秒） | `500` / `504` |
| 图片反色预处理 | 解码后像素数 ≤ 4000 万（约 160 MiB RGBA），防止解压缩炸弹 | `400` |
| 并发 / 频率 | 默认 4 个并发、每 IP 每分钟 60 次 | `503` / `429` |

其他加固：

- 错误响应只返回通用文案，panic / FFmpeg 详情仅写入服务端日志，不再泄露绝对路径、用户名、源码行号与临时目录
- 响应头包含 `Content-Security-Policy`（内联脚本使用每请求 nonce）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`
- 未知路径返回真实 `404`，不再全站 200

### 部署（systemd）

项目附带 `toqart-webui.service`，可用于 Linux 服务器自启动管理：

```bash
# 安装服务
sudo cp toqart-webui.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now toqart-webui

# 管理
sudo systemctl status toqart-webui
sudo journalctl -u toqart-webui -f   # 查看实时日志
sudo systemctl stop|start|restart toqart-webui
```

**部署加固建议（Caddy / systemd）：**

- Caddy 层再加一道请求体与频率限制（与内置限制互为补充；`rate_limit` 需 [caddy-ratelimit](https://github.com/mholt/caddy-ratelimit) 插件）：

  ```caddyfile
  toqart.doself.site {
      request_body { max_size 10MB }
      rate_limit {
          zone toqart {
              key {remote_host}
              events 60
              window 1m
          }
      }
      reverse_proxy 127.0.0.1:5462
  }
  ```

- systemd 单元中限制资源（与 `--mem-limit-mb` 互为补充）：

  ```ini
  MemoryMax=2G
  TasksMax=256
  ```

- 源站不要直接暴露：Cloudflare 开启代理（橙云），或用防火墙只放行 Cloudflare 回源 IP；`5462` 端口建议只监听 `127.0.0.1`
- TLS 证书由 Caddy 自动续期，建议对续期失败加告警

## 参数说明

| 参数 | 范围 | 默认 | 说明 |
|------|------|------|------|
| `--content` | 文本 | `Attention Is All You Need.` | QR 码编码内容（≤ 4000 字节，且须能编码进所选版本） |
| `--threshold` | 0-255 | `127` | 灰度阈值，低于此值的像素标记为"on" |
| `--qr-version` | 1-40 | `11` | QR 码版本（自动修正为奇数；WebUI 上限 39） |
| `--x-aspect` | ≥1 | `1` | X 方向宽高比（换算后图像高度须在 1 与 QR 宽度之间） |
| `--y-aspect` | ≥1 | `1` | Y 方向宽高比（同上） |
| `--pad-l` | ≥0 | `2` | 左填充（模块数），要求 `pad_l + pad_r < QR 宽度` |
| `--pad-r` | ≥0 | `2` | 右填充（模块数），同上 |
| `--use-pattern` | bool | `false` | 启用装饰性图案模式 |

### 颜色/色调参数

互斥模式（三选一）：

| 模式 | 参数 | 说明 |
|------|------|------|
| 保留原图颜色 | `--color true` | 替换"on"模块为原始像素颜色 |
| 颜色色调 | `--color-tint true` | 压暗颜色至统一亮度，保留色调 |
| 图片反色 | 预处理时反转 | 通过 `mode=invert` 在 WebUI 中启用 |

通用颜色参数：

| 参数 | 范围 | 默认 | 说明 |
|------|------|------|------|
| `--color-threshold` | 0-255 | `0` | 颜色/色调应用的最低灰度值。低于此值的像素保持纯黑 |
| `--tint-brightness` | 0-255 | `64` | 色调模式的目标亮度。越低越黑，越高颜色越明显 |

**色调模式原理**：每个像素 `RGB × (tint_brightness / gray)`，将所有"on"模块压暗到近似统一的亮度水平，同时保留原始色调。默认 64 适合扫码，值越低越接近纯黑。

### 配置文件 `toqart.toml`

```toml
[qart]
use_pattern = false
use_color = false
color_threshold = 0
use_color_tint = false
tint_brightness = 64
qr_version = 11
x_aspect = 1
y_aspect = 1
pad_l = 2
pad_r = 2
content = "Attention Is All You Need."
threshold = 127

[path]
input_path = "example/101798742.jpg"
output_path = "./toqart"
```

```bash
# 生成默认配置
./target/release/toqart --create-config
```

## 致谢

感谢 [zhengkyl/fuqr](https://github.com/zhengkyl/fuqr) 项目。本项目的核心 QR 码生成逻辑源自 fuqr 的 examples/bad_apple.rs。
