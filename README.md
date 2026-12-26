# 短剧假 Emby（ShortDrama FakeEmby）

把短剧平台模块伪装成 Emby 服务器，Infuse / VidHub / SenPlayer / Emby 官方端添加服务器即可浏览、搜索、播放短剧，不用装模块。

本项目 fork 自 [MakkaPakka518/FAKEMBY](https://github.com/MakkaPakka518/FAKEMBY)（MIT），借其 Emby API 层、多用户会话、管理面板与 SQLite 用户数据的设计思路；数据源由 czzy MacCMS 同步换成短剧模块运行时，删除 TMDB 聚合，专为短剧优化。感谢原作者 MakkaPakka518。

## 特性

- **多库预置**：红果漫剧/真人剧/总榜/AI剧榜单、抖音动漫漫剧/真人剧/最新上新/官方热榜、火龙漫剧库，其余平台剧场+排行榜；面板可勾选启用、改名、排序。追剧日历/待播不挂（未上架播不了）。
- **分类筛选**：题材分类映射 Emby Genres，库内点类型筛选，不把每个分类做成库。
- **聚合搜索**：跨平台搜索去重并标来源，精确命中优先、剥季度后缀判精确、本体优先季度按序。
- **同剧同 ID**：同一部剧在多个库里是同一个条目，收藏/进度/已看全库统一；Resume、NextUp 可用。
- **模块包自动更新**：学猫源分发，模块打成单个加密包 + `.md5` 校验，服务器轮询 md5、请求解密服务、自检（沙箱加载+实调列表）全过才切换，失败保留旧版并在面板报警。配置与代码分离，更新不冲用户设置。无激活码，装上就能用。
- **播放**：PlaybackInfo 现解析播放地址，302 直连 CDN（服务器不跑视频流量）；带防盗链头的线路自动走代理转发；内嵌 m3u8（data: 形态）直接下发。短剧多为 MP4，不写死容器假设。100+ 集选集、付费集标记。
- **书架封面**：媒体库封面为 1920×1080 PNG 书架图（虚化背景+标题+底栏五张真实海报，HEIC 海报本地转码嵌入），Emby 客户端与面板均可展示，缓存 6 小时。
- **下一集预加载**：当前集开始播放即后台预解析+预下载下一集（只 1 集、并发 1 路、下载限速让路当前播放），连播切集秒开；红果预下载解密明文、直链平台预解析、HLS 预拉首分片，面板可开关并看预加载记录/命中。
- **管理面板**：深色影院风后台，媒体库卡片带书架风格封面，勾选启用/改名/排序、账号管理、模块包状态、缓存状态、导入自备模块，手机浏览器可直接用。
- **数据缓存**：库列表 15 分钟（榜单 30 分钟）、详情选集 1 小时、聚合搜索 5 分钟、库封面 6 小时，落盘 SQLite 重启不丢；过期先返回旧数据后台刷新不阻塞，面板可手动刷新单个/全部库或一键清理。播放解析不缓存（签名会过期）。上限 2000 条 / 64MB，超限按最近最少使用淘汰；模块包更新后缓存自动失效。

## 快速开始（Docker 镜像）

公开镜像（linux/amd64 + linux/arm64，push main 自动构建）：

```bash
docker pull ghcr.io/balge/shortdrama-fakemby:latest
```

用 Docker Compose 安装即用，什么都不用配置（模块包地址已内置官方地址）。新建 `docker-compose.yml`：

```yaml
services:
  shortdrama-fakemby:
    image: ghcr.io/balge/shortdrama-fakemby:latest
    container_name: shortdrama-fakemby
    restart: unless-stopped
    ports:
      - "8096:8096"
    environment:
      TZ: Asia/Shanghai
      SERVER_NAME: 短剧
    volumes:
      - ./data:/data
```

```bash
docker compose up -d
# 更新镜像：docker compose pull && docker compose up -d
```

也可以不用 Compose 直接跑：

```bash
docker run -d --name shortdrama-fakemby --restart unless-stopped \
  -p 8096:8096 -e TZ=Asia/Shanghai -v ./data:/data \
  ghcr.io/balge/shortdrama-fakemby:latest
```

打开 `http://你的IP:8096` 进入管理面板。面板密码未配置时首次启动自动生成强密码，打印在容器日志（`docker compose logs`）并存于 `data/panel-password.txt`。用该密码登录面板 → 创建 Emby 账号 → 播放器添加服务器 `http://你的IP:8096`，用该账号登录。

### 从源码构建

克隆本仓库后，仓库自带的 `docker-compose.yml` 是源码构建版：

```bash
docker compose up -d --build
```

> 公网部署请务必套 HTTPS 反向代理（Caddy/Nginx），面板与 Emby 共用端口。

## 直接运行

需要 Node >= 22.5（用内置 `node:sqlite`）。封面生成依赖 sharp（合成 PNG 书架封面）与 heic-convert（解红果/抖音 HEIC 海报），先装依赖；系统需有中文字体（Docker 镜像已内置文泉驿正黑）。

```bash
npm ci --omit=dev
node server.js
# 面板密码自动生成，见启动日志与 data/panel-password.txt
```

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `8096` / `0.0.0.0` | 监听地址 |
| `PANEL_PASSWORD` | 自动生成 | 管理面板密码；未设时首次启动生成并存 `data/panel-password.txt`、打印日志 |
| `TOKEN_SECRET` | 由面板密码派生 | 会话密钥，可选显式设置随机串 |
| `SERVER_NAME` | `短剧` | 播放器里显示的服务器名 |
| `DATA_DIR` | `./data` | SQLite、模块 storage、缓存目录 |
| `BUNDLE_MD5_URL` / `BUNDLE_ENC_URL` / `DECRYPT_URL` | 内置官方地址 `https://file.20110827.xyz/shortdrama-bundle/...` | 加密模块包与解密服务地址，一般不用改；环境变量或面板配置可覆盖 |
| `UPDATE_INTERVAL_MIN` | `360` | 模块包轮询间隔（分钟），0 关闭 |
| `MODULE_DIR` | 空 | 本地明文模块目录（自备模块/开发用，启动时加载其中 .js） |
| `STREAM_PROXY` | `auto` | `auto`=带防盗链头才代理，`always`/`never` |
| `TRUST_PROXY` | 空（关） | 部署在可信反代（nginx/frp HTTPS）后设 `1`，拼播放等绝对 URL 时尊重 `X-Forwarded-Proto`/`X-Forwarded-Host`；直连局域网不要开，防转发头伪造 |
| `EMBY_USERNAME` / `EMBY_PASSWORD` | 空 | 预置一个 Emby 账号 |

## 模块包构建与解密服务（维护者）

模块源码不进仓库。维护者本地构建加密包，部署到自己的服务器：

```bash
# BUNDLE_KEY 为 32 字节密钥的 hex(64位) 或 base64，只存部署环境，不进仓库
BUNDLE_KEY=... node tools/build-bundle.js --src ./modules-local --out ./bundle-out --version 1.0.0
# 生成 bundle.enc / bundle.md5 / manifest.json，放到静态托管
BUNDLE_KEY=... BUNDLE_DIR=./bundle-out PORT=18096 node tools/decrypt-server.js
```

解密服务只解当前官方包（校验 md5 白名单）、同 IP 限流 10 次/分钟，不接受任意密文，不是通用解密接口。密钥不进开源代码、不随包分发。

## 架构

```
播放器 (Infuse/VidHub/Emby)
  │ Emby API
短剧假 Emby (本项目)
  ├─ Emby 层：认证/多用户/Views/Items/Seasons/Episodes/Search/PlaybackInfo/Resume/NextUp
  ├─ 模块运行时沙箱：vm 隔离执行 Forward 协议模块
  │    (crypto.subtle、Widget.http timeout 秒换算、storage/sharedCache 落盘)
  ├─ 库预置 + Genres 筛选 + 聚合搜索排序
  └─ 包更新：轮询 md5 → 请求解密服务 → 自检 → 切换/回滚
        │
   加密包 + md5 + 解密服务（维护者服务器）
```

## 测试

```bash
npm test
# 真实模块实调（手动，只读加载本地明文模块）：
MODULE_FILE=/path/to/module.js node test/real-module.js
```

## 已知限制

- 无转码，只 DirectPlay；源是什么播放器就得能解什么。
- 弹幕不转字幕（短剧多为硬字幕，Emby 播放器一次只能选一条字幕轨）。
- 筛选枚举在 Emby 里只有 Genres 一层，模块的复杂筛选组合用不了。
- Infuse/VidHub 真机兼容以实测为准，欢迎带服务日志反馈。

## 许可证

MIT。原项目 FAKEMBY 作者 MakkaPakka518，本 fork 保留署名。模块源码与加密包不属于本仓库。
