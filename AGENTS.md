# WocowVirtualDisk Project Rules

## 版本号规范 (`Major.Minor.Build`)

项目所有版本号文件（`package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`）必须始终保持一致，并严格遵循以下三级版本号规则：

1. **主版本号 (`Major`) — 仅由用户指定**
   - 未经用户明确指令，**严禁**擅自递增或修改主版本号。
   - 当用户指定升级主版本号时，后面的次版本号与 build 版本号全部刷新归 `0`（`Major.0.0`），随后执行首次 build 自动递增为 `Major.0.1`。

2. **次版本号 (`Minor`) — 每次新增功能时递增**
   - 每当添加新功能（feature）时，次版本号 `+1`，同时后面的 `build` 版本号刷新归 `0`（可运行 `npm run version:feature`，将版本置为 `Major.(Minor+1).0`）。
   - 随后执行编译打包时，`build` 版本号自动 `+1`，因此新功能版本的首个编译产物从 `.1` 开始（例如 `2.2.x` 新增功能并编译后为 `2.3.1`）。

3. **构建版本号 (`Build`) — 每次修复 Bug 或执行一次 Build 时递增**
   - 每当修复 Bug 或执行一次本地编译打包（`npm run build` / `npm run dist`）时，`build` 版本号自动 `+1`（由 `node scripts/version.mjs build --if-local` 自动同步所有版本文件）。
   - 因为前面任一版本号变化都会将后续位刷新为 `0`，且只要执行一次 build 就会 `+1`，所以实际编译产出的版本号基本都从 `.1` 开始（如 `2.3.1`、`2.3.2`、`2.4.1`）。
   - 在 GitHub Actions CI/Release 环境（`CI=true` / `GITHUB_ACTIONS=true`）或设置 `WVD_NO_BUMP=1` 时，构建脚本不会重复自增版本号，保证与 Git Tag 一致。
