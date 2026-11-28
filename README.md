<div align="center">
  <img src="./docs/logo.svg" alt="Fork Manager Logo" width="110" />
  <h1>Fork Manager</h1>
</div>

---

<div align="center">

*一个本地优先的可视化控制台，用于**批量管理 GitHub fork** 的上游同步、workflow、Release 镜像与 Actions 密钥。*

提供 Web 与 Tauri 桌面双形态，由 [GitHub CLI](https://cli.github.com/) 驱动 —— 详见[使用说明](#使用说明)。

<p>
  <img src="https://img.shields.io/badge/Platform-Windows-0078D4?style=flat-square&amp;logo=windows&amp;logoColor=white" alt="Windows" />
  <img src="https://img.shields.io/badge/Platform-macOS-000000?style=flat-square&amp;logo=apple&amp;logoColor=white" alt="macOS" />
  <img src="https://img.shields.io/badge/Platform-Linux-FCC624?style=flat-square&amp;logo=linux&amp;logoColor=black" alt="Linux" />
</p>

<p>
  <a href="./README_EN.md">English</a> &middot;
  <a href="https://github.com/krisfengx/Fork-Manager">GitHub</a> &middot;
  <a href="https://github.com/krisfengx/Fork-Manager/issues">Issues</a> &middot;
  <a href="https://github.com/krisfengx/Fork-Manager/releases">Releases</a> &middot;
  <a href="./LICENSE">License</a>
</p>

<p>
  <img src="https://img.shields.io/badge/TAURI-2-24AABD?style=flat-square&amp;logo=tauri&amp;logoColor=white" alt="Tauri 2" />
  <img src="https://img.shields.io/badge/Node.js-22-339933?style=flat-square&amp;logo=node.js&amp;logoColor=white" alt="Node.js 22" />
  <img src="https://img.shields.io/badge/Rust-1.77%2B-DEA584?style=flat-square&amp;logo=rust&amp;logoColor=black" alt="Rust 1.77+" />
  <img src="https://img.shields.io/badge/JavaScript-ES6-F7DF1E?style=flat-square&amp;logo=javascript&amp;logoColor=black" alt="JavaScript ES6" />
  <img src="https://img.shields.io/badge/License-GPL--3.0-4C1?style=flat-square&amp;logo=gnu&amp;logoColor=white" alt="GPL-3.0" />
</p>

</div>

---

## 界面预览

主控制台：顶部显示登录状态与仓库统计，中部为全局默认值设置，下方是仓库列表与批量操作入口。

![Fork Manager 主控制台](./docs/screenshots/01-dashboard.png)

<details>
<summary>点击展开更多界面截图</summary>

**单仓库配置** —— 自动识别上游仓库，可逐项安装 workflow、设置密钥、同步，或一键完成：

![单仓库配置弹窗](./docs/screenshots/04-config-dialog.png)

**仓库详情** —— 展示 workflow / secret / Release 状态、最近提交及全部运行记录，支持多选删除与一键清除：

![仓库详情弹窗](./docs/screenshots/05-detail-dialog.png)

</details>

## 仓库行操作

仓库列表中每一行都提供五个快捷操作按钮，覆盖从检查到同步的完整流程：

![仓库行操作按钮](./docs/screenshots/06-row-actions.png)

| 按钮 | 作用 |
| --- | --- |
| **检查** | 读取仓库概览并对比上游 Release 缺失情况 |
| **日志** | 查看该仓库专属的操作日志 |
| **配置** | 安装 workflow、设置密钥、同步或一键配置 |
| **详情** | 查看完整状态与全部运行记录 |
| **同步** | 触发 GitHub Actions 同步上游 |

### 检查

读取仓库概览（workflow 是否安装、secret 是否设置、默认分支、最近提交），并对比上游 Release 的缺失情况，在弹窗中展示检查结果。

![检查结果弹窗](./docs/screenshots/07-check-dialog.png)

### 日志

打开该仓库的专属项目日志，只显示这一个仓库的操作记录，便于单独排查。

![项目日志弹窗](./docs/screenshots/09-log-dialog.png)

### 配置

打开单仓库配置弹窗：自动识别上游仓库，可分别安装 / 更新 workflow、设置 Actions 密钥、手动同步，或使用「一键配置并同步」自动完成整套流程。

![单仓库配置弹窗](./docs/screenshots/04-config-dialog.png)

### 详情

查看仓库完整信息——workflow / secret / Release 状态、最近提交，以及全部 workflow 的运行记录（支持多选删除与一键清除）。

![仓库详情弹窗](./docs/screenshots/05-detail-dialog.png)

### 同步

直接触发 GitHub Actions 同步上游，弹窗实时显示同步进度；同步前会自动打快照 tag，可在 Actions 页面查看后台进度并按需回滚。

![同步进度弹窗](./docs/screenshots/08-sync-dialog.png)

## 功能特性

- **多方式登录 GitHub**：GitHub OAuth、Device Flow、Copilot OAuth、Personal Access Token（PAT）、本机 `gh` CLI、导入 token。
- **仓库总览**：列出当前账号下的 Fork 与原创仓库，支持 11 种排序方式（名称、类型、更新时间、最近运行、Release 缺失情况、workflow/secret 状态等）。
- **状态检查**：一键检查每个仓库的上游仓库、默认分支、workflow 是否安装、secret 是否设置、Release 缺失情况与最近运行记录。
- **安装 / 更新同步工作流**：通过模板生成 `sync-upstream.yml` 并推送到仓库，支持自定义上游、分支、Release 同步模式与快照 tag 前缀。
- **同步上游**：手动触发 GitHub Actions，合并上游分支前自动打快照 tag，可随时回滚。
- **Release 镜像**：支持同步全部缺失 Release、仅最新 Release 或不同步，连同 Release 说明与附件一起复制。
- **Actions 密钥管理**：设置并列出仓库的 Actions secrets；PAT 仅本次使用、不会写入磁盘。
- **批量操作**：批量检查、批量设置密钥、批量安装、批量同步，以及「一键配置并同步」。
- **运行记录**：查看全部 workflow 的运行历史，支持多选删除与一键清空（真实删除 GitHub 上的运行记录，操作前会二次确认）。
- **安全可控**：配置过程支持真正的取消（终止后台 `gh` 进程）；关闭弹窗不会中断正在执行的任务，日志持续可见。

## 技术栈

| 形态 | 目录 | 技术 |
| --- | --- | --- |
| Web 版 | `fork_manager-web/` | Node.js 原生 `http` 模块，零运行时框架依赖，前端为原生 HTML/CSS/JS |
| 桌面版 | `fork_manager-desktop/` | Tauri 2 + Rust（后端命令），前端与 Web 版共用，通过 `tauri.js` 适配层桥接 |

两端 API 端点一一对应，桌面版用 Rust 命令替代 Web 版的 HTTP 接口，其余界面逻辑保持一致。

底层所有 GitHub 操作都通过 [`gh` CLI](https://cli.github.com/) 完成，因此无需自行管理复杂的 API 细节。

## 目录结构

```
fork_manager/
├── README.md                  # 本文档（中文）
├── README_EN.md               # English README
├── LICENSE                    # GPL-3.0 协议
├── .github/workflows/         # 发布流水线（tag / 手动触发，三平台构建）
├── docs/
│   ├── logo.svg               # README 顶部 logo
│   └── screenshots/           # README 使用的界面截图
├── fork_manager-web/          # Web 版
│   ├── server.js              # Node.js 服务与 API
│   ├── package.json
│   ├── public/                # 前端页面
│   └── templates/             # sync-upstream.yml 模板
└── fork_manager-desktop/      # Tauri 桌面版
    ├── server.js              # 开发调试用的本地服务
    ├── package.json
    ├── public/                # 前端页面（含 tauri.js 适配层）
    ├── templates/            # workflow 模板（编译期嵌入）
    └── src-tauri/            # Rust 源码与 Tauri 配置
        ├── src/               # commands.rs / lib.rs / main.rs
        ├── .cargo/config.toml # 链接器配置
        └── tauri.conf.json
```

## 快速开始

### 前置要求

- [Node.js](https://nodejs.org/) 18+（推荐 20+）
- [GitHub CLI](https://cli.github.com/) `gh`，并完成登录：`gh auth login`（需要 `repo` 与 `workflow` 权限）
- 桌面版额外需要 [Rust](https://www.rust-lang.org/) 1.77.2+ 与 [Tauri 2 的系统依赖](https://v2.tauri.app/start/prerequisites/)

### 运行 Web 版

```bash
cd fork_manager-web
npm start
```

浏览器打开 <http://127.0.0.1:8765>。默认只监听本机地址 `127.0.0.1`，端口和监听地址可用环境变量调整（见下）。

### 运行桌面版

```bash
cd fork_manager-desktop
npm install
npm run tauri:dev     # 开发模式
npm run tauri:build   # 构建安装包（NSIS）
```

前端资源在构建时嵌入可执行文件，修改 `public/` 下的文件后需要重新 `tauri:build` 才能生效。

## 配置

Web 服务通过环境变量配置（桌面版大部分登录逻辑在 Rust 端实现，不依赖这些变量）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8765` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `GITHUB_CLIENT_ID` | 空 | OAuth App 的 Client ID |
| `GITHUB_CLIENT_SECRET` | 空 | OAuth App 的 Client Secret |
| `GITHUB_OAUTH_REDIRECT_URI` | `http://127.0.0.1:<PORT>/auth/callback` | OAuth 回调地址 |
| `GITHUB_DEVICE_CLIENT_ID` | 同 `GITHUB_CLIENT_ID` | Device Flow 使用的 Client ID |
| `GITHUB_DEVICE_SCOPE` | `repo workflow read:user` | Device Flow 申请的权限范围 |

如果不配置 OAuth 变量，仍可使用本机 `gh` CLI 或直接粘贴 PAT 登录。

## 使用说明

1. **登录**：点击右上角「GitHub 登录」，在弹窗中选择合适的方式（OAuth 授权 / Token JSON / 本地导入，也支持 Device Flow 与本机 gh CLI）。

   ![添加 GitHub 账号](./docs/screenshots/02-login-dialog.png)
2. **刷新仓库**：登录后自动拉取仓库列表；列表区分 Fork 与原创仓库，可用「排序」下拉选择排序规则。
3. **设置全局默认值**（可选）：在顶部填写默认上游仓库、分支、secret 名、workflow 路径、快照 tag 前缀与 Release 同步模式，供批量操作复用。
4. **配置单个仓库**：点击某行的「选择 / 配置」，在弹窗中检查并按需安装 workflow、设置密钥、同步；也可用「一键配置并同步」自动完成整套流程。
5. **批量操作**：勾选多个仓库后，点击「批量操作 / 日志」，在弹窗中统一检查、设密钥、安装或同步，右侧总日志实时显示进度。

   ![批量操作与日志](./docs/screenshots/03-batch-operations.png)
6. **查看运行记录**：打开仓库详情，查看全部 workflow 的运行历史并按需清理。
7. **回滚**：每次同步前会用快照 tag 前缀打 tag，需要回滚时用 `git reset --hard <快照tag>`。

> 提示：设置 Actions secret 所用的 PAT 只在本次操作中传给 `gh`，不会保存到磁盘或写入日志；PAT 需要 `Contents` 与 `Workflows` 的写权限。

## 安全与隐私

- 所有 GitHub 操作均在本机通过 `gh`/OAuth 完成，token 保存在进程内存中（会话有效期 7 天），不落盘。
- 桌面版将 WebView2 数据目录固定到项目内的 `.workbuddy/webview-data`，避免写入系统盘用户目录。
- 删除运行记录属于不可逆的真实 GitHub 操作，界面已加入确认步骤，请谨慎使用。
- 本项目仅供本地使用，默认监听 `127.0.0.1`，请勿直接暴露到公网。

## 发布版本

桌面端通过 GitHub Actions 自动构建并发布，支持 Windows / macOS / Linux 三大平台。发布流程参考 [SoundFlow](https://github.com/fengjay01/SoundFlow) 的 workflow 结构并针对本项目精简。

### 安装包

| 平台 | 架构 | 产物 |
| --- | --- | --- |
| Windows | x64 | `ForkManager-<版本>-windows-x64-setup.exe`（NSIS 安装器） |
| macOS | arm64 (Apple Silicon) | `ForkManager-<版本>-macos-arm64.dmg` |
| Linux | x64 | `ForkManager-<版本>-linux-x64.AppImage` |

每个发布还附带 `SHA256SUMS.txt` 校验文件。

### 如何触发发布

入口为 `.github/workflows/release.yml`，有两种触发方式：

1. **推送 tag**（推荐）：推送 `v*` 标签（如 `v0.1.0`）即自动构建三平台并发布为预发布版本：

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

2. **手动触发**：在仓库 Actions 页面选择 `Release` 工作流，点击 "Run workflow"，填写版本号、目标平台（`all` / `windows` / `macos` / `linux`）与发布类型（`build-only` 仅构建不发布 / `prerelease` 预发布 / `stable` 正式版）。

发布前 `preflight` 会校验版本号（语义化版本）与目标平台；构建阶段各平台独立并行，任一平台失败都不会发布 Release。源码版本号在 `fork_manager-desktop/package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`（及 `Cargo.lock`）中保持同步。

> 注意：当前 Windows 版把 WebView2 数据目录设在可执行文件上三级目录。开发环境位于项目内正常，但安装到 `Program Files` 后该目录可能不可写。后续版本将改为写入用户数据目录。

## 协议

本项目采用 **GNU General Public License v3.0 (GPL-3.0)** 开源协议，详见 [LICENSE](./LICENSE)。

简单来说：你可以自由使用、修改和分发本项目，但基于本项目的衍生作品在分发时必须同样以 GPL-3.0 开源，并保留版权与协议声明；本软件按「原样」提供，不提供任何担保。完整条款以 LICENSE 文件为准。

---

Copyright (c) 2026 fengjay01. Licensed under GPL-3.0.
