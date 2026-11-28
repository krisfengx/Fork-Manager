use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

/// 当前会话使用的 GitHub token（PAT 登录后设置；为空则用本机 gh CLI 已登录态）
static SESSION_TOKEN: Mutex<Option<String>> = Mutex::new(None);
static SESSION_USER: Mutex<Option<serde_json::Value>> = Mutex::new(None);

/// 配置取消标志：记录取消时刻，短时间内配置命令以取消错误返回；
/// 超时自动失效，避免标志残留污染后续的新配置流程。
static CONFIG_CANCEL_AT: Mutex<Option<Instant>> = Mutex::new(None);
/// 取消标志有效时长：足够覆盖正在进行的 gh 命令链，又不至于影响之后的操作。
const CANCEL_WINDOW: Duration = Duration::from_secs(20);
/// 当前正在运行的 gh 子进程 PID（用于取消时真正杀掉进程树）。
static CURRENT_GH_PID: Mutex<Option<u32>> = Mutex::new(None);

fn is_cancelled() -> bool {
    CONFIG_CANCEL_AT.lock()
        .ok()
        .and_then(|g| *g)
        .map(|t| t.elapsed() < CANCEL_WINDOW)
        .unwrap_or(false)
}

fn ensure_not_cancelled() -> Result<(), String> {
    if is_cancelled() { Err("配置已取消".into()) } else { Ok(()) }
}

/// 桌面端 OAuth（loopback）状态
struct OauthPending {
    started_at: Instant,
    auth_url: String,
}
enum OauthPhase {
    Pending(OauthPending),
    Done,
    Failed(String),
}
static OAUTH: Mutex<Option<OauthPhase>> = Mutex::new(None);

// GitHub Copilot OAuth client（与 Web 版一致，通过 vscode.dev/redirect 中转回本地）
const COPILOT_CLIENT_ID: &str = "01ab8ac9400c4e429b23";
const COPILOT_CLIENT_SECRET: &str = "2af589bb2ffd03a29cc0df83f767e3f6693f14cd";
const COPILOT_REDIRECT_URI: &str = "https://vscode.dev/redirect";
const COPILOT_SCOPE: &str = "read:user repo user:email workflow";

fn set_token(token: Option<String>) {
    if let Ok(mut t) = SESSION_TOKEN.lock() {
        *t = token;
    }
}
fn get_token() -> Option<String> {
    SESSION_TOKEN.lock().ok().and_then(|t| t.clone())
}
fn set_user(user: Option<serde_json::Value>) {
    if let Ok(mut u) = SESSION_USER.lock() {
        *u = user;
    }
}
fn get_user() -> Option<serde_json::Value> {
    SESSION_USER.lock().ok().and_then(|u| u.clone())
}

#[derive(Serialize)]
pub struct GhResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// 调用 gh CLI。token 参数优先于会话 token。
// ============ API 节流 / 限流退避 ============
// 背景：短时高频 API + 大量 workflow 触发会导致 GitHub 风控封号。
// 所有出站调用统一经 api_acquire()；遇 403/429 全局冷却 + 指数退避。
static API_LAST_AT: Mutex<Option<Instant>> = Mutex::new(None);
static API_COOLDOWN_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);
static API_BACKOFF: Mutex<u32> = Mutex::new(0);
fn api_min_interval() -> Duration {
    let ms = std::env::var("FM_API_INTERVAL_MS").ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(300);
    Duration::from_millis(ms)
}

fn api_acquire() {
    let wait = {
        let now = Instant::now();
        let mut last = API_LAST_AT.lock().ok();
        let cooldown = API_COOLDOWN_UNTIL.lock().ok();
        let mut w = Duration::ZERO;
        if let Some(cd) = cooldown.as_ref().and_then(|g| **g) {
            if cd > now { w = cd - now; }
        }
        if let Some(l) = last.as_ref().and_then(|g| **g) {
            let min = api_min_interval();
            if now.duration_since(l) < min { w = w.max(min - now.duration_since(l)); }
        }
        if let Some(l) = last.as_mut() { **l = Some(now + w); }
        w
    };
    if wait > Duration::ZERO { thread::sleep(wait); }
}

// 记录响应状态：403/429 抬高全局冷却并指数退避（上限 60s）；2xx 逐级衰减
fn api_note_status(status: Option<u32>) {
    let limited = matches!(status, Some(403) | Some(429));
    if limited {
        if let Some(mut b) = API_BACKOFF.lock().ok() {
            *b = (*b + 1).min(6);
            let ms = 1000u64 * (1u64 << (*b as u32));
            let d = Duration::from_millis(ms.min(60000));
            if let Some(mut cd) = API_COOLDOWN_UNTIL.lock().ok() {
                let until = Instant::now() + d;
                if cd.map_or(true, |c| c < until) { *cd = Some(until); }
            }
        }
    } else if matches!(status, Some(s) if (200..300).contains(&s)) {
        if let Some(mut b) = API_BACKOFF.lock().ok() {
            if *b > 0 { *b -= 1; }
        }
    }
}

// 从响应文本识别限流（GitHub 403 body 含 "API rate limit exceeded" / "secondary rate limit"）
fn api_note_text(s: &str) {
    let lower = s.to_ascii_lowercase();
    if lower.contains("api rate limit exceeded")
        || lower.contains("secondary rate limit")
        || lower.contains("abuse detection")
        || lower.contains("you have exceeded")
    {
        api_note_status(Some(403));
    }
}

fn run_gh(args: &[&str], stdin: Option<&str>, token_override: Option<&str>) -> GhResult {
    // 配置已取消：不再发起新的 gh 调用
    if is_cancelled() {
        return GhResult { code: -2, stdout: String::new(), stderr: "配置已取消".into() };
    }
    api_acquire();
    let mut cmd = Command::new("gh");
    cmd.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::piped());

    // Windows 下隐藏控制台窗口
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let token = token_override
        .map(|s| s.to_string())
        .or_else(get_token);
    if let Some(t) = token {
        if !t.is_empty() {
            cmd.env("GH_TOKEN", t);
        }
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return GhResult { code: -1, stdout: String::new(), stderr: e.to_string() }
        }
    };

    // 记录当前 gh 进程 PID，取消时杀掉进程树
    let pid = child.id();
    if let Ok(mut guard) = CURRENT_GH_PID.lock() {
        *guard = Some(pid);
    }

    if let Some(data) = stdin {
        if let Some(mut sin) = child.stdin.take() {
            let _ = sin.write_all(data.as_bytes());
        }
    }

    let out = child.wait_with_output();

    // 清除 PID 记录
    if let Ok(mut guard) = CURRENT_GH_PID.lock() {
        if *guard == Some(pid) { *guard = None; }
    }
    match out {
        Ok(o) => GhResult {
            code: o.status.code().unwrap_or(0),
            stdout: String::from_utf8_lossy(&o.stdout).trim().to_string(),
            stderr: String::from_utf8_lossy(&o.stderr).trim().to_string(),
        },
        Err(e) => GhResult { code: -1, stdout: String::new(), stderr: e.to_string() },
    }
}

/// 取 token：会话 token 优先，其次 gh auth token
fn api_token() -> Option<String> {
    get_token().filter(|t| !t.is_empty())
        .or_else(|| {
            let t = run_gh(&["auth", "token"], None, None);
            if t.code == 0 && !t.stdout.trim().is_empty() { Some(t.stdout.trim().to_string()) } else { None }
        })
}

/// 用 curl.exe 请求 GitHub API 一次，返回任意 JSON。curl 自动读系统代理，端口变化自适应。
fn curl_get_json(api_path: &str) -> Option<serde_json::Value> {
    api_acquire();
    let token = api_token()?;
    let url = format!("https://api.github.com/{}", api_path);
    let mut cmd = Command::new("curl");
    cmd.args([
        "-sS", "--fail", "--max-time", "25",
        "-H", &format!("Authorization: Bearer {}", token),
        "-H", "Accept: application/vnd.github+json",
        "-H", "X-GitHub-Api-Version: 2022-11-28",
        "-H", "User-Agent: ForkManager",
        &url,
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    api_note_text(&text);
    if !out.status.success() { return None; }
    serde_json::from_str(text.trim()).ok()
}

/// 用 curl.exe 执行写请求（POST/PUT/DELETE/PATCH），自动读系统代理。返回是否 2xx。
fn curl_write(api_path: &str, method: &str, body: Option<&serde_json::Value>) -> bool {
    api_acquire();
    let token = match api_token() { Some(t) => t, None => return false };
    let url = format!("https://api.github.com/{}", api_path);
    let body_str = body.map(|b| b.to_string());
    let mut args: Vec<String> = vec![
        "-sS".into(), "-X".into(), method.into(), "--max-time".into(), "60".into(),
        "-H".into(), format!("Authorization: Bearer {}", token),
        "-H".into(), "Accept: application/vnd.github+json".into(),
        "-H".into(), "User-Agent: ForkManager".into(),
    ];
    if let Some(ref b) = body_str {
        args.push("-H".into());
        args.push("Content-Type: application/json".into());
        args.push("--data".into());
        args.push(b.clone());
    }
    args.push(url);
    let mut cmd = Command::new("curl");
    cmd.args(&args).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; cmd.creation_flags(0x08000000); }
    match cmd.output() {
        Ok(out) => out.status.success(),
        Err(_) => false,
    }
}

fn curl_exists(api_path: &str) -> Option<bool> {
    api_acquire();
    let token = api_token()?;
    let url = format!("https://api.github.com/{}", api_path);
    let mut cmd = Command::new("curl");
    cmd.args([
        "-sS", "--fail", "--max-time", "25",
        "-o", "NUL",
        "-H", &format!("Authorization: Bearer {}", token),
        "-H", "Accept: application/vnd.github+json",
        "-H", "User-Agent: ForkManager",
        &url,
    ]).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; cmd.creation_flags(0x08000000); }
    let out = cmd.output().ok()?;
    Some(out.status.success())
}

