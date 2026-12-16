[English](README.md) · [Русский](README.ru.md) · [简体中文](README.zh-CN.md)

# RS Manager

RS Manager 是一款基于纯 Rust 核心（`rs-core`）和 Tauri v2 构建的开源双栏文件管理器与 Android APK 分析/修改工具，采用 Material Design 3 界面设计。

- **代码仓库：** [Faird1/RS-Manager](https://github.com/Faird1/RS-Manager)
- **Android 应用包名：** `dev.rsmanager.app`
- **支持平台：** Android（`arm64-v8a`）、Linux / 桌面端 WebView（Tauri v2）以及本地浏览器预览服务器（`rs-preview`）

---

## 概述

RS Manager 在单一跨平台代码库中整合了双栏文件系统管理、压缩包虚拟文件系统、Android APK 二进制工程工具与内置编辑器/查看器：

- **纯 Rust 核心（`rs-core`）**：所有文件系统、压缩包、签名加密、DEX/AXML/ARSC、SQLite 与网络协议均以纯 Rust 实现，不依赖任何原生 C `*-sys` 库，可通过 Android NDK 直接交叉编译至 `aarch64-linux-android`。
- **Material Design 3 界面（`ui`）**：基于 React、TypeScript、Vite 与 `@material/material-color-utilities` 构建；离线打包 **Google Sans Flex**（拉丁字符）、**Google Sans**（西里尔字符）和 **JetBrains Mono**（等宽代码字体），支持 **Android 12+ Material You** 系统动态取色与语义色调协调。
- **Android 原生桥接与高权限访问**：支持标准外部存储权限（`MANAGE_EXTERNAL_STORAGE`）、基于 **Shizuku**（API `13.1.5`）的无 Root 提权操作以及可选的 **Root（`su`）** 命令执行。

---

## 功能矩阵

### 双栏文件管理与虚拟文件系统

| 模块 | 功能说明 |
| :--- | :--- |
| **双栏工作区** | 50/50 左右分栏并支持拖拽调整比例，双栏各自维护独立的访问历史、排序规则、隐藏文件开关与即时过滤。 |
| **统一 VFS 路由** | 透明路由本地存储、压缩包虚拟路径（`<archive>!/<entry>`）以及远程网络目录（`net://<conn_id>/<path>`）。 |
| **批量文件操作** | 支持多选复制、移动、删除、压缩/解压及带实时预览的批量重命名（模板、正则替换、序号递增、大小写转换）。 |
| **属性与权限** | 文件属性查看、交互式 Unix `chmod` 权限矩阵（支持递归修改）、符号链接创建与校验和计算（`CRC32`、`MD5`、`SHA-1`、`SHA-256`）。 |
| **搜索与对比** | 递归按文件名、文本内容或二进制 HEX 序列搜索；支持文本行级差异对比（Diff）与目录树对比。 |
| **存储分析与书签** | 递归存储空间占用分析（目录占比与大文件排行）、自底向上空目录清理以及持久化自定义书签。 |

### 压缩包引擎

- **支持格式**：`.zip`、`.apk`、`.xapk`、`.apks`、`.jar`、`.tar`、`.tar.gz`、`.tar.xz`、`.7z`。
- **虚拟浏览与原地编辑**：无需完整解压即可在任一面板中浏览压缩包目录，支持按需提取、新建压缩包以及原地修改 ZIP/APK 条目。
- **Android 条目保留**：重建修改后的 ZIP/APK 时自动保留 Android 运行时所需的未压缩 `Stored` 条目（如 `resources.arsc`、`*.so` 原生库）。

### APK 分析与逆向工程

| 模块 | 功能说明 |
| :--- | :--- |
| **APK 检查器** | 提取包名、版本号、最小/目标 SDK、权限、Activity、压缩包结构及 X.509 签名证书信息（支持检测 v1 / v2 / v3 / v3.1 签名方案）。 |
| **二进制 XML（`AXML`）** | 将二进制 Android XML（`AndroidManifest.xml` 与布局/资源 XML）反编译为可读 XML，并支持将编辑后的 XML 重新编译写回 APK。 |
| **资源表（`resources.arsc`）** | 解析 Android 资源字符串池，按语言区域或关键字筛选，并支持原地修改字符串及可选自动重签名。 |
| **DEX 与 Smali（`classes*.dex`）** | 解析 DEX 文件头（`dex\n035\0`–`dex\n041\0`）、列出类结构、将 Dalvik 字节码方法反汇编为 Smali，并支持实时检索和修改 DEX 字符串池（自动重算 SHA-1 签名与 Adler-32 校验和）。 |
| **对齐与签名** | 支持 4 字节及 4096 字节页对齐 `zipalign`（`0xd935` 对齐扩展字段），以及纯 Rust 实现的 APK Signature Scheme `v1`（JAR/PKCS#7）+ `v2`（`APK Sig Block 42`，RSA PKCS#1 v1.5 SHA-256）签名。 |
| **密钥库管理（Keystore）** | 内置测试密钥并支持多密钥库持久化管理：纯 Rust 生成 RSA-2048 X.509 密钥对、导入 PEM 私钥与证书、查看 SHA-256 指纹并在签名时按需切换密钥。 |
| **Split APK 与已安装应用** | 将 `.xapk` / `.apks` 分包合并为单个已签名 `.apk`；枚举并提取设备已安装应用；通过 `FileProvider` 系统 Intent 或 Shizuku `pm install -r` 执行原生安装。 |

### 编辑器、查看器与实用工具

- **多编码文本与代码编辑器**：语法高亮、换行符切换（`LF` / `CRLF`）、撤销/重做、全文查找以及编码识别与转换（`UTF-8`、`UTF-16LE`、`UTF-16BE`、`Windows-1251`、`KOI8-R` 及 `encoding_rs` 支持的字符集）。
- **分页二进制 HEX 编辑器**：支持大文件按页查看与单字节原地修补、HEX 与 ASCII 模式搜索，在窄屏手机自动适配每行 8 字节、宽屏适配每行 16 字节布局。
- **纯 Rust SQLite3 检查器**：直接解析 SQLite3 B-tree 文件结构以浏览表结构与分页记录，不依赖 `libsqlite3` 原生 C 库。
- **媒体与字体预览器**：内置图片、音频、视频以及字体文件（`.ttf`、`.otf`、`.woff`、`.woff2`）预览。
- **开发者工具箱**：离线编解码、哈希与格式化工具，支持 Base64、HEX、URL 编解码，`MD5`、`SHA-1`、`SHA-256`、`CRC32`，JSON 格式化/压缩、Unicode 转义/反转义与 Unix 时间戳解析。
- **网络、Wi-Fi 传输与终端**：通过 `net://` 挂载已保存的 WebDAV 与 FTP 连接，内置受单次会话认证 PIN/令牌（`rsmanager`）保护的局域网 Wi-Fi HTTP 文件传输服务，以及支持普通、Shizuku 和 Root（`su`）模式的交互式 Shell 终端。

### 高权限访问

- **标准存储访问**：通过 `MANAGE_EXTERNAL_STORAGE`（Android 11+）与旧版存储权限（Android 10 及以下）完整访问 `/storage/emulated/0`。
- **Shizuku 集成**：集成 `dev.rikka.shizuku:api:13.1.5` 与 `dev.rikka.shizuku:provider:13.1.5`，在无需 Root 的情况下执行高权限 Shell 命令与静默安装 APK。
- **Root 模式（`su`）**：在已 Root 设备上支持通过 `su` 执行超级用户命令。

---

## 架构概览

```text
RS-Manager/
├── Cargo.toml                      # 根 Cargo 工作区（包含 rs-core、rs-preview；排除 rs-tauri）
├── SECURITY.md                     # 安全策略、威胁模型与发布校验指南
├── crates/
│   ├── rs-core/                    # 纯 Rust 核心库（vfs、apk、editors、security、models、error）
│   ├── rs-preview/                 # Axum HTTP 服务器（暴露 POST /api/<cmd> 并托管 ui/dist）
│   └── rs-tauri/                   # Tauri v2 宿主（dev.rsmanager.app），面向 Android 与桌面端
├── ui/                             # Material Design 3 前端（React 19、TypeScript、Vite）
├── scripts/
│   ├── init-android.sh             # 幂等 Android 初始化脚本（修补清单、Gradle、FileProvider、Shizuku 与 MainActivity）
│   └── visual_audit.py             # Playwright 移动端/桌面端视觉与布局断言脚本
├── tests/security_e2e/             # 独立 Python 安全端到端回归测试套件
├── docs/                           # 详细技术文档
└── .github/workflows/
    └── android-apk.yml             # 固定 SHA 的 CI 工作流，自动构建、签名并发布 arm64-v8a APK 与 SHA256SUMS.txt
```

- 根 `Cargo.toml` 排除了 `crates/rs-tauri`（`exclude = ["crates/rs-tauri"]`），使 `cargo test --workspace` 和 `rs-preview` 能够在无桌面 WebKit/GTK 开发包的无头服务器环境中顺利构建和测试。
- 前端（`ui/src/api.ts`）会自动检测运行环境：在原生 Tauri WebView 中调用 `invoke(...)`，在浏览器预览模式下请求 `rs-preview` 提供的 `POST /api/<command>` 接口。

更多模块设计、VFS 路由规则、纯 Rust 构建约束与 Android WebView 桥接细节请参阅 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 构建与开发

### 环境依赖

- **Rust**（通过 [rustup](https://rustup.rs/) 安装 `stable` 工具链，包含 `clippy` 与 `rustfmt`）
- **Node.js 22+** 与 `npm`
- **Python 3** 及 `playwright`（可选，用于自动化视觉与布局审计）

### 构建前端并运行 Rust 验证

```bash
# 将前端构建产物输出至 ui/dist/
cd ui && npm ci && npm run build && cd ..

# 运行 rs-core 与 rs-preview 的单元测试和集成测试
cargo test --workspace

# 运行严格的 Clippy 静态检查
cargo clippy --workspace --all-targets -- -D warnings
```

### 运行本地浏览器预览

```bash
cargo run -p rs-preview
```

`rs-preview` 默认仅绑定本地回环地址 **`127.0.0.1:3000`**（每次启动生成 CSPRNG 令牌并注入 `index.html`）以托管 `ui/dist/`。可通过 `PORT=8080` 或 `RS_MANAGER_UI_DIST=/path/to/dist` 覆盖端口与静态目录。非回环绑定默认禁用，必须显式设置 `RS_PREVIEW_HOST`、`RS_PREVIEW_ALLOW_REMOTE=1` 与非空 `RS_PREVIEW_TOKEN` 才可启用（远程模式下 Shell/提权接口保持禁用，除非额外设置 `RS_PREVIEW_ENABLE_SHELL=1`）。

### Playwright 视觉与布局审计

在 `http://127.0.0.1:3000` 启动 `rs-preview` 后运行：

```bash
python3 scripts/visual_audit.py \
  --url http://127.0.0.1:3000 \
  --strict
```

未指定 `--out-dir` 时，脚本会通过 `mkdtemp` 自动创建 `0700` 权限的私有临时输出目录。它会在手机竖屏（`390x844`、`412x915` 深色/浅色）、侧边抽屉、上下文操作表、多选底栏、横屏（`844x390`）和桌面端（`1280x800`）视口下采集 2x DPR 截图，并断言零控制台/页面错误、零水平溢出、50/50 分栏几何比例及零底栏重叠。

### 构建签名版 Android Release APK

需要 **Java 21**、**Android SDK**（`platforms;android-35`、`platforms;android-36`、`build-tools;35.0.0`）、**Android NDK 27+**、Rust `aarch64-linux-android` 编译目标以及 **Tauri CLI v2**（`@tauri-apps/cli@2.13.1`）：

```bash
rustup target add aarch64-linux-android
npm install -g @tauri-apps/cli@2.13.1

# 1. 构建前端
cd ui && npm ci && npm run build && cd ..

# 2. 初始化 Android 工程并应用清单、Gradle、FileProvider、Shizuku 与 MainActivity 补丁
./scripts/init-android.sh

# 3. 构建 arm64-v8a Release APK
cd crates/rs-tauri
tauri android build --apk --target aarch64 -- --locked
```

构建完成后，对生成的 Release APK 执行 `zipalign -f -p 4` 与 `apksigner sign --v1-signing-enabled true --v2-signing-enabled true`（通过 `env:` 环境变量传递密钥库密码）。

**CI 预构建发布包与完整性校验：** 每次推送到 `main` 或手动触发 [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml) 都会自动构建、对齐、签名、校验并将 `rs-manager-v0.1.0-arm64.apk` 与 `SHA256SUMS.txt`（附带签名证书 SHA-256 指纹与签名模式说明）发布至 GitHub 滚动版本 [`latest-apk`](https://github.com/Faird1/RS-Manager/releases/tag/latest-apk)。下载后可使用 `sha256sum -c SHA256SUMS.txt` 和 `apksigner verify --print-certs rs-manager-v0.1.0-arm64.apk` 验证文件与签名。

完整的 SDK/NDK 配置与签名密钥说明请参阅 [docs/ANDROID_BUILD.md](docs/ANDROID_BUILD.md)。

---

## Android 权限与 Shizuku 配置

| 权限 / 组件 | 用途说明 |
| :--- | :--- |
| `MANAGE_EXTERNAL_STORAGE` | 在 Android 11+（API 30+）上读写共享内部存储（`/storage/emulated/0`）。 |
| `READ_EXTERNAL_STORAGE`（`maxSdkVersion="32"`）/ `WRITE_EXTERNAL_STORAGE`（`maxSdkVersion="29"`） | 在较旧 Android 版本上按上限范围申请外部存储权限。 |
| `REQUEST_INSTALL_PACKAGES` | 调用 Android 系统安装器安装本地、已修改或已合并的 `.apk` 文件。 |
| `QUERY_ALL_PACKAGES` | 在 Android 11+ 上通过 `PackageManager` 枚举已安装应用以进行检查与 APK 提取。 |
| `INTERNET` / `ACCESS_WIFI_STATE` | 支持 WebDAV/FTP 远程客户端与本地 Wi-Fi HTTP 文件传输服务器。 |
| `androidx.core.content.FileProvider` | 严格限定外部存储与 `cache/shared/` 临时暂存区的 `content://` URI 分享（禁止暴露应用私有数据目录），用于“打开方式”、系统分享面板和 APK 安装 Intent。 |
| `rikka.shizuku.ShizukuProvider` | 提供 Shizuku API `13.1.5` 授权与无 Root 高权限命令执行所需的 Binder IPC 端点（`INTERACT_ACROSS_USERS_FULL`）。 |

如需启用 Shizuku，请先安装并启动 [Shizuku](https://shizuku.rikka.app/) 服务（通过无线调试或 ADB），随后在 RS Manager 中打开 **设置 → 特权访问** 并授予 Shizuku 权限。

---

## 技术文档

- [安全策略与威胁模型（英文）](SECURITY.md) — 漏洞报告流程、各层安全边界（`rs-preview`、Wi-Fi 传输、密钥库、Android WebView/FileProvider）、纯 Rust 供应链与 APK 校验。
- [架构说明（英文）](docs/ARCHITECTURE.md) — 工作区划分、VFS 路径路由、纯 Rust 约束与 Android WebView 桥接。
- [APK 工具集参考（英文）](docs/APK_TOOLKIT.md) — AXML、ARSC、DEX/Smali、zipalign、v1/v2 签名与密钥库存储实现细节。
- [Android 构建与发布指南（英文）](docs/ANDROID_BUILD.md) — 本地 SDK/NDK 配置、`init-android.sh` 补丁、Release 签名与 GitHub Actions 工作流。
- [权限、Shizuku 与 Root（英文）](docs/SHIZUKU_ROOT.md) — 存储权限模型、Shizuku API `13.1.5` 配置与 Root（`su`）行为说明。
- [贡献指南（英文）](CONTRIBUTING.md) — 开发流程、测试规范、Clippy 检查与 Playwright 视觉审计。
