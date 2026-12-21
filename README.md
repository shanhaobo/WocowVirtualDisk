# WocowVirtualDisk

Windows 虚拟磁盘管理器（**Tauri v2 + Rust 原生单文件便携版**），支持 **VHDX / VHD / ISO** 镜像的创建、管理、挂载、离线文件索引、跨盘秒搜、多线程高速传输与静默只读预览，内置 **简体中文 / English / 日本語 / Français / Español** 五国语言。

## 核心特性

- **极速启动 & 真正单文件便携**：基于 **Tauri v2 (Rust + 系统 WebView2)** 构建，内嵌编译好的原生 `WocowDiskHelper.exe`，无需 NSIS 启动解压、零安装依赖，双击毫秒级秒开；配置、元数据与 SQLite 文件索引统一保存在程序同级 `data/` 目录。
- **原生 C# 辅助引擎（零 PowerShell / 零 Hyper-V 依赖）**：内置 `WocowDiskHelper.exe` 直接调用 Windows 原生 `virtdisk.dll` 与存储 WMI，兼容所有 Windows 10/11（含家庭版与未开启 Hyper-V 的电脑）。
- **权限分离免 UAC**：主界面以普通用户权限运行（保证拖放和系统默认程序打开正常）；点击顶部「启用免 UAC 后台服务」可将 `WocowDiskHelper.exe` 部署至 `data/helper/` 并注册计划任务，实现日常挂载/静默预览免弹窗及开机自动挂载。
- **基础 / 高级渐进式分层**：
  - **基础操作**：一键挂载/卸载、记忆偏好盘符、只读挂载、开机自动挂载、快速新建虚拟盘（显式展示动态扩展 vs 固定大小优缺点）、备注与标签。
  - **高级操作（显眼折叠区）**：动态盘空间压缩/回收、在线扩容并自动扩展分区、挂载到任意 NTFS 目录路径、镜像克隆与格式转换（`VHD ↔ VHDX`、`动态 ↔ 固定`）。
- **混合文件预览与离线秒搜**：
  - **离线索引快照**：基于内置 SQLite（`rusqlite`），挂载后后台线程异步建立目录索引（带进度条、取消与忽略目录规则），离线时可秒开目录树、查看文件夹体积占比并进行跨盘全局文件搜索。
  - **静默只读预览**：未挂载时可一键无盘符只读挂载预览（不占用盘符、不污染资源管理器），支持文本/代码/图片内嵌预览与一键拷出，退出预览或退出软件自动卸载。
- **高速数据迁移**：内置多线程 Robocopy 引擎（支持差异同步/复制/移动/镜像、SMB 压缩、非缓冲 I/O 与实时速度/进度统计）。
- **内置 HTTP / WebDAV 局域网共享**：支持将**任意本地盘符（`C:`、`D:`、U 盘/移动硬盘）、任意本地目录或已挂载虚拟磁盘**一键开启局域网共享，支持浏览器/手机直接访问与流式播放（HTTP Range）、网页拖拽上传、完整 WebDAV 挂载、只读/读写权限切换、自定义端口与 Basic Auth 密码保护、卸载自动停止及挂载/启动自动恢复。
- **多语言支持**：支持自动跟随系统语言，并可在顶栏或设置中随时切换简体中文、English、日本語、Français、Español（托盘菜单同步切换）。

## 开发与打包

需要安装 **Node.js 22+**、**Rust (stable MSVC)** 及 Windows 自带 Edge WebView2 运行时。

```bash
# 安装前端依赖
npm install

# 开发模式（Vite 热重载 + Tauri 原生窗口）
npm run dev

# 类型检查与 Rust 自动化测试
npm run typecheck
npm test

# 打包单文件便携 exe（输出至 release/WocowVirtualDisk-2.1.0-x64.exe）
npm run dist
```
