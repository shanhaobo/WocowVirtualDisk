# WocowVirtualDisk

Windows 虚拟磁盘管理器（单文件便携版），支持 **VHDX / VHD / ISO** 镜像的创建、管理、挂载、离线文件索引、跨盘秒搜与静默只读预览，内置 **简体中文 / English / 日本語 / Français / Español** 五国语言。

## 核心特性

- **单文件便携运行**：通过 `electron-builder --win portable` 打包为单个可执行文件 `WocowVirtualDisk-1.0.0-x64.exe`，配置、元数据与 SQLite 文件索引统一保存在程序同级 `data/` 目录。
- **原生 C# 辅助引擎（零 PowerShell / 零 Hyper-V 依赖）**：内置编译的 `WocowDiskHelper.exe` 直接调用 Windows 原生 `virtdisk.dll` 与存储 WMI，兼容所有 Windows 10/11（含家庭版与未开启 Hyper-V 的电脑）。
- **权限分离免 UAC**：主界面以普通用户权限运行（保证拖放和系统默认程序打开正常）；点击顶部「启用免 UAC 后台服务」可将 `WocowDiskHelper.exe` 部署至 `data/helper/` 并注册计划任务，实现日常挂载/静默预览免弹窗及开机自动挂载。
- **基础 / 高级渐进式分层**：
  - **基础操作**：一键挂载/卸载、记忆偏好盘符、只读挂载、开机自动挂载、快速新建虚拟盘（显式展示动态扩展 vs 固定大小优缺点）、备注与标签。
  - **高级操作（显眼折叠区）**：动态盘空间压缩/回收、在线扩容并自动扩展分区、挂载到任意 NTFS 目录路径、镜像克隆与格式转换（`VHD ↔ VHDX`、`动态 ↔ 固定`）。
- **混合文件预览与离线秒搜**：
  - **离线索引快照**：基于内置 SQLite（`node:sqlite`），挂载后后台异步建立目录索引（带进度条、取消与忽略目录规则），离线时可秒开目录树、查看文件夹体积占比并进行跨盘全局文件搜索。
  - **静默只读预览**：未挂载时可一键无盘符只读挂载预览（不占用盘符、不污染资源管理器），支持文本/代码/图片内嵌预览与一键拷出，退出预览或退出软件自动卸载。
- **多语言支持**：支持自动跟随系统语言，并可在顶栏或设置中随时切换简体中文、English、日本語、Français、Español（托盘菜单同步切换）。

## 开发与打包

```bash
# 安装依赖
npm install

# 编译原生辅助程序、主进程与前端
npm run build

# 类型检查与测试
npm run typecheck
npm test

# 打包单文件便携 exe（输出至 release/WocowVirtualDisk-1.0.0-x64.exe）
npm run dist
```