/// 分页拉取"对象包裹的数组"（如 /actions/runs 的 .workflow_runs、/actions/secrets 的 .secrets）。
fn curl_fetch_paged(api_path: &str, key: &str) -> Option<Vec<serde_json::Value>> {
    let token = api_token()?;
    let mut all = Vec::new();
    let mut page = 1;
    while page <= 100 {
        api_acquire();
        let sep = if api_path.contains('?') { '&' } else { '?' };
        let url = format!("https://api.github.com/{}{}per_page=100&page={}", api_path, sep, page);
        let mut cmd = Command::new("curl");
        cmd.args([
            "-sS", "--fail", "--max-time", "25",
            "-H", &format!("Authorization: Bearer {}", token),
            "-H", "Accept: application/vnd.github+json",
            "-H", "X-GitHub-Api-Version: 2022-11-28",
            "-H", "User-Agent: ForkManager",
            &url,
        ]).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        { use std::os::windows::process::CommandExt; cmd.creation_flags(0x08000000); }
        let out = cmd.output().ok()?;
        if !out.status.success() { return None; }
        let obj: serde_json::Value = serde_json::from_str(String::from_utf8_lossy(&out.stdout).trim()).ok()?;
        let arr = obj.get(key).and_then(|v| v.as_array())?.clone();
        if arr.is_empty() { break; }
        let n = arr.len();
        all.extend(arr);
        if n < 100 { break; }
        page += 1;
    }
    Some(all)
}

/// 用 curl.exe 直连 GitHub API 分页拉取列表（比 spawn gh 快一个数量级）。
/// 返回 JSON 数组字符串；失败返回 None，调用方回退 gh。
fn curl_fetch_list(api_path: &str) -> Option<Vec<serde_json::Value>> {
    let token = api_token()?;
    let mut all = Vec::<serde_json::Value>::new();
    let mut page = 1;
    while page <= 100 {
        api_acquire();
        let sep = if api_path.contains('?') { '&' } else { '?' };
        let url = format!("https://api.github.com/{}{}per_page=100&page={}", api_path, sep, page);
        let mut cmd = Command::new("curl");
        cmd.args([
            "-sS", "--fail",
            "-H", &format!("Authorization: Bearer {}", token),
            "-H", "Accept: application/vnd.github+json",
            "-H", "X-GitHub-Api-Version: 2022-11-28",
            "-H", "User-Agent: ForkManager",
            &url,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let out = cmd.output().ok()?;
        if !out.status.success() { return None; }
        let text = String::from_utf8_lossy(&out.stdout);
        let arr: Vec<serde_json::Value> = serde_json::from_str(text.trim()).ok()?;
        if arr.is_empty() { break; }
        let n = arr.len();
        all.extend(arr);
        if n < 100 { break; }
        page += 1;
    }
    Some(all)
}

fn gh_json(args: &[&str]) -> Result<serde_json::Value, String> {

    let r = run_gh(args, None, None);
    if r.code != 0 {
        return Err(if r.stderr.is_empty() { r.stdout } else { r.stderr });
    }
    if r.stdout.is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_str(&r.stdout).map_err(|e| e.to_string())
}

fn parse_json_lines(text: &str) -> Vec<serde_json::Value> {
    text.lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok())
        .collect()
}

fn json_id(v: Option<&serde_json::Value>) -> Option<String> {
    match v {
        Some(serde_json::Value::String(s)) => Some(s.clone()),
        Some(serde_json::Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

// 工作流模板在编译期嵌入 exe，避免运行时依赖 CARGO_MANIFEST_DIR（该变量仅在
// cargo 构建时存在，编译后运行拿不到，导致 packaged app 找不到模板文件 os error 3）。
const WORKFLOW_TEMPLATE: &str = include_str!("../../templates/sync-upstream.yml.tpl");

#[derive(Deserialize, Clone)]
pub struct SyncConfig {
    // 前端 config 对象包含 upstream，但实际操作的上游来自请求顶层 upstream 参数
    // （与 Web 版一致）。此字段保留仅为 serde 结构兼容。
    #[serde(default)]
    #[allow(dead_code)]
    pub upstream: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default = "default_secret_name")]
    pub secret_name: String,
    #[serde(default = "default_workflow_path")]
    pub workflow_path: String,
    #[serde(default = "default_tag_prefix")]
    pub tag_prefix: String,
    #[serde(default = "default_release_mode")]
    pub release_mode: String,
    #[serde(default)]
    pub mirror_release: Option<bool>, // 兼容旧配置
    #[serde(default)]
    pub workflow_id: String,
}

fn default_secret_name() -> String { "SYNC_PAT".into() }
fn default_workflow_path() -> String { ".github/workflows/sync-upstream.yml".into() }
fn default_tag_prefix() -> String { "pre-sync/".into() }
fn default_release_mode() -> String { "all".into() }

impl SyncConfig {
    fn effective_release_mode(&self) -> String {
        let m = self.release_mode.trim();
        if m == "all" || m == "latest" || m == "none" {
            return m.to_string();
        }
        match self.mirror_release {
            Some(false) => "none".into(),
            _ => "all".into(),
        }
    }
    fn effective_branch(&self, repo: &str) -> String {
        let fallback = default_branch(repo);
        let desired = self.branch.trim();
        if desired.is_empty() || desired == fallback {
            return fallback;
        }
        // GitHub 的 branches/<name> 对不存在的分支可能返回默认分支(200)，需核对名称
        let r = run_gh(
            &["api", &format!("repos/{}/branches/{}", repo, desired), "--jq", ".name"],
            None,
            None,
        );
        if r.code == 0 && r.stdout.trim() == desired {
            desired.to_string()
        } else {
            fallback
        }
    }
}

// ---- 与 Web 版 validateConfig 对齐的输入校验（不引入 regex 依赖，纯标准库实现）----
const NAME_CHARS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_";
const PATH_CHARS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_./-";

/// 校验字符串非空且所有字符都在 allowed 集合内
fn chars_in(s: &str, allowed: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| allowed.contains(c))
}

/// 校验 upstream 是否为 owner/repo 格式
fn is_owner_repo(s: &str) -> bool {
    let mut parts = s.split('/');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(owner), Some(repo), None) => {
            chars_in(owner, PATH_CHARS) && chars_in(repo, PATH_CHARS)
        }
        _ => false,
    }
}

/// 与 Web 版 server.js validateConfig 等价的校验。
/// upstream 为解析后（可能是自动识别）的最终上游地址。
fn validate_sync_inputs(cfg: &SyncConfig, upstream: &str) -> Result<(), String> {
    if !is_owner_repo(upstream.trim()) {
        return Err("upstream 格式应为 owner/repo".into());
    }
    let branch = cfg.branch.trim();
    if !branch.is_empty() && !chars_in(branch, PATH_CHARS) {
        return Err("branch 含有不允许的字符".into());
    }
    if !chars_in(&cfg.secret_name, NAME_CHARS) {
        return Err("secret 名只能包含字母、数字和下划线".into());
    }
    if cfg.tag_prefix.chars().any(|c| c == '\r' || c == '\n' || c == '\'' || c == '"') {
        return Err("tag_prefix 含有不允许的字符".into());
    }
    if !chars_in(&cfg.workflow_path, PATH_CHARS) {
        return Err("workflow 路径含有不允许的字符".into());
    }
    Ok(())
}

fn repo_info(repo: &str) -> Option<serde_json::Value> {
    let path = format!("repos/{}", repo);
    if let Some(v) = curl_get_json(&path) { return Some(v); }
    gh_json(&["api", &path, "--jq", "@json"]).ok()
}

fn default_branch(repo: &str) -> String {
    match repo_info(repo) {
        Some(info) => info
            .get("default_branch")
            .and_then(|v| v.as_str())
            .unwrap_or("main")
            .to_string(),
        None => "main".into(),
    }
}

fn upstream_for(repo: &str) -> Result<String, String> {
    let info = repo_info(repo).ok_or_else(|| "无法读取仓库信息".to_string())?;
    info.get("parent")
        .and_then(|p| p.get("full_name"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "该仓库不是 fork，无法自动识别上游，请在配置中填写 upstream".into())
}

fn render_workflow(cfg: &SyncConfig, upstream: &str, branch: &str) -> Result<String, String> {
    let tpl = WORKFLOW_TEMPLATE;
    let mode = cfg.effective_release_mode();
    Ok(tpl
        .replace("{{UPSTREAM}}", upstream)
        .replace("{{BRANCH}}", branch)
        .replace("{{SECRET_NAME}}", &cfg.secret_name)
        .replace("{{TAG_PREFIX}}", &cfg.tag_prefix)
        .replace("{{RELEASE_MODE}}", &mode))
}

// ============ Tauri Commands ============

#[tauri::command]
pub fn cmd_status() -> Result<serde_json::Value, String> {
    let user = run_gh(&["api", "user", "--jq", ".login"], None, None);
    let version = run_gh(&["--version"], None, None);
    Ok(serde_json::json!({
        "ok": true,
        "user": if user.code == 0 { Some(user.stdout) } else { None::<String> },
        "ghVersion": version.stdout.lines().next().unwrap_or("").to_string(),
        "error": if user.code == 0 { None::<String> } else { Some(user.stderr) }
    }))
}

#[tauri::command]
pub fn cmd_session() -> serde_json::Value {
    let user = get_user();
    let oauth_error = oauth_error_now();
    serde_json::json!({
        "ok": true,
        "authenticated": user.is_some(),
        "user": user,
        "oauthConfigured": true,
        "oauthError": oauth_error,
        "cliUser": {
            "login": run_gh(&["api", "user", "--jq", ".login"], None, None).stdout
        }
    })
}

#[tauri::command]
pub fn cmd_token_login(pat: String) -> Result<serde_json::Value, String> {
    let pat = pat.trim().to_string();
    if pat.is_empty() {
        return Err("PAT 不能为空".into());
    }
    let r = run_gh(&["api", "user", "--jq", "@json"], None, Some(&pat));
    if r.code != 0 || r.stdout.is_empty() {
        return Err(if r.stderr.is_empty() { "PAT 无效或权限不足".into() } else { r.stderr });
    }
    let user: serde_json::Value = serde_json::from_str(&r.stdout).map_err(|e| e.to_string())?;
    set_user(Some(user.clone()));
    set_token(Some(pat));
    Ok(serde_json::json!({ "ok": true, "user": user }))
}

#[tauri::command]
pub fn cmd_logout() -> serde_json::Value {
    set_token(None);
    set_user(None);
    serde_json::json!({ "ok": true })
}

fn cmd_list_repos_impl() -> Result<serde_json::Value, String> {
    let raw_repos: Vec<serde_json::Value> = if let Some(v) = curl_fetch_list("user/repos") {
        v
    } else {
        let r = run_gh(
            &["api", "user/repos?per_page=100", "--paginate", "--jq", ".[]|@json"],
            None, None,
        );
        if r.code != 0 {
            return Err(if r.stderr.is_empty() { "无法读取仓库列表".into() } else { r.stderr });
        }
        parse_json_lines(&r.stdout)
    };
    let mut repos: Vec<serde_json::Value> = raw_repos
        .into_iter()
        .map(|repo| {
            let owner = repo.get("owner").and_then(|o| o.get("login")).cloned()
                .unwrap_or(serde_json::Value::Null);
            let parent = repo.get("parent").and_then(|p| p.get("full_name")).cloned()
                .unwrap_or(serde_json::Value::Null);
            serde_json::json!({
                "full_name": repo.get("full_name").cloned().unwrap_or(serde_json::Value::Null),
                "owner": owner,
                "private": repo.get("private").cloned().unwrap_or(serde_json::Value::Null),
                "fork": repo.get("fork").cloned().unwrap_or(serde_json::Value::Null),
                "parent": parent,
                "default_branch": repo.get("default_branch").cloned().unwrap_or(serde_json::Value::Null),
                "html_url": repo.get("html_url").cloned().unwrap_or(serde_json::Value::Null),
                "description": repo.get("description").cloned().unwrap_or(serde_json::Value::Null),
                "updated_at": repo.get("updated_at").cloned().unwrap_or(serde_json::Value::Null)
            })
        })
        .collect();
    repos.sort_by(|a, b| {
        a.get("full_name").and_then(|v| v.as_str()).unwrap_or("")
            .cmp(b.get("full_name").and_then(|v| v.as_str()).unwrap_or(""))
    });
    Ok(serde_json::json!({ "ok": true, "repos": repos }))
}

#[tauri::command]
pub async fn cmd_list_repos() -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_list_repos_impl())
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct RepoMetaArgs {
    pub repo: String,
}

