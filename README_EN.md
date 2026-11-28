<div align="center">
  <img src="./docs/logo.svg" alt="Fork Manager Logo" width="110" />
  <h1>Fork Manager</h1>
</div>

---

<div align="center">

*A local-first visual console for **bulk-managing GitHub forks** — upstream sync, workflows, Release mirroring, and Actions secrets.*

Available as both a Node.js web app and a Tauri desktop app, powered by the [GitHub CLI](https://cli.github.com/) — see [Usage](#usage).

<p>
  <img src="https://img.shields.io/badge/Platform-Windows-0078D4?style=flat-square&amp;logo=windows&amp;logoColor=white" alt="Windows" />
  <img src="https://img.shields.io/badge/Platform-macOS-000000?style=flat-square&amp;logo=apple&amp;logoColor=white" alt="macOS" />
  <img src="https://img.shields.io/badge/Platform-Linux-FCC624?style=flat-square&amp;logo=linux&amp;logoColor=black" alt="Linux" />
</p>

<p>
  <a href="./README.md">简体中文</a> &middot;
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

## Screenshots

The main console: login status and repository statistics at the top, global defaults in the middle, and the repository list with bulk-operation entry points below.

![Fork Manager main console](./docs/screenshots/01-dashboard.png)

<details>
<summary>Click to expand more screenshots</summary>

**Single-repository configuration** — auto-detects the upstream; install the workflow, set the secret, and sync individually, or do it all in one click:

![Single-repository configuration dialog](./docs/screenshots/04-config-dialog.png)

**Repository details** — workflow / secret / Release status, latest commits, and the full run history with multi-select delete and clear-all:

![Repository details dialog](./docs/screenshots/05-detail-dialog.png)

</details>

## Row Actions

Every repository row provides five shortcut buttons covering the full workflow from inspection to sync:

![Repository row action buttons](./docs/screenshots/06-row-actions.png)

| Button | What it does |
| --- | --- |
| **Check** | Reads the repository overview and compares missing releases against upstream |
| **Log** | Views this repository's dedicated activity log |
| **Configure** | Installs the workflow, sets the secret, syncs, or configures in one click |
| **Details** | Views full status and the complete run history |
| **Sync** | Triggers the GitHub Actions upstream sync |

### Check

Reads the repository overview (workflow installed, secret configured, default branch, latest commit) and compares missing releases against upstream, showing the results in a dialog.

![Check results dialog](./docs/screenshots/07-check-dialog.png)

### Log

Opens the repository-specific project log, showing only this repository's activity for focused troubleshooting.

![Project log dialog](./docs/screenshots/09-log-dialog.png)

### Configure

Opens the single-repository configuration dialog: auto-detects the upstream, and lets you install/update the workflow, set the Actions secret, sync manually, or use "Configure and sync in one click" to do it all.

![Single-repository configuration dialog](./docs/screenshots/04-config-dialog.png)

### Details

Shows full repository information — workflow / secret / Release status, latest commit, and the run history of all workflows (with multi-select delete and clear-all).

![Repository details dialog](./docs/screenshots/05-detail-dialog.png)

### Sync

Triggers the GitHub Actions upstream sync directly, with a dialog showing live progress. A snapshot tag is created before syncing; you can follow the background progress on the Actions page and roll back if needed.

![Sync progress dialog](./docs/screenshots/08-sync-dialog.png)

## Features

- **Multiple GitHub sign-in options**: GitHub OAuth, Device Flow, Copilot OAuth, Personal Access Token (PAT), local `gh` CLI, or imported token.
- **Repository overview**: List all Fork and original repositories under your account, with 11 sorting options (name, type, last updated, latest run, missing releases, workflow/secret status, and more).
- **Status inspection**: One-click checks of each repository's upstream, default branch, whether the workflow is installed, whether the secret is set, missing releases, and recent run history.
- **Install / update sync workflow**: Generate `sync-upstream.yml` from a template and push it to the repository, with a customizable upstream, branch, Release sync mode, and snapshot tag prefix.
- **Sync upstream**: Trigger GitHub Actions manually; a snapshot tag is created automatically before merging the upstream branch, so you can roll back at any time.
- **Release mirroring**: Sync all missing releases, only the latest, or none — copying release notes and assets along with them.
- **Actions secret management**: Set and list repository Actions secrets. The PAT is used for the current operation only and is never written to disk.
- **Bulk operations**: Inspect, set secrets, install, and sync multiple repositories at once, plus a "configure and sync in one click" shortcut.
- **Run history**: View runs from all workflows, with multi-select delete and clear-all (performs real deletions on GitHub, with a confirmation prompt).
- **Safe and controllable**: Configuration can be genuinely cancelled (terminating the background `gh` process); closing a dialog does not interrupt a running task, and logs stay visible.

## Tech Stack

| Edition | Directory | Stack |
| --- | --- | --- |
| Web | `fork_manager-web/` | Node.js built-in `http` module, zero runtime framework dependencies; plain HTML/CSS/JS frontend |
| Desktop | `fork_manager-desktop/` | Tauri 2 + Rust (backend commands); frontend shared with the web edition, bridged through an adapter layer `tauri.js` |

The API endpoints of both editions map one-to-one: the desktop edition replaces the web HTTP endpoints with Rust commands, while the rest of the UI logic stays identical.

All GitHub operations go through the [`gh` CLI](https://cli.github.com/) under the hood, so you don't need to handle low-level API details yourself.

## Project Structure

```
fork_manager/
├── README.md                  # This document (English)
├── README_EN.md               # English README
├── LICENSE                    # GPL-3.0 license
├── .github/workflows/         # Release pipelines (tag/manual, three platforms)
├── docs/
│   ├── logo.svg               # Logo used at the top of the READMEs
│   └── screenshots/           # UI screenshots used in the READMEs
├── fork_manager-web/          # Web edition
│   ├── server.js              # Node.js server and API
│   ├── package.json
│   ├── public/                # Frontend assets
│   └── templates/             # sync-upstream.yml template
└── fork_manager-desktop/      # Tauri desktop edition
    ├── server.js              # Local server for development/debugging
    ├── package.json
    ├── public/                # Frontend assets (incl. tauri.js adapter)
    ├── templates/            # Workflow template (embedded at compile time)
    └── src-tauri/            # Rust sources and Tauri config
        ├── src/               # commands.rs / lib.rs / main.rs
        ├── .cargo/config.toml # Linker configuration
        └── tauri.conf.json
```

## Quick Start

### Prerequisites

- [Node.js](https://nodejs.org/) 18+ (20+ recommended)
- [GitHub CLI](https://cli.github.com/) `gh`, signed in via `gh auth login` (requires `repo` and `workflow` scopes)
- For the desktop edition: [Rust](https://www.rust-lang.org/) 1.77.2+ and [Tauri 2 system prerequisites](https://v2.tauri.app/start/prerequisites/)

### Run the Web Edition

```bash
cd fork_manager-web
npm start
```

Open <http://127.0.0.1:8765> in your browser. It listens on `127.0.0.1` by default; the port and host can be changed with environment variables (see below).

### Run the Desktop Edition

```bash
cd fork_manager-desktop
npm install
npm run tauri:dev     # Development mode
npm run tauri:build   # Build installer (NSIS)
```

Frontend assets are embedded into the executable at build time, so after editing files under `public/` you need to re-run `tauri:build` for changes to take effect.

## Configuration

The web server is configured through environment variables (most sign-in logic in the desktop edition is implemented in Rust and does not rely on these):

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8765` | Listening port |
| `HOST` | `127.0.0.1` | Listening address |
| `GITHUB_CLIENT_ID` | empty | OAuth App Client ID |
| `GITHUB_CLIENT_SECRET` | empty | OAuth App Client Secret |
| `GITHUB_OAUTH_REDIRECT_URI` | `http://127.0.0.1:<PORT>/auth/callback` | OAuth callback URL |
| `GITHUB_DEVICE_CLIENT_ID` | same as `GITHUB_CLIENT_ID` | Client ID for Device Flow |
| `GITHUB_DEVICE_SCOPE` | `repo workflow read:user` | Scope requested by Device Flow |

If you don't configure the OAuth variables, you can still sign in using the local `gh` CLI or by pasting a PAT.

## Usage

1. **Sign in**: Click "GitHub Login" in the top-right and choose a method (OAuth authorization / Token JSON / local import; Device Flow and local gh CLI are also supported).

   ![Add a GitHub account](./docs/screenshots/02-login-dialog.png)
2. **Refresh repositories**: Repositories are fetched after sign-in; the list distinguishes forks from originals, and the "Sort" dropdown lets you pick a sorting rule.
3. **Set global defaults** (optional): Fill in the default upstream, branch, secret name, workflow path, snapshot tag prefix, and Release sync mode to reuse across bulk operations.
4. **Configure a single repository**: Click "Select / Configure" on a row to inspect and, as needed, install the workflow, set the secret, and sync from the dialog — or use "Configure and sync in one click" to do it all automatically.
5. **Bulk operations**: Select multiple repositories, click "Bulk operations / logs", and inspect, set secrets, install, or sync them together. The activity log on the right shows progress in real time.

   ![Bulk operations and logs](./docs/screenshots/03-batch-operations.png)
6. **View run history**: Open a repository's details to review runs from all workflows and clean them up as needed.
7. **Roll back**: Each sync creates a tag using the snapshot tag prefix; to roll back, use `git reset --hard <snapshot-tag>`.

> Tip: The PAT used to set an Actions secret is passed to `gh` for the current operation only and is never saved to disk or written to logs. It needs write permissions for `Contents` and `Workflows`.

## Security & Privacy

- All GitHub operations run locally through `gh`/OAuth; tokens are kept in process memory (7-day session lifetime) and are never written to disk.
- The desktop edition pins the WebView2 data directory to `.workbuddy/webview-data` inside the project, avoiding writes to the system user profile.
- Deleting run records is a real, irreversible GitHub operation; the UI includes a confirmation step, so use it with care.
- This project is intended for local use and listens on `127.0.0.1` by default — do not expose it directly to the public internet.

## Releases

The desktop app is built and published automatically via GitHub Actions for Windows, macOS, and Linux. The release workflow is adapted from [SoundFlow](https://github.com/fengjay01/SoundFlow) and simplified for this project.

### Installers

| Platform | Architecture | Artifact |
| --- | --- | --- |
| Windows | x64 | `ForkManager-<version>-windows-x64-setup.exe` (NSIS installer) |
| macOS | arm64 (Apple Silicon) | `ForkManager-<version>-macos-arm64.dmg` |
| Linux | x64 | `ForkManager-<version>-linux-x64.AppImage` |

Each release also includes a `SHA256SUMS.txt` checksum file.

### How to trigger a release

The entry point is `.github/workflows/release.yml`, with two trigger options:

1. **Push a tag** (recommended): pushing a `v*` tag (e.g. `v0.1.0`) builds all three platforms and publishes a prerelease:

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

2. **Manual dispatch**: on the repository's Actions page, select the `Release` workflow and click "Run workflow", then fill in the version, target platform (`all` / `windows` / `macos` / `linux`), and release type (`build-only` to build without publishing / `prerelease` / `stable`).

Before building, `preflight` validates the version (semantic versioning) and target. Each platform builds independently in parallel; a failure on any platform prevents the release from being published. The source version is kept in sync across `fork_manager-desktop/package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, and `Cargo.lock`.

> Note: The Windows build currently sets the WebView2 data directory three levels above the executable. This works in development but may be unwritable when installed under `Program Files`. A future version will move it to the user data directory.

## License

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)**. See [LICENSE](./LICENSE) for the full text.

In short: you are free to use, modify, and distribute this project, but derivative works that are distributed must also be open-sourced under GPL-3.0, with copyright and license notices preserved. The software is provided "as is", without any warranty. Refer to the LICENSE file for the complete terms.

---

Copyright (c) 2026 fengjay01. Licensed under GPL-3.0.