/// 轻量命令：只取自动识别所需的上游与默认分支（单次 gh 调用）。
/// 供配置弹窗打开时快速补全，避免用 overview（6+ 次 gh 调用）造成卡顿。
fn cmd_repo_meta_impl(args: RepoMetaArgs) -> Result<serde_json::Value, String> {
    let (info, source) = match curl_get_json(&format!("repos/{}", args.repo)) {
        Some(v) => (v, "curl"),
        None => {
            let r = run_gh(&["api", &format!("repos/{}", args.repo), "--jq", "@json"], None, None);
            if r.code != 0 {
                return Err(if r.stderr.is_empty() { "无法读取仓库信息".into() } else { r.stderr });
            }
            (serde_json::from_str(&r.stdout).map_err(|e| e.to_string())?, "gh")
        }
    };
    let default_branch = info.get("default_branch").and_then(|v| v.as_str()).unwrap_or("main").to_string();
    let detected_upstream = info.get("parent")
        .and_then(|p| p.get("full_name"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Ok(serde_json::json!({
        "ok": true,
        "source": source,
        "defaultBranch": default_branch,
        "detectedUpstream": detected_upstream
    }))
}

#[tauri::command]
pub async fn cmd_repo_meta(args: RepoMetaArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_repo_meta_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct OverviewArgs {
    pub repo: String,
    #[serde(default)]
    pub workflow_path: Option<String>,
    #[serde(default)]
    pub secret_name: Option<String>,
}

fn cmd_overview_impl(args: OverviewArgs) -> Result<serde_json::Value, String> {
    let repo = args.repo.as_str();
    let workflow_path = args.workflow_path.clone().unwrap_or_else(default_workflow_path);
    let secret_name = args.secret_name.clone().unwrap_or_else(default_secret_name);

    // 5 个互不依赖的调用并行执行；每个优先 curl（自动适应系统代理），失败回退 gh。
    let (info_v, wf_installed, secrets_v, workflows_v, commit_v, overview_sources) = std::thread::scope(|scope| {
        let s_info = scope.spawn(|| {
            let p = format!("repos/{}", repo);
            match curl_get_json(&p) { Some(v) => (Some(v), "curl"), None => {
                let r = run_gh(&["api", &p, "--jq", "@json"], None, None);
                (if r.code == 0 { serde_json::from_str(&r.stdout).ok() } else { None }, "gh")
            }}
        });
        let s_wf = scope.spawn(|| {
            let p = format!("repos/{}/contents/{}", repo, workflow_path);
            match curl_exists(&p) { Some(v) => (v, "curl"), None => {
                (run_gh(&["api", &p], None, None).code == 0, "gh")
            }}
        });
        let s_sec = scope.spawn(|| {
            let p = format!("repos/{}/actions/secrets", repo);
            match curl_fetch_paged(&p, "secrets") { Some(v) => (v, "curl"), None => {
                (parse_json_lines(&run_gh(&["api", &p, "--jq", ".secrets[]?|@json"], None, None).stdout), "gh")
            }}
        });
        let s_wfl = scope.spawn(|| {
            let p = format!("repos/{}/actions/workflows", repo);
            match curl_fetch_list(&p) { Some(v) => (v, "curl"), None => {
                (parse_json_lines(&run_gh(&["api", &p, "--paginate", "--jq", ".workflows[]?|@json"], None, None).stdout), "gh")
            }}
        });
        let s_com = scope.spawn(|| {
            let p = format!("repos/{}/commits/HEAD", repo);
            match curl_get_json(&p) { Some(v) => (Some(v), "curl"), None => {
                let r = run_gh(&["api", &p, "--jq", "@json"], None, None);
                (if r.code == 0 { serde_json::from_str(&r.stdout).ok() } else { None }, "gh")
            }}
        });
        let (iv, is) = s_info.join().unwrap_or((None, "gh"));
        let (bv, bs) = s_wf.join().unwrap_or((false, "gh"));
        let (cv, cs) = s_sec.join().unwrap_or((Vec::new(), "gh"));
        let (dv, ds) = s_wfl.join().unwrap_or((Vec::new(), "gh"));
        let (ev, es) = s_com.join().unwrap_or((None, "gh"));
        let mut srcs = vec![is, bs, cs, ds, es];
        srcs.dedup();
        (iv, bv, cv, dv, ev, srcs.join("+"))
    });

    let info = info_v.ok_or_else(|| "无法读取仓库信息".to_string())?;
    let branch = info.get("default_branch").and_then(|v| v.as_str()).unwrap_or("main").to_string();
    let workflow_installed = wf_installed;
    let secrets = secrets_v;
    let secret_configured = secrets.iter().any(|s| {
        s.get("name").and_then(|v| v.as_str()) == Some(secret_name.as_str())
    });
    let secret_updated_at = secrets.iter()
        .find(|s| s.get("name").and_then(|v| v.as_str()) == Some(secret_name.as_str()))
        .and_then(|s| s.get("updated_at").cloned())
        .unwrap_or(serde_json::Value::Null);

    let workflows = workflows_v;
    let sync_wf = workflows.iter().find(|wf| {
        wf.get("path").and_then(|v| v.as_str()) == Some(workflow_path.as_str())
            || wf.get("name").and_then(|v| v.as_str()) == Some("Sync upstream")
    });

    let latest_commit: serde_json::Value = commit_v.unwrap_or(serde_json::Value::Null);

    let mut runs: Vec<serde_json::Value> = Vec::new();
    if let Some(wf) = sync_wf {
        if let Some(id) = json_id(wf.get("id")) {
            let runs_path = format!("repos/{}/actions/workflows/{}/runs", repo, id);
            let runs_raw = if let Some(v) = curl_fetch_paged(&runs_path, "workflow_runs") { v }
            else { parse_json_lines(&run_gh(&["api", &runs_path, "--paginate", "--jq", ".workflow_runs[]?|@json"], None, None).stdout) };
            runs = runs_raw
                .into_iter()
                .map(|run| serde_json::json!({
                    "id": run.get("id").cloned().unwrap_or(serde_json::Value::Null),
                    "status": run.get("status").cloned().unwrap_or(serde_json::Value::Null),
                    "conclusion": run.get("conclusion").cloned().unwrap_or(serde_json::Value::Null),
                    "created_at": run.get("created_at").cloned().unwrap_or(serde_json::Value::Null),
                    "html_url": run.get("html_url").cloned().unwrap_or(serde_json::Value::Null),
                    "display_title": run.get("display_title").cloned().unwrap_or(serde_json::Value::Null)
                }))
                .collect();
        }
    }

    let detected_upstream = info.get("parent")
        .and_then(|p| p.get("full_name"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Ok(serde_json::json!({
        "ok": true,
        "source": overview_sources,
        "repo": repo,
        "defaultBranch": branch,
        "htmlUrl": info.get("html_url").cloned().unwrap_or(serde_json::Value::Null),
        "detectedUpstream": detected_upstream,
        "private": info.get("private").cloned().unwrap_or(serde_json::Value::Null),
        "fork": info.get("fork").cloned().unwrap_or(serde_json::Value::Null),
        "workflowInstalled": workflow_installed,
        "workflowId": sync_wf.and_then(|w| json_id(w.get("id"))),
        "workflowState": sync_wf.and_then(|w| w.get("state")).and_then(|v| v.as_str()),
        "secretConfigured": secret_configured,
        "secretUpdatedAt": secret_updated_at,
        "latestCommit": latest_commit,
        "runs": runs
    }))
}

#[tauri::command]
pub async fn cmd_overview(args: OverviewArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_overview_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct RepoArgs {
    pub repo: String,
    #[serde(default)]
    pub upstream: Option<String>,
    #[serde(default)]
    pub config: Option<SyncConfig>,
}

fn cmd_install_workflow_impl(args: RepoArgs) -> Result<serde_json::Value, String> {
    ensure_not_cancelled()?;
    let repo = args.repo.as_str();
    let cfg = args.config.clone().unwrap_or_default();
    let upstream = match args.upstream.clone().filter(|s| !s.trim().is_empty()) {
        Some(u) => u,
        None => upstream_for(repo)?,
    };
    validate_sync_inputs(&cfg, &upstream)?;
    let branch = cfg.effective_branch(repo);
    let yaml = render_workflow(&cfg, &upstream, &branch)?;

    let mut used_gh = false;
    let mut sha: Option<String> = None;
    if let Some(obj) = curl_get_json(&format!("repos/{}/contents/{}?ref={}", repo, cfg.workflow_path, branch)) {
        if let Some(v) = obj.get("sha").and_then(|v| v.as_str()) { sha = Some(v.to_string()); }
    }
    if sha.is_none() {
        used_gh = true;
        let existing = run_gh(
            &["api", &format!("repos/{}/contents/{}?ref={}", repo, cfg.workflow_path, branch), "--jq", ".sha"],
            None, None,
        );
        if existing.code == 0 && !existing.stdout.is_empty() { sha = Some(existing.stdout.clone()); }
    }

    let mut payload = serde_json::json!({
        "message": "Install or update fork sync workflow",
        "content": base64_encode(yaml.as_bytes()),
        "branch": branch
    });
    if let Some(s) = sha.as_ref() {
        payload["sha"] = serde_json::Value::String(s.clone());
    }
    let put_ok = curl_write(&format!("repos/{}/contents/{}", repo, cfg.workflow_path), "PUT", Some(&payload));
    if !put_ok {
        used_gh = true;
        let put = run_gh(
            &["api", "-X", "PUT", &format!("repos/{}/contents/{}", repo, cfg.workflow_path), "--input", "-"],
            Some(&payload.to_string()), None,
        );
        if put.code != 0 {
            return Err(if put.stderr.is_empty() { put.stdout } else { put.stderr });
        }
    }
    let source = if api_token().is_some() { if used_gh { "curl+gh" } else { "curl" } } else { "gh" };
    Ok(serde_json::json!({ "ok": true, "source": source, "repo": repo, "path": cfg.workflow_path, "branch": branch, "sha": sha }))
}

#[tauri::command]
pub async fn cmd_install_workflow(args: RepoArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_install_workflow_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

impl Default for SyncConfig {
    fn default() -> Self {
        SyncConfig {
            upstream: String::new(),
            branch: String::new(),
            secret_name: default_secret_name(),
            workflow_path: default_workflow_path(),
            tag_prefix: default_tag_prefix(),
            release_mode: default_release_mode(),
            mirror_release: None,
            workflow_id: String::new(),
        }
    }
}

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

#[derive(Deserialize)]
pub struct SecretArgs {
    pub repo: String,
    #[serde(default)]
    pub secret_name: Option<String>,
    pub pat: String,
}

fn cmd_set_secret_impl(args: SecretArgs) -> Result<serde_json::Value, String> {
    ensure_not_cancelled()?;
    let name = args.secret_name.clone().unwrap_or_else(default_secret_name);
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err("secret 名只能包含字母、数字和下划线".into());
    }
    if args.pat.trim().is_empty() {
        return Err("PAT 不能为空".into());
    }
    let r = run_gh(&["secret", "set", &name, "--repo", &args.repo], Some(args.pat.trim()), None);
    if r.code != 0 {
        return Err(if r.stderr.is_empty() { r.stdout } else { r.stderr });
    }
    Ok(serde_json::json!({ "ok": true, "secretName": name }))
}

#[tauri::command]
pub async fn cmd_set_secret(args: SecretArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_set_secret_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct RunArgs {
    pub repo: String,
    #[serde(default)]
    pub upstream: Option<String>,
    #[serde(default)]
    pub config: Option<SyncConfig>,
    #[serde(default)]
    pub ref_name: Option<String>,
}

fn cmd_run_sync_impl(args: RunArgs) -> Result<serde_json::Value, String> {
    ensure_not_cancelled()?;
    let repo = args.repo.as_str();
    let cfg = args.config.clone().unwrap_or_default();
    let upstream = match args.upstream.clone().filter(|s| !s.trim().is_empty()) {
        Some(u) => u,
        None => upstream_for(repo)?,
    };
    validate_sync_inputs(&cfg, &upstream)?;
    let branch = cfg.effective_branch(repo);
    let ref_name = args.ref_name.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| branch.clone());
    let workflow_path = cfg.workflow_path.clone();

    // 与 Web 版 getWorkflowId 对齐：显式 workflow_id 优先，否则按路径/名称查找（curl 优先）
    let mut used_gh = false;
    let wf_id = if !cfg.workflow_id.trim().is_empty() {
        cfg.workflow_id.trim().to_string()
    } else {
        let wf_path = format!("repos/{}/actions/workflows", repo);
        let workflows: Vec<serde_json::Value> = match curl_fetch_list(&wf_path) {
            Some(v) => v,
            None => {
                used_gh = true;
                let wf_list = run_gh(
                    &["api", &wf_path, "--paginate", "--jq", ".workflows[]?|@json"],
                    None, None,
                );
                parse_json_lines(&wf_list.stdout)
            }
        };
        let sync_wf = workflows.iter().find(|wf| {
            wf.get("path").and_then(|v| v.as_str()) == Some(workflow_path.as_str())
                || wf.get("name").and_then(|v| v.as_str()) == Some("Sync upstream")
        }).ok_or_else(|| "未找到 Sync upstream workflow，请先安装 workflow".to_string())?;
        json_id(sync_wf.get("id")).unwrap_or_default()
    };

    // 去重：已有相同 workflow 的活跃 run 就不重复触发，避免堆积触发风控
    let runs_path = format!("repos/{}/actions/workflows/{}/runs?per_page=100", repo, wf_id);
    let active_runs: Option<Vec<serde_json::Value>> = if let Some(v) = curl_fetch_paged(&runs_path, "workflow_runs") {
        Some(v)
    } else {
        let r = run_gh(
            &["api", &runs_path, "--paginate", "--jq", ".workflow_runs[]?|@json"],
            None, None,
        );
        if r.code == 0 && !r.stdout.trim().is_empty() { Some(parse_json_lines(&r.stdout)) } else { None }
    };
    if let Some(runs) = active_runs {
        if runs.iter().any(|run| {
            matches!(run.get("status").and_then(|v| v.as_str()), Some("queued") | Some("in_progress") | Some("waiting") | Some("requested"))
        }) {
            let source = if api_token().is_some() { "curl" } else { "gh" };
            return Ok(serde_json::json!({ "ok": true, "skipped": true, "reason": "已有同步任务在运行中", "source": source, "repo": repo }));
        }
    }

    let inputs = serde_json::json!({
        "upstream": upstream,
        "branch": branch,
        "release_mode": cfg.effective_release_mode(),
        "tag_prefix": cfg.tag_prefix
    });
    let dispatch_body = serde_json::json!({ "ref": ref_name, "inputs": inputs });
    let dispatch_path = format!("repos/{}/actions/workflows/{}/dispatches", repo, wf_id);
    let dispatched = curl_write(&dispatch_path, "POST", Some(&dispatch_body));
    if !dispatched {
        let body = dispatch_body.to_string();
        let r = run_gh(
            &["api", "-X", "POST", &dispatch_path, "--input", "-"],
            Some(&body), None,
        );
        if r.code != 0 {
            return Err(if r.stderr.is_empty() { r.stdout } else { r.stderr });
        }
        used_gh = true;
    }
    let source = if api_token().is_some() { if used_gh { "curl+gh" } else { "curl" } } else { "gh" };
    Ok(serde_json::json!({ "ok": true, "source": source, "repo": repo, "branch": branch }))
}

#[tauri::command]
pub async fn cmd_run_sync(args: RunArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_run_sync_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct RunsArgs {
    pub repo: String,
    #[serde(default)]
    pub workflow_path: Option<String>,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub all: Option<bool>,
}

#[derive(Deserialize)]
pub struct DeleteRunsArgs {
    pub repo: String,
    pub ids: Vec<String>,
}

fn cmd_list_runs_impl(args: RunsArgs) -> Result<serde_json::Value, String> {
    let all = args.all.unwrap_or(false);
    let mut source = "gh";
    let runs_json: Vec<serde_json::Value> = if all {
        // 全部 workflows 的运行记录（与 GitHub "All workflows" 页面一致），每条含 name
        let path = format!("repos/{}/actions/runs", args.repo);
        if let Some(v) = curl_fetch_paged(&path, "workflow_runs") { source = "curl"; v }
        else { parse_json_lines(&run_gh(&["api", "--paginate", &path, "--jq", ".workflow_runs[]?|@json"], None, None).stdout) }
    } else {
        let workflow_path = args.workflow_path.clone().unwrap_or_else(default_workflow_path);
        // 与 Web 版 getWorkflowId 对齐：显式 workflow_id 优先，否则按路径/名称查找
        let wf_id = if let Some(id) = args.workflow_id.as_ref().filter(|s| !s.trim().is_empty()) {
            id.trim().to_string()
        } else {
            let wf_path = format!("repos/{}/actions/workflows", args.repo);
            let workflows: Vec<serde_json::Value> = if let Some(v) = curl_fetch_list(&wf_path) { source = "curl"; v }
            else { parse_json_lines(&run_gh(&["api", &wf_path, "--paginate", "--jq", ".workflows[]?|@json"], None, None).stdout) };
            let sync_wf = workflows.iter().find(|wf| {
                wf.get("path").and_then(|v| v.as_str()) == Some(workflow_path.as_str())
                    || wf.get("name").and_then(|v| v.as_str()) == Some("Sync upstream")
            });
            sync_wf.and_then(|wf| json_id(wf.get("id"))).unwrap_or_default()
        };
        if wf_id.is_empty() {
            return Ok(serde_json::json!({ "ok": true, "runs": [] }));
        }
        let path = format!("repos/{}/actions/workflows/{}/runs", args.repo, wf_id);
        if let Some(v) = curl_fetch_paged(&path, "workflow_runs") { source = "curl"; v }
        else { parse_json_lines(&run_gh(&["api", &path, "--paginate", "--jq", ".workflow_runs[]?|@json"], None, None).stdout) }
    };

    let runs = runs_json
        .into_iter()
        .map(|run| serde_json::json!({
            "id": run.get("id").cloned().unwrap_or(serde_json::Value::Null),
            "name": run.get("name").cloned().unwrap_or(serde_json::Value::Null),
            "status": run.get("status").cloned().unwrap_or(serde_json::Value::Null),
            "conclusion": run.get("conclusion").cloned().unwrap_or(serde_json::Value::Null),
            "created_at": run.get("created_at").cloned().unwrap_or(serde_json::Value::Null),
            "updated_at": run.get("updated_at").cloned().unwrap_or(serde_json::Value::Null),
            "html_url": run.get("html_url").cloned().unwrap_or(serde_json::Value::Null),
            "display_title": run.get("display_title").cloned().unwrap_or(serde_json::Value::Null),
            "event": run.get("event").cloned().unwrap_or(serde_json::Value::Null)
        }))
        .collect::<Vec<_>>();
    Ok(serde_json::json!({ "ok": true, "source": source, "runs": runs }))
}

#[tauri::command]
pub async fn cmd_list_runs(args: RunsArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_list_runs_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

/// 删除运行记录（与真实仓库同步），支持批量。
fn cmd_delete_runs_impl(args: DeleteRunsArgs) -> Result<serde_json::Value, String> {
    ensure_not_cancelled()?;
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    let mut used_gh = false;
    for raw in &args.ids {
        let id = raw.trim();
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
            failed.push(serde_json::json!({ "id": raw, "error": "非法 run id" }));
            continue;
        }
        let path = format!("repos/{}/actions/runs/{}", args.repo, id);
        let ok = if curl_write(&path, "DELETE", None) { true } else {
            used_gh = true;
            run_gh(&["api", "-X", "DELETE", &path], None, None).code == 0
        };
        if ok { deleted.push(id.to_string()); }
        else { failed.push(serde_json::json!({ "id": id, "error": "删除失败" })); }
    }
    let source = if api_token().is_some() { if used_gh { "curl+gh" } else { "curl" } } else { "gh" };
    Ok(serde_json::json!({ "ok": true, "source": source, "deleted": deleted, "failed": failed }))
}

#[tauri::command]
pub async fn cmd_delete_runs(args: DeleteRunsArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_delete_runs_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct SecretsArgs {
    pub repo: String,
}

/// 与 Web 版 /api/repos/:repo/secrets 对齐：列出仓库 Actions secrets（仅名称与更新时间）。
fn cmd_list_secrets_impl(args: SecretsArgs) -> Result<serde_json::Value, String> {
    let path = format!("repos/{}/actions/secrets", args.repo);
    let (raw, source) = if let Some(v) = curl_fetch_paged(&path, "secrets") { (v, "curl") }
    else {
        let result = run_gh(&["api", &path, "--jq", ".secrets[]?|@json"], None, None);
        if result.code != 0 {
            return Err(if result.stderr.is_empty() { "无法读取 secrets".into() } else { result.stderr });
        }
        (parse_json_lines(&result.stdout), "gh")
    };
    let secrets: Vec<serde_json::Value> = raw
        .into_iter()
        .map(|s| serde_json::json!({
            "name": s.get("name").cloned().unwrap_or(serde_json::Value::Null),
            "updated_at": s.get("updated_at").cloned().unwrap_or(serde_json::Value::Null)
        }))
        .collect();
    Ok(serde_json::json!({ "ok": true, "source": source, "secrets": secrets }))
}

#[tauri::command]
pub async fn cmd_list_secrets(args: SecretsArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_list_secrets_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct ReleasesArgs {
    pub repo: String,
    pub upstream: String,
    #[serde(default)]
    pub parts: String,
}

fn cmd_releases_impl(args: ReleasesArgs) -> Result<serde_json::Value, String> {
    if !is_owner_repo(args.upstream.trim()) {
        return Err("upstream 格式应为 owner/repo".into());
    }
    let fork_path = format!("repos/{}/releases", args.repo);
    let up_path = format!("repos/{}/releases", args.upstream);
    let (fork_items, fs) = if let Some(v) = curl_fetch_list(&fork_path) { (v, "curl") }
    else { (parse_json_lines(&run_gh(&["api", &fork_path, "--paginate", "--jq", ".[]|@json"], None, None).stdout), "gh") };
    let (up_items, us) = if let Some(v) = curl_fetch_list(&up_path) { (v, "curl") }
    else { (parse_json_lines(&run_gh(&["api", &up_path, "--paginate", "--jq", ".[]|@json"], None, None).stdout), "gh") };
    let not_draft = |r: &serde_json::Value| !r.get("draft").and_then(|v| v.as_bool()).unwrap_or(false);
    let fork_tags: Vec<String> = fork_items.iter().filter(|r| not_draft(r)).filter_map(|r| r.get("tag_name").and_then(|v| v.as_str()).map(|s| s.to_string())).collect();
    let up_tags: Vec<String> = up_items.iter().filter(|r| not_draft(r)).filter_map(|r| r.get("tag_name").and_then(|v| v.as_str()).map(|s| s.to_string())).collect();
    let missing: Vec<String> = up_tags.iter().filter(|t| !fork_tags.contains(t)).cloned().collect();
    Ok(serde_json::json!({
        "ok": true,
        "source": format!("{}+{}", fs, us),
        "forkCount": fork_tags.len(),
        "upstreamCount": up_tags.len(),
        "missingCount": missing.len(),
        "missingPreview": missing.iter().take(20).cloned().collect::<Vec<_>>(),
        "forkLatest": fork_tags.first().cloned(),
        "upstreamLatest": up_tags.first().cloned()
    }))
}

#[tauri::command]
pub async fn cmd_releases(args: ReleasesArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_releases_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

// ============ Releases / Tags 管理 ============

fn list_release_items(target: &str) -> (Vec<serde_json::Value>, &'static str) {
    let api_path = format!("repos/{}/releases?per_page=100", target);
    let (items, source): (Vec<serde_json::Value>, &str) = if let Some(fast) = curl_fetch_list(&api_path) {
        (fast, "curl")
    } else {
        let r = run_gh(
            &["api", &api_path, "--paginate", "--jq", ".[]|@json"],
            None, None,
        );
        (parse_json_lines(&r.stdout), "gh")
    };
    // 过滤 draft release：草稿在 GitHub 公开页面不可见，用户视角“仓库里没有”，默认不展示。
    let items = items.into_iter()
    .filter(|x| !x.get("draft").and_then(|v| v.as_bool()).unwrap_or(false))
    .map(|x| {
        let assets = x.get("assets").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        serde_json::json!({
            "tag": x.get("tag_name").and_then(|v| v.as_str()).unwrap_or(""),
            "name": x.get("name").and_then(|v| v.as_str()).unwrap_or(""),
            "draft": x.get("draft").and_then(|v| v.as_bool()).unwrap_or(false),
            "prerelease": x.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false),
            "assets": assets,
            "createdAt": x.get("created_at").and_then(|v| v.as_str()).unwrap_or(""),
            "htmlUrl": x.get("html_url").and_then(|v| v.as_str()).unwrap_or("")
        })
    }).collect();
    (items, source)
}

fn list_tag_items(target: &str) -> (Vec<serde_json::Value>, &'static str) {
    let api_path = format!("repos/{}/tags?per_page=100", target);
    let (items, source): (Vec<serde_json::Value>, &str) = if let Some(fast) = curl_fetch_list(&api_path) {
        (fast, "curl")
    } else {
        let r = run_gh(
            &["api", &api_path, "--paginate", "--jq", ".[]|@json"],
            None, None,
        );
        (parse_json_lines(&r.stdout), "gh")
    };
    let items: Vec<serde_json::Value> = items.into_iter().map(|x| {
        let sha = x.get("commit").and_then(|c| c.get("sha")).and_then(|v| v.as_str()).unwrap_or("");
        serde_json::json!({ "name": x.get("name").and_then(|v| v.as_str()).unwrap_or(""), "sha": sha })
    }).collect();
    (items, source)
}

fn cmd_releases_list_impl(args: ReleasesArgs) -> Result<serde_json::Value, String> {
    let upstream = args.upstream.trim();
    if !upstream.is_empty() && !is_owner_repo(upstream) {
        return Err("upstream 格式应为 owner/repo".into());
    }
    let parts: Vec<&str> = args.parts.split(',').filter(|s| !s.is_empty()).collect();
    let want = |name: &str| parts.is_empty() || parts.contains(&name);
    let empty = (Vec::new(), "curl");
    let (fork_rel, s1) = if want("fork-releases") { list_release_items(&args.repo) } else { empty.clone() };
    let (fork_tags, s2) = if want("fork-tags") { list_tag_items(&args.repo) } else { empty.clone() };
    let ((up_rel, s3), (up_tags, s4)) = if upstream.is_empty() {
        (empty.clone(), empty.clone())
    } else {
        (
            if want("up-releases") { list_release_items(upstream) } else { empty.clone() },
            if want("up-tags") { list_tag_items(upstream) } else { empty.clone() },
        )
    };
    let mut srcs = vec![s1, s2, s3, s4];
    srcs.dedup();
    Ok(serde_json::json!({
        "ok": true,
        "source": srcs.join("+"),
        "fork": { "releases": fork_rel, "tags": fork_tags },
        "upstream": { "releases": up_rel, "tags": up_tags }
    }))
}

#[tauri::command]
pub async fn cmd_releases_list(args: ReleasesArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_releases_list_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct ReleaseDeleteItem {
    pub kind: String,
    pub name: String,
}

#[derive(Deserialize)]
pub struct ReleaseDeleteArgs {
    pub repo: String,
    pub items: Vec<ReleaseDeleteItem>,
}

// 同步实现：跑在 spawn_blocking 工作线程，避免阻塞 UI 主线程
fn releases_delete_impl(args: ReleaseDeleteArgs) -> Result<serde_json::Value, String> {
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    for item in &args.items {
        let name = item.name.trim();
        if name.is_empty() { continue; }
        let enc = {
            let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' }).collect();
            safe
        };
        let result = if item.kind == "release" {
            let mut id: Option<String> = None;
            if let Some(obj) = curl_get_json(&format!("repos/{}/releases/tags/{}", args.repo, enc)) {
                if let Some(v) = obj.get("id") { id = Some(match v { serde_json::Value::Number(n) => n.to_string(), serde_json::Value::String(s) => s.clone(), _ => String::new() }); }
            }
            if id.is_none() {
                let find = run_gh(&["api", &format!("repos/{}/releases/tags/{}", args.repo, enc), "--jq", ".id"], None, None);
                if find.code == 0 && !find.stdout.trim().is_empty() { id = Some(find.stdout.trim().to_string()); }
            }
            let id = match id { Some(v) if !v.is_empty() => v, _ => {
                failed.push(serde_json::json!({ "kind": item.kind, "name": name, "error": "未找到 release" }));
                continue;
            }};
            if curl_write(&format!("repos/{}/releases/{}", args.repo, id), "DELETE", None) {
                GhResult { code: 0, stdout: String::new(), stderr: String::new() }
            } else {
                run_gh(&["api", "-X", "DELETE", &format!("repos/{}/releases/{}", args.repo, id)], None, None)
            }
        } else if item.kind == "tag" {
            let path = format!("repos/{}/git/refs/tags/{}", args.repo, name);
            if curl_write(&path, "DELETE", None) {
                GhResult { code: 0, stdout: String::new(), stderr: String::new() }
            } else {
                run_gh(&["api", "-X", "DELETE", &path], None, None)
            }
        } else {
            failed.push(serde_json::json!({ "kind": item.kind, "name": name, "error": "非法类型" }));
            continue;
        };
        if result.code == 0 {
            deleted.push(serde_json::json!({ "kind": item.kind, "name": name }));
        } else {
            let err = if result.stderr.is_empty() { result.stdout } else { result.stderr };
            failed.push(serde_json::json!({ "kind": item.kind, "name": name, "error": err }));
        }
    }
    Ok(serde_json::json!({ "ok": true, "source": "gh", "deleted": deleted, "failed": failed }))
}

#[tauri::command]
pub async fn cmd_releases_delete(args: ReleaseDeleteArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || releases_delete_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("任务执行失败: {}", e)))
}

#[derive(Deserialize)]
pub struct ReleaseMirrorArgs {
    pub repo: String,
    pub upstream: String,
    #[serde(default)]
    pub releases: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

fn ref_sha(repo: &str, tag: &str, used_gh: &std::cell::Cell<bool>) -> Option<String> {
    let enc: String = tag.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' }).collect();
    if let Some(obj) = curl_get_json(&format!("repos/{}/git/ref/tags/{}", repo, enc)) {
        if let Some(v) = obj.get("object").and_then(|o| o.get("sha")).and_then(|v| v.as_str()) {
            return Some(v.to_string());
        }
    }
    let r = run_gh(&["api", &format!("repos/{}/git/ref/tags/{}", repo, enc), "--jq", ".object.sha"], None, None);
    if r.code == 0 && !r.stdout.trim().is_empty() {
        used_gh.set(true);
        return Some(r.stdout.trim().to_string());
    }
    None
}

fn cmd_releases_mirror_impl(args: ReleaseMirrorArgs) -> Result<serde_json::Value, String> {
    let upstream = args.upstream.trim();
    if !is_owner_repo(upstream) { return Err("upstream 格式应为 owner/repo".into()); }
    let mut releases: Vec<String> = args.releases.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    let mut tags: Vec<String> = args.tags.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    // 单次同步限量：防止一次创建几十个 tag/ref 触发风控与连锁 workflow
    let batch_limit: usize = std::env::var("FM_MIRROR_BATCH_LIMIT").ok()
        .and_then(|v| v.parse().ok()).unwrap_or(10);
    let total = releases.len() + tags.len();
    let truncated = if total > batch_limit {
        let cut = total - batch_limit;
        if releases.len() > batch_limit {
            tags.clear();
            releases.truncate(batch_limit);
        } else {
            let left = batch_limit - releases.len();
            tags.truncate(left);
        }
        cut
    } else { 0 };
    let mut mirrored = Vec::new();
    let mut failed = Vec::new();
    let used_gh = std::cell::Cell::new(false);

    // 确保 fork 上存在该 tag（不存在则从上游 git ref 复制）
    let ensure_tag = |tag: &str| -> Result<(), String> {
        if ref_sha(&args.repo, tag, &used_gh).is_some() { return Ok(()); }
        let up_sha = ref_sha(upstream, tag, &used_gh).ok_or_else(|| "上游 tag 不存在".to_string())?;
        let payload = serde_json::json!({ "ref": format!("refs/tags/{}", tag), "sha": up_sha });
        if curl_write(&format!("repos/{}/git/refs", args.repo), "POST", Some(&payload)) { return Ok(()); }
        used_gh.set(true);
        let create_ref = run_gh(
            &["api", "-X", "POST", &format!("repos/{}/git/refs", args.repo), "--input", "-"],
            Some(&payload.to_string()), None,
        );
        if create_ref.code != 0 { return Err("创建 tag 失败".into()); }
        Ok(())
    };

    // 完整镜像 release（含 tag）
    for tag in &releases {
        let enc: String = tag.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' }).collect();
        let meta = match curl_get_json(&format!("repos/{}/releases/tags/{}", upstream, enc)) {
            Some(v) => v,
            None => {
                used_gh.set(true);
                let meta_r = run_gh(
                    &["api", &format!("repos/{}/releases/tags/{}", upstream, tag), "--jq", "@json"],
                    None, None,
                );
                if meta_r.code != 0 {
                    failed.push(serde_json::json!({ "name": tag, "tag": tag, "kind": "release", "error": "读取上游 release 失败" }));
                    continue;
                }
                match serde_json::from_str::<serde_json::Value>(&meta_r.stdout) {
                    Ok(v) => v,
                    Err(_) => { failed.push(serde_json::json!({ "name": tag, "tag": tag, "kind": "release", "error": "解析上游 release 失败" })); continue; }
                }
            }
        };
        if let Err(e) = ensure_tag(tag) {
            failed.push(serde_json::json!({ "name": tag, "tag": tag, "kind": "release", "error": e }));
            continue;
        }
        let payload = serde_json::json!({
            "tag_name": meta.get("tag_name").and_then(|v| v.as_str()).unwrap_or(tag),
            "name": meta.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(tag),
            "body": meta.get("body").and_then(|v| v.as_str()).unwrap_or(""),
            "draft": meta.get("draft").and_then(|v| v.as_bool()).unwrap_or(false),
            "prerelease": meta.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false)
        }).to_string();
        let rel_payload: serde_json::Value = serde_json::from_str(&payload).unwrap_or(serde_json::Value::Null);
        let rel_ok = curl_write(&format!("repos/{}/releases", args.repo), "POST", Some(&rel_payload));
        let created = if rel_ok { true } else {
            used_gh.set(true);
            let create_rel = run_gh(
                &["api", "-X", "POST", &format!("repos/{}/releases", args.repo), "--input", "-"],
                Some(&payload), None,
            );
            if create_rel.code == 0 { true } else {
                let err = if create_rel.stderr.is_empty() { create_rel.stdout.clone() } else { create_rel.stderr.clone() };
                failed.push(serde_json::json!({ "name": tag, "tag": tag, "kind": "release", "error": err }));
                false
            }
        };
        if created {
            // 只镜像元数据（tag/标题/正文/pre），assets 由云端 workflow 负责，不在本地下载上传。
            mirrored.push(serde_json::json!({ "name": tag, "kind": "release" }));
        }
    }

    // 只同步 tag（上游可能没有对应 release）
    for tag in &tags {
        if let Err(e) = ensure_tag(tag) {
            failed.push(serde_json::json!({ "name": tag, "tag": tag, "kind": "tag", "error": e }));
            continue;
        }
        mirrored.push(serde_json::json!({ "name": tag, "kind": "tag" }));
    }
    let source = if api_token().is_some() { if used_gh.get() { "curl+gh" } else { "curl" } } else { "gh" };
    Ok(serde_json::json!({ "ok": true, "source": source, "mirrored": mirrored, "failed": failed, "truncated": truncated, "batchLimit": batch_limit }))
}

#[tauri::command]
pub async fn cmd_releases_mirror(args: ReleaseMirrorArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_releases_mirror_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

#[derive(Deserialize)]
pub struct ReleaseSnapshotArgs {
    pub repo: String,
    pub prefix: String,
    pub branch: String,
}

fn cmd_releases_snapshot_impl(args: ReleaseSnapshotArgs) -> Result<serde_json::Value, String> {
    let prefix = args.prefix.trim();
    if prefix.chars().any(|c| c == '\r' || c == '\n' || c == '\'' || c == '"' || c == '/' || c.is_whitespace()) {
        return Err("tag 前缀含有不允许的字符".into());
    }
    let branch = if args.branch.trim().is_empty() { "HEAD" } else { args.branch.trim() };
    let mut used_gh = false;
    let mut sha = String::new();
    if let Some(obj) = curl_get_json(&format!("repos/{}/branches/{}", args.repo, branch)) {
        if let Some(v) = obj.get("commit").and_then(|c| c.get("sha")).and_then(|v| v.as_str()) {
            sha = v.to_string();
        }
    }
    if sha.is_empty() {
        used_gh = true;
        let head = run_gh(&["api", &format!("repos/{}/branches/{}", args.repo, branch), "--jq", ".commit.sha"], None, None);
        if head.code == 0 { sha = head.stdout.trim().to_string(); }
    }
    if sha.is_empty() {
        if let Some(obj) = curl_get_json(&format!("repos/{}/commits/HEAD", args.repo)) {
            if let Some(v) = obj.get("sha").and_then(|v| v.as_str()) { sha = v.to_string(); }
        }
    }
    if sha.is_empty() {
        used_gh = true;
        let alt = run_gh(&["api", &format!("repos/{}/commits/HEAD", args.repo), "--jq", ".sha"], None, None);
        if alt.code == 0 { sha = alt.stdout.trim().to_string(); }
    }
    if sha.is_empty() { return Err("无法读取 HEAD commit".into()); }
    let stamp = chrono_stamp();
    let tag = format!("{}{}", prefix, stamp);
    let payload = serde_json::json!({ "ref": format!("refs/tags/{}", tag), "sha": sha });
    let created = curl_write(&format!("repos/{}/git/refs", args.repo), "POST", Some(&payload));
    if !created {
        used_gh = true;
        let create = run_gh(
            &["api", "-X", "POST", &format!("repos/{}/git/refs", args.repo), "--input", "-"],
            Some(&payload.to_string()), None,
        );
        if create.code != 0 {
            return Err(if create.stderr.is_empty() { create.stdout } else { create.stderr });
        }
    }
    let source = if api_token().is_some() { if used_gh { "curl+gh" } else { "curl" } } else { "gh" };
    Ok(serde_json::json!({ "ok": true, "source": source, "tag": tag, "sha": sha }))
}

#[tauri::command]
pub async fn cmd_releases_snapshot(args: ReleaseSnapshotArgs) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || cmd_releases_snapshot_impl(args))
        .await
        .unwrap_or_else(|e| Err(format!("task failed: {}", e)))
}

fn chrono_stamp() -> String {
    // UTC 时间戳，格式 YYYYMMDDTHHMMSSZ（无需 chrono 依赖）
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86400;
    let rem = secs % 86400;
    let (y, m, d) = civil_from_days(days as i64);
    format!("{:04}{:02}{:02}T{:02}{:02}{:02}Z", y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    // Howard Hinnant 的 civil_from_days 算法
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}

// ============ 桌面端 OAuth（loopback 回调） ============

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if getrandom::getrandom(&mut buf).is_err() {
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for (i, b) in buf.iter_mut().enumerate() {
            *b = ((t >> ((i % 16) * 8)) & 0xff) as u8;
        }
    }
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

fn base64url(data: &[u8]) -> String {
    base64_encode(data)
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_string()
}

fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn html_page(title: &str, message: &str, ok: bool) -> String {
    let color = if ok { "#16a34a" } else { "#dc2626" };
    format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">\
         <title>{}</title><style>\
         body{{font-family:'Segoe UI',system-ui,sans-serif;display:flex;align-items:center;\
         justify-content:center;min-height:100vh;margin:0;background:#f6f5f2;color:#0f172a}}\
         .card{{max-width:440px;padding:2rem 2.5rem;background:#fff;border:1px solid #e3e8f0;\
         border-radius:18px;box-shadow:0 22px 48px rgba(15,23,42,.12);text-align:center}}\
         h1{{font-size:1.15rem;margin:0 0 .6rem;color:{}}}</style></head>\
         <body><div class=\"card\"><h1>{}</h1><p>{}</p>\
         <p style=\"color:#64748b;font-size:.85rem\">此窗口可以关闭，回到 Fork Manager 继续使用。</p>\
         </div></body></html>",
        title, color, title, message
    )
}

fn respond_html(stream: &mut TcpStream, status: &str, html: &str) {
    let body = html.as_bytes();
    let resp = format!(
        "HTTP/1.1 {}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query(target: &str) -> Vec<(String, String)> {
    let q = target.splitn(2, '?').nth(1).unwrap_or("");
    q.split('&')
        .filter(|p| !p.is_empty())
        .map(|pair| {
            let mut it = pair.splitn(2, '=');
            let k = it.next().unwrap_or("").to_string();
            let v = it.next().unwrap_or("").to_string();
            (k, percent_decode(&v))
        })
        .collect()
}

/// 后台线程：等待浏览器回调，换取 token 并建立会话
fn oauth_listener(listener: TcpListener, nonce: String, verifier: String) {
    listener.set_nonblocking(true).ok();
    let deadline = Instant::now() + Duration::from_secs(300);
    let stream = loop {
        if Instant::now() > deadline {
            set_oauth_phase(OauthPhase::Failed("登录超时，请重新发起".into()));
            return;
        }
        match listener.accept() {
            Ok((s, _)) => break Some(s),
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(250))
            }
            Err(_) => {
                set_oauth_phase(OauthPhase::Failed("本地回调监听失败".into()));
                return;
            }
        }
    };
    let Some(mut stream) = stream else { return };

    stream.set_read_timeout(Some(Duration::from_secs(10))).ok();
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 2048];
    let request = loop {
        match stream.read(&mut chunk) {
            Ok(0) => break String::from_utf8_lossy(&buf).into_owned(),
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 16384 {
                    break String::from_utf8_lossy(&buf).into_owned();
                }
            }
            Err(_) => break String::from_utf8_lossy(&buf).into_owned(),
        }
    };

    let first_line = request.lines().next().unwrap_or("").to_string();
    let target = first_line.split_whitespace().nth(1).unwrap_or("").to_string();
    let params = parse_query(&target);
    let get = |k: &str| {
        params
            .iter()
            .find(|(key, _)| key == k)
            .map(|(_, v)| v.clone())
            .unwrap_or_default()
    };

    // nonce 是本地随机值，只有本应用发起的登录才持有，作为主要校验
    if get("nonce") != nonce {
        respond_html(
            &mut stream,
            "403 Forbidden",
            &html_page("请求无效", "回调校验失败，请回到 Fork Manager 重新发起登录。", false),
        );
        set_oauth_phase(OauthPhase::Failed("回调校验失败".into()));
        return;
    }

    let error = get("error");
    if !error.is_empty() {
        let desc = get("error_description");
        let msg = if error == "access_denied" {
            "你在 GitHub 上取消了授权。".to_string()
        } else if !desc.is_empty() {
            format!("授权失败：{}", desc)
        } else {
            format!("授权失败：{}", error)
        };
        respond_html(&mut stream, "200 OK", &html_page("登录未完成", &msg, false));
        set_oauth_phase(OauthPhase::Failed(msg));
        return;
    }

    let code = get("code");
    if code.is_empty() {
        respond_html(
            &mut stream,
            "400 Bad Request",
            &html_page("缺少授权码", "回调里没有 code 参数，请重新发起登录。", false),
        );
        set_oauth_phase(OauthPhase::Failed("回调缺少 code 参数".into()));
        return;
    }

    // 用 PKCE 换取 access_token（gh api 直接调 GitHub 端点）
    let exchange = run_gh(
        &[
            "api",
            "-X",
            "POST",
            "https://github.com/login/oauth/access_token",
            "-H",
            "Accept: application/json",
            "-f",
            &format!("client_id={}", COPILOT_CLIENT_ID),
            "-f",
            &format!("client_secret={}", COPILOT_CLIENT_SECRET),
            "-f",
            &format!("code={}", code),
            "-f",
            &format!("redirect_uri={}", COPILOT_REDIRECT_URI),
            "-f",
            &format!("code_verifier={}", verifier),
        ],
        None,
        None,
    );
    let token_json: serde_json::Value = serde_json::from_str(&exchange.stdout).unwrap_or_default();
    let access_token = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if access_token.is_empty() {
        let desc = token_json
            .get("error_description")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let err = desc
            .or_else(|| {
                token_json
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| {
                if exchange.code != 0 && !exchange.stderr.is_empty() {
                    exchange.stderr.clone()
                } else {
                    "换取 token 失败".into()
                }
            });
        respond_html(&mut stream, "200 OK", &html_page("登录失败", &err, false));
        set_oauth_phase(OauthPhase::Failed(err));
        return;
    }

    let user_result = run_gh(&["api", "user", "--jq", "@json"], None, Some(&access_token));
    let user: serde_json::Value = serde_json::from_str(&user_result.stdout).unwrap_or_default();
    if user_result.code != 0 || user.get("login").is_none() {
        let err = if user_result.stderr.is_empty() {
            "获取 GitHub 用户信息失败".to_string()
        } else {
            user_result.stderr.clone()
        };
        respond_html(&mut stream, "200 OK", &html_page("登录失败", &err, false));
        set_oauth_phase(OauthPhase::Failed(err));
        return;
    }

    set_token(Some(access_token));
    set_user(Some(user.clone()));
    set_oauth_phase(OauthPhase::Done);
    let login = user
        .get("login")
        .and_then(|v| v.as_str())
        .unwrap_or("GitHub")
        .to_string();
    respond_html(
        &mut stream,
        "200 OK",
        &html_page("登录成功", &format!("已登录为 <b>{}</b>。", login), true),
    );
}

fn set_oauth_phase(phase: OauthPhase) {
    if let Ok(mut g) = OAUTH.lock() {
        *g = Some(phase);
    }
}

fn oauth_error_now() -> Option<String> {
    OAUTH.lock().ok().and_then(|g| match g.as_ref() {
        Some(OauthPhase::Failed(e)) => Some(e.clone()),
        _ => None,
    })
}

#[tauri::command]
pub fn cmd_oauth_start() -> Result<serde_json::Value, String> {
    // 已有进行中的登录则复用，避免重复监听
    if let Ok(g) = OAUTH.lock() {
        if let Some(OauthPhase::Pending(p)) = g.as_ref() {
            let left = 300 - p.started_at.elapsed().as_secs();
            if left > 10 {
                return Ok(serde_json::json!({
                    "ok": true,
                    "authUrl": p.auth_url,
                    "expiresIn": left,
                    "intervalSeconds": 1
                }));
            }
        }
    }

    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("无法监听本地端口：{}", e))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let nonce = random_hex(16);
    let verifier = random_hex(32);
    let callback = format!("http://127.0.0.1:{}/callback?nonce={}", port, nonce);
    let challenge = base64url(&Sha256::digest(verifier.as_bytes()));

    let params = [
        ("client_id", COPILOT_CLIENT_ID.to_string()),
        ("redirect_uri", COPILOT_REDIRECT_URI.to_string()),
        ("scope", COPILOT_SCOPE.to_string()),
        ("state", callback.clone()),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256".to_string()),
        ("get_started_with", "copilot-vscode".to_string()),
        ("prompt", "select_account".to_string()),
    ];
    let query = params
        .iter()
        .map(|(k, v)| format!("{}={}", k, urlencode(v)))
        .collect::<Vec<_>>()
        .join("&");
    let auth_url = format!("https://github.com/login/oauth/authorize?{}", query);

    set_oauth_phase(OauthPhase::Pending(OauthPending {
        started_at: Instant::now(),
        auth_url: auth_url.clone(),
    }));

    thread::spawn(move || oauth_listener(listener, nonce, verifier));

    Ok(serde_json::json!({
        "ok": true,
        "authUrl": auth_url,
        "expiresIn": 300,
        "intervalSeconds": 1
    }))
}

#[tauri::command]
pub fn cmd_oauth_status() -> serde_json::Value {
    let (phase, remaining) = match OAUTH.lock() {
        Ok(g) => match g.as_ref() {
            Some(OauthPhase::Pending(p)) => {
                let left = 300i64 - p.started_at.elapsed().as_secs() as i64;
                ("pending".to_string(), left.max(0))
            }
            Some(OauthPhase::Done) => ("done".to_string(), 0),
            Some(OauthPhase::Failed(_)) => ("failed".to_string(), 0),
            None => ("idle".to_string(), 0),
        },
        Err(_) => ("idle".to_string(), 0),
    };
    let error = if phase == "failed" { oauth_error_now() } else { None };
    serde_json::json!({ "ok": true, "phase": phase, "remaining": remaining, "error": error })
}

/// 开始一轮配置前清除取消标志。
#[tauri::command]
pub fn cmd_config_begin() -> serde_json::Value {
    if let Ok(mut g) = CONFIG_CANCEL_AT.lock() { *g = None; }
    serde_json::json!({ "ok": true })
}

/// 取消当前配置：置位标志并杀掉正在运行的 gh 进程树，真正中断后台命令。
#[tauri::command]
pub fn cmd_config_cancel() -> serde_json::Value {
    if let Ok(mut g) = CONFIG_CANCEL_AT.lock() { *g = Some(Instant::now()); }
    let pid = CURRENT_GH_PID.lock().ok().and_then(|g| *g);
    if let Some(pid) = pid {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut killer = Command::new("taskkill");
            killer.args(["/PID", &pid.to_string(), "/T", "/F"]);
            killer.creation_flags(0x08000000); // CREATE_NO_WINDOW
            let _ = killer.output();
        }
        #[cfg(not(windows))]
        {
            let _ = Command::new("kill").arg("-9").arg(pid.to_string()).output();
        }
    }
    serde_json::json!({ "ok": true })
}

#[tauri::command]
pub fn cmd_open_url(url: String) -> Result<(), String> {
    // 只允许 http(s) 外链（仓库主页、workflow run、OAuth 授权页等），
    // 拒绝 file:// / javascript: / data: 等协议以防滥用。
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return Err("只允许打开 http(s) 链接".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "", &url]);
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd.spawn().map_err(|e| format!("打开浏览器失败：{}", e))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("打开浏览器失败：{}", e))?;
        Ok(())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("打开浏览器失败：{}", e))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write as IoWrite};
    use std::net::TcpStream;

    /// 模板在编译期嵌入，不依赖运行时文件系统（避免 packaged app 的 os error 3）
    #[test]
    fn workflow_template_is_embedded_at_compile_time() {
        assert!(WORKFLOW_TEMPLATE.contains("name: Sync upstream"));
        assert!(WORKFLOW_TEMPLATE.contains("{{UPSTREAM}}"));
        assert!(WORKFLOW_TEMPLATE.contains("{{BRANCH}}"));
        assert!(WORKFLOW_TEMPLATE.contains("{{SECRET_NAME}}"));
        assert!(WORKFLOW_TEMPLATE.contains("{{TAG_PREFIX}}"));
        assert!(WORKFLOW_TEMPLATE.contains("{{RELEASE_MODE}}"));
    }

    /// render_workflow 正确替换所有占位符，并保留 GitHub Actions 的 ${{ }} 表达式
    #[test]
    fn render_workflow_replaces_placeholders() {
        let cfg = SyncConfig {
            upstream: String::new(),
            branch: String::new(),
            secret_name: "MY_PAT".into(),
            workflow_path: ".github/workflows/sync-upstream.yml".into(),
            tag_prefix: "pre-sync/".into(),
            release_mode: "all".into(),
            mirror_release: None,
            workflow_id: String::new(),
        };
        let out = render_workflow(&cfg, "owner/upstream", "master").unwrap();
        // 占位符全部替换
        assert!(!out.contains("{{UPSTREAM}}"));
        assert!(!out.contains("{{BRANCH}}"));
        assert!(!out.contains("{{SECRET_NAME}}"));
        assert!(!out.contains("{{TAG_PREFIX}}"));
        assert!(!out.contains("{{RELEASE_MODE}}"));
        // 替换成期望值
        assert!(out.contains("default: 'owner/upstream'"));
        assert!(out.contains("default: 'master'"));
        assert!(out.contains("default: 'all'"));
        assert!(out.contains("default: 'pre-sync/'"));
        // secret 占位符嵌在 GitHub 表达式里，替换后应保留 ${{ secrets.MY_PAT }} 结构
        assert!(out.contains("${{ secrets.MY_PAT }}"));
        // GitHub Actions 表达式未被误伤
        assert!(out.contains("${{ inputs.upstream }}"));
        assert!(out.contains("${{ github.repository }}"));
    }

    /// RFC 7636 附录 B 官方测试向量，验证 PKCE S256 实现正确
    #[test]
    fn pkce_matches_rfc7636_vector() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let challenge = base64url(&Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }

    #[test]
    fn percent_decode_handles_utf8_and_plus() {
        assert_eq!(percent_decode("a%20b"), "a b");
        assert_eq!(percent_decode("a+b"), "a+b"); // query 里 + 不当空格（我们只解 %XX）
        assert_eq!(percent_decode("%E4%B8%AD%E6%96%87"), "中文");
        assert_eq!(percent_decode("plain"), "plain");
        assert_eq!(percent_decode("%ZZ"), "%ZZ"); // 非法转义原样保留
    }

    #[test]
    fn parse_query_extracts_nonce_and_code() {
        let params = parse_query("/callback?nonce=abc123&code=gh_code&state=http%3A%2F%2Fx");
        let get = |k: &str| {
            params
                .iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.clone())
                .unwrap_or_default()
        };
        assert_eq!(get("nonce"), "abc123");
        assert_eq!(get("code"), "gh_code");
        assert_eq!(get("state"), "http://x");
        assert_eq!(get("missing"), "");
    }

    #[test]
    fn parse_query_without_query_string_is_empty() {
        assert!(parse_query("/callback").is_empty());
    }

    #[test]
    fn validate_owner_repo_format() {
        assert!(is_owner_repo("owner/repo"));
        assert!(is_owner_repo("foo-bar/baz.qux_1"));
        assert!(!is_owner_repo(""));
        assert!(!is_owner_repo("owner"));
        assert!(!is_owner_repo("owner/repo/extra"));
        assert!(!is_owner_repo("/repo"));
        assert!(!is_owner_repo("owner/"));
        assert!(!is_owner_repo("owner repo/x"));
    }

    #[test]
    fn validate_sync_config_matches_web_rules() {
        let mut cfg = SyncConfig::default();
        cfg.secret_name = "SYNC_PAT".into();
        cfg.workflow_path = ".github/workflows/sync-upstream.yml".into();
        cfg.tag_prefix = "pre-sync/".into();

        // 合法配置
        assert!(validate_sync_inputs(&cfg, "owner/repo").is_ok());

        // branch 非法字符
        let mut bad = cfg.clone();
        bad.branch = "feat/x; rm -rf".into();
        assert!(validate_sync_inputs(&bad, "owner/repo").is_err());

        // secret 名含非法字符
        let mut bad = cfg.clone();
        bad.secret_name = "BAD-NAME".into();
        assert!(validate_sync_inputs(&bad, "owner/repo").is_err());

        // tag_prefix 含换行
        let mut bad = cfg.clone();
        bad.tag_prefix = "a\nb".into();
        assert!(validate_sync_inputs(&bad, "owner/repo").is_err());

        // upstream 格式错误
        assert!(validate_sync_inputs(&cfg, "not-a-repo").is_err());
    }

    #[test]
    fn random_hex_has_requested_length() {
        let a = random_hex(16);
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        // 两次生成不应相同（熵充足）
        assert_ne!(a, random_hex(16));
    }

    /// 端到端：发起 OAuth → 拿到 authUrl → 模拟浏览器回调 → 验证 nonce 校验与错误分支
    #[test]
    fn oauth_loopback_rejects_wrong_nonce() {
        let started = cmd_oauth_start().expect("start should bind a port");
        let auth_url = started["authUrl"].as_str().expect("authUrl").to_string();

        // authUrl 必须是 GitHub 授权页且带 PKCE 参数
        assert!(auth_url.starts_with("https://github.com/login/oauth/authorize?"));
        assert!(auth_url.contains("client_id=01ab8ac9400c4e429b23"));
        assert!(auth_url.contains("code_challenge="));
        assert!(auth_url.contains("code_challenge_method=S256"));
        assert!(auth_url.contains("redirect_uri=https%3A%2F%2Fvscode.dev%2Fredirect"));

        // 从 state 参数里取出本地回调地址（含 port 与 nonce）
        let state = auth_url
            .split("state=")
            .nth(1)
            .and_then(|s| s.split('&').next())
            .unwrap_or_default()
            .to_string();
        let callback = percent_decode(&state);
        assert!(callback.starts_with("http://127.0.0.1:"), "callback={}", callback);
        let nonce = callback
            .split("nonce=")
            .nth(1)
            .unwrap_or_default()
            .to_string();
        assert_eq!(nonce.len(), 32);

        // 模拟浏览器带着错误 nonce 回来 → 期望 403
        let bad = callback.replace(&nonce, "00000000000000000000000000000000");
        let resp = http_get(&bad);
        assert!(resp.starts_with("HTTP/1.1 403"), "resp={}", &resp[..resp.len().min(40)]);

        // 恢复状态，避免影响其它测试
        set_oauth_phase(OauthPhase::Failed("test-reset".into()));
    }

    /// 正确 nonce 但缺少 code → 期望 400
    #[test]
    fn oauth_loopback_requires_code() {
        let started = cmd_oauth_start().expect("start");
        let auth_url = started["authUrl"].as_str().unwrap().to_string();
        let state = auth_url
            .split("state=")
            .nth(1)
            .and_then(|s| s.split('&').next())
            .unwrap_or_default()
            .to_string();
        let callback = percent_decode(&state);

        let resp = http_get(&callback);
        assert!(resp.starts_with("HTTP/1.1 400"), "resp={}", &resp[..resp.len().min(40)]);

        set_oauth_phase(OauthPhase::Failed("test-reset".into()));
    }

    /// 复用进行中的登录：10 秒内二次 start 应返回同一个 authUrl
    #[test]
    fn oauth_start_reuses_pending_login() {
        let a = cmd_oauth_start().expect("start1");
        let b = cmd_oauth_start().expect("start2");
        assert_eq!(
            a["authUrl"].as_str().unwrap(),
            b["authUrl"].as_str().unwrap(),
            "pending 登录应被复用而不是新建端口"
        );
        set_oauth_phase(OauthPhase::Failed("test-reset".into()));
    }

    #[test]
    fn open_url_rejects_unsafe_protocols() {
        // 危险协议必须拒绝
        assert!(cmd_open_url("file:///C:/Windows/System32".into()).is_err());
        assert!(cmd_open_url("javascript:alert(1)".into()).is_err());
        assert!(cmd_open_url("data:text/html,<script>".into()).is_err());
        assert!(cmd_open_url("ftp://example.com/x".into()).is_err());
        // http(s) 外链（仓库主页 / workflow run / OAuth 授权页）应被放行。
        // 实际打开在测试环境无头，这里只验证不被安全规则拒绝。
        assert!(cmd_open_url("https://github.com/login/oauth/authorize".into()).is_ok());
        assert!(cmd_open_url("https://github.com/fengjay01/karaoke".into()).is_ok());
        assert!(cmd_open_url("https://evil.example.com/x".into()).is_ok());
    }

    /// 极简 HTTP GET 客户端（仅测试用）
    fn http_get(url: &str) -> String {
        let rest = url
            .trim_start_matches("http://")
            .split_once('/')
            .map(|(hp, path)| (hp.to_string(), format!("/{}", path)))
            .unwrap_or_else(|| (url.to_string(), "/".to_string()));
        let (hostport, path) = rest;
        let mut stream = TcpStream::connect(&hostport).expect("connect to loopback");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let req = format!("GET {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n", path, hostport);
        stream.write_all(req.as_bytes()).unwrap();
        let mut out = String::new();
        let _ = stream.read_to_string(&mut out);
        out
    }
}
