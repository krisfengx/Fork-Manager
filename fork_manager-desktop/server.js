const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { AsyncLocalStorage } = require('async_hooks');

const PORT = Number(process.env.PORT || 8765);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const TEMPLATE_PATH = path.join(ROOT, 'templates', 'sync-upstream.yml.tpl');
const OAUTH_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const OAUTH_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';
const OAUTH_REDIRECT_URI = process.env.GITHUB_OAUTH_REDIRECT_URI || `http://127.0.0.1:${PORT}/auth/callback`;
const OAUTH_SCOPE = 'repo workflow read:user';
const DEVICE_CLIENT_ID = process.env.GITHUB_DEVICE_CLIENT_ID || OAUTH_CLIENT_ID;
const DEVICE_SCOPE = process.env.GITHUB_DEVICE_SCOPE || OAUTH_SCOPE;
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const COPILOT_CLIENT_ID = '01ab8ac9400c4e429b23';
const COPILOT_CLIENT_SECRET = '2af589bb2ffd03a29cc0df83f767e3f6693f14cd';
const COPILOT_REDIRECT_URI = 'https://vscode.dev/redirect';
const COPILOT_SCOPE = 'read:user repo user:email workflow';
const sessions = new Map();
const deviceFlows = new Map();
const copilotPending = new Map();
const oauthStates = new Map();
const tokenStore = new AsyncLocalStorage();
let configCancelledAt = 0;
const CONFIG_CANCEL_WINDOW_MS = 20000;
function isConfigCancelled() { return Date.now() - configCancelledAt < CONFIG_CANCEL_WINDOW_MS; }
let currentGhProc = null;

function randomId() {
  return crypto.randomBytes(24).toString('hex');
}

function parseCookies(header) {
  const result = {};
  String(header || '').split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index === -1) return;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) result[key] = decodeURIComponent(value);
  });
  return result;
}

function getSession(req) {
  const sid = parseCookies(req.headers.cookie).fm_session;
  if (!sid) return null;
  const session = sessions.get(sid);
  if (!session || Date.now() - session.createdAt > SESSION_MAX_AGE) {
    if (sid) sessions.delete(sid);
    return null;
  }
  return session;
}

function setCookie(res, name, value, maxAge) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAge !== undefined) parts.push(`Max-Age=${Math.floor(maxAge / 1000)}`);
  res.setHeader('Set-Cookie', parts.join('; '));
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function createSession(res, token, user) {
  const sid = randomId();
  sessions.set(sid, { token, user, createdAt: Date.now() });
  setCookie(res, 'fm_session', sid, SESSION_MAX_AGE);
  return sid;
}

function pkceChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

function baseUrlFromRequest(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  return `http://${req.headers.host || `127.0.0.1:${PORT}`}`;
}

async function handleCopilotCallback(res, nonce, code, state) {
  const pending = copilotPending.get(String(nonce || ''));
  if (!pending) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('登录请求不存在或已过期，请重新发起。');
    return;
  }
  copilotPending.delete(nonce);
  if (!code || state !== pending.state) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('登录回调校验失败，请重新发起。');
    return;
  }
  try {
    const body = new URLSearchParams({
      client_id: COPILOT_CLIENT_ID,
      client_secret: COPILOT_CLIENT_SECRET,
      code,
      redirect_uri: COPILOT_REDIRECT_URI,
      grant_type: 'authorization_code',
      code_verifier: pending.codeVerifier
    });
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'fork-manager'
      },
      body: body.toString()
    });
    const tokenData = await tokenResponse.json();
    if (tokenData.error || !tokenData.access_token) {
      throw new Error(tokenData.error_description || tokenData.error || '换取 token 失败');
    }
    const userResult = await runGh(['api', 'user', '--jq', '@json'], { token: tokenData.access_token });
    if (userResult.code !== 0 || !userResult.stdout) {
      throw new Error(userResult.stderr || '获取用户信息失败');
    }
    const user = JSON.parse(userResult.stdout);
    createSession(res, tokenData.access_token, user);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"></head><body><p>登录成功，正在返回 Fork Manager...</p></body></html>');
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`GitHub 登录失败：${err.message}`);
  }
}

// ============ API 节流 / 限流退避 ============
// 背景：短时高频 API + 大量 workflow 触发会导致 GitHub 风控封号。
// 所有出站调用统一经过 apiAcquire()，保证相邻请求间隔；遇到 403/429 全局冷却 + 指数退避。
const API_MIN_INTERVAL_MS = Number(process.env.FM_API_INTERVAL_MS || 300); // 相邻请求最小间隔
let _apiChain = Promise.resolve();   // 串行化请求发放
let _apiLastAt = 0;
let _apiCooldownUntil = 0;
let _backoff = 0;

function apiAcquire() {
  const task = _apiChain.then(async () => {
    let wait = 0;
    const now = Date.now();
    if (_apiCooldownUntil > now) wait = _apiCooldownUntil - now;
    const since = now - _apiLastAt;
    if (since < API_MIN_INTERVAL_MS) wait = Math.max(wait, API_MIN_INTERVAL_MS - since);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    _apiLastAt = Date.now();
  });
  _apiChain = task.catch(() => {});
  return task;
}

// 记录响应状态：403/429 视为限流，抬高全局冷却时间并指数退避（上限 60s）
function apiNoteStatus(status) {
  if (status === 403 || status === 429) {
    _backoff = Math.min(_backoff + 1, 6);
    const ms = Math.min(1000 * Math.pow(2, _backoff), 60000);
    _apiCooldownUntil = Math.max(_apiCooldownUntil, Date.now() + ms);
    return true;
  }
  if (status >= 200 && status < 300) {
    // 成功后逐级衰减退避，避免永久慢速
    if (_backoff > 0) _backoff -= 1;
  }
  return false;
}

function runGh(args, options = {}) {
  const stdin = options.stdin === undefined ? null : options.stdin;
  const timeout = options.timeout || 180000;
  // 配置取消期间不再发起新的 gh 调用
  if (isConfigCancelled()) {
    return Promise.resolve({ code: -2, stdout: '', stderr: '配置已取消' });
  }
  return apiAcquire().then(() => new Promise((resolve, reject) => {
    const token = options.token || tokenStore.getStore();
    const env = { ...process.env, ...(options.env || {}) };
    if (token) env.GH_TOKEN = token;
    const proc = spawn('gh', args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      cwd: options.cwd || undefined
    });
    currentGhProc = proc;
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error('gh command timed out'));
    }, timeout);

    proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    proc.on('error', (err) => {
      clearTimeout(timer);
      if (currentGhProc === proc) currentGhProc = null;
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (currentGhProc === proc) currentGhProc = null;
      // gh 的限流信息在 stderr，粗略识别
      if (/rate limit|secondary rate limit|abuse detection/i.test(stderr)) apiNoteStatus(403);
      resolve({ code: code || 0, stdout: stdout.trim(), stderr: stderr.trim() });
    });

    if (stdin === null) {
      proc.stdin.end();
    } else {
      proc.stdin.write(stdin);
      proc.stdin.end();
    }
  }));
}

// 用 curl 执行写请求（DELETE/POST），自动读系统代理，比 spawn gh 快；返回 { ok, body, status }
function curlWrite(apiPath, method, token, bodyObj) {
  return apiAcquire().then(() => new Promise((resolve) => {
    const args = ['-sS', '-X', method, '--max-time', '60',
      '-w', '\n%{http_code}',
      '-H', `Authorization: Bearer ${token}`,
      '-H', 'Accept: application/vnd.github+json',
      '-H', 'User-Agent: ForkManager'];
    if (bodyObj) args.push('-H', 'Content-Type: application/json', '--data', JSON.stringify(bodyObj));
    args.push(`https://api.github.com/${apiPath}`);
    const proc = spawn('curl', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', (c) => { out += c.toString(); });
    proc.on('close', () => {
      const idx = out.lastIndexOf('\n');
      const status = idx >= 0 ? Number(out.slice(idx + 1).trim()) : 0;
      const body = idx >= 0 ? out.slice(0, idx) : out;
      apiNoteStatus(status);
      resolve({ ok: status >= 200 && status < 300, status, body });
    });
    proc.on('error', () => resolve({ ok: false, status: 0, body: '' }));
  }));
}

async function ghJson(args, stdin) {
  const result = await runGh(args, stdin === undefined ? {} : { stdin });
  if (result.code !== 0) {
    throw new Error(result.stderr || result.stdout || 'gh command failed');
  }
  if (!result.stdout) return null;
  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    return result.stdout;
  }
}

// 统一 GitHub 只读请求：优先 curl 直连（自动读系统 HTTPS_PROXY/HTTP_PROXY，端口变化自适应），
// 失败回退 gh。返回 { data, source }，source 为 'curl' 或 'gh'，供日志标注本次走的路径。
// token 优先用会话 token，其次取 gh auth token。
async function resolveToken(tokenOverride) {
  let token = tokenOverride || tokenStore.getStore() || null;
  if (!token) {
    try {
      const t = await runGh(['auth', 'token'], { token: null });
      if (t.code === 0 && t.stdout.trim()) token = t.stdout.trim();
    } catch (err) { /* 回退 gh */ }
  }
  return token;
}

function curlGetJson(apiPath, token) {
  return apiAcquire().then(() => new Promise((resolve) => {
    const url = `https://api.github.com/${apiPath}`;
    const args = [
      '-sS', '--max-time', '25',
      '-w', '\n%{http_code}',
      '-H', `Authorization: Bearer ${token}`,
      '-H', 'Accept: application/vnd.github+json',
      '-H', 'X-GitHub-Api-Version: 2022-11-28',
      '-H', 'User-Agent: ForkManager',
      url
    ];
    const proc = spawn('curl', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => proc.kill(), 30000);
    proc.stdout.on('data', (c) => { out += c.toString(); });
    proc.stderr.on('data', (c) => { err += c.toString(); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const idx = out.lastIndexOf('\n');
      const status = idx >= 0 ? Number(out.slice(idx + 1).trim()) : 0;
      const body = idx >= 0 ? out.slice(0, idx) : out;
      apiNoteStatus(status);
      if (code !== 0 || (status >= 200 && status < 300) === false) { resolve(null); return; }
      try { resolve(JSON.parse(body)); } catch (e) { resolve(null); }
    });
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
  }));
}

// 拉取完整列表（自动分页）。成功返回 { data: [...], source }，失败返回 { data: null, source: null }。
async function ghGetList(apiPath, tokenOverride) {
  const token = await resolveToken(tokenOverride);
  if (token) {
    const all = [];
    let page = 1;
    let ok = true;
    while (page <= 100) {
      const sep = apiPath.includes('?') ? '&' : '?';
      const url = `${apiPath}${sep}per_page=100&page=${page}`;
      const data = await curlGetJson(url, token);
      if (!Array.isArray(data)) { ok = false; break; }
      all.push(...data);
      if (data.length < 100) break;
      page += 1;
    }
    if (ok) return { data: all, source: 'curl' };
  }
  const r = await runGh(['api', apiPath, '--paginate', '--jq', '.[]|@json']);
  return r.code === 0 && r.stdout
    ? { data: parseJsonLines(r.stdout), source: 'gh' }
    : { data: null, source: null };
}

// 拉取分页对象列表（响应是对象，数组在某个 key 下，如 /actions/runs 的 workflow_runs）。
// extractor 从每页对象里取出数组；fallbackJq 是 gh 回退时展开数组的 jq 表达式。
async function ghGetPaged(apiPath, extractor, fallbackJq) {
  const token = await resolveToken(null);
  if (token) {
    const all = [];
    let page = 1;
    let ok = true;
    while (page <= 100) {
      const sep = apiPath.includes('?') ? '&' : '?';
      const data = await curlGetJson(`${apiPath}${sep}page=${page}`, token);
      if (!data || typeof data !== 'object') { ok = false; break; }
      const arr = extractor(data);
      if (!Array.isArray(arr)) { ok = false; break; }
      all.push(...arr);
      if (arr.length < 100) break;
      page += 1;
    }
    if (ok) return { data: all, source: 'curl' };
  }
  const r = await runGh(['api', apiPath, '--paginate', '--jq', fallbackJq]);
  return r.code === 0 && r.stdout
    ? { data: parseJsonLines(r.stdout), source: 'gh' }
    : { data: null, source: null };
}

// 拉取单个 JSON 对象/值。成功返回 { data, source }，失败 { data: null, source: null }。
async function ghGetOne(apiPath, tokenOverride) {
  const token = await resolveToken(tokenOverride);
  if (token) {
    const data = await curlGetJson(apiPath, token);
    if (data !== null) return { data, source: 'curl' };
  }
  const r = await runGh(['api', apiPath, '--jq', '@json']);
  if (r.code !== 0 || !r.stdout) return { data: null, source: null };
  try { return { data: JSON.parse(r.stdout), source: 'gh' }; }
  catch (e) { return { data: r.stdout, source: 'gh' }; }
}

// 兼容旧调用：仅取列表数组
async function ghFetchList(apiPath, tokenOverride) {
  const res = await ghGetList(apiPath, tokenOverride);
  return res.data;
}

function parseJsonLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk.toString();
      if (data.length > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml'
  };
  return map[ext] || 'application/octet-stream';
}

function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType(filePath) });
    res.end(data);
  });
}

function normalizeReleaseMode(cfg) {
  const mode = String(cfg.releaseMode || '').trim();
  if (mode === 'none' || mode === 'latest' || mode === 'all') return mode;
  // 兼容旧的 mirrorRelease 布尔值
  const legacy = cfg.mirrorRelease;
  if (legacy === false || legacy === 'false') return 'none';
  return 'all';
}

function validateConfig(cfg) {
  const upstream = String(cfg.upstream || '').trim();
  const branch = String(cfg.branch || '').trim();
  const secretName = String(cfg.secretName || 'SYNC_PAT').trim();
  const tagPrefix = String(cfg.tagPrefix === undefined ? 'pre-sync/' : cfg.tagPrefix);
  const workflowPath = String(cfg.workflowPath || '.github/workflows/sync-upstream.yml').trim();

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(upstream)) {
    throw new Error('upstream 格式应为 owner/repo');
  }
  if (!/^[A-Za-z0-9_./-]+$/.test(branch)) {
    throw new Error('branch 含有不允许的字符');
  }
  if (!/^[A-Za-z0-9_]+$/.test(secretName)) {
    throw new Error('secret 名只能包含字母、数字和下划线');
  }
  if (/[\r\n'\"]/.test(tagPrefix)) {
    throw new Error('tag_prefix 含有不允许的字符');
  }
  if (!/^[A-Za-z0-9_./-]+$/.test(workflowPath)) {
    throw new Error('workflow 路径含有不允许的字符');
  }

  return {
    upstream,
    branch,
    secretName,
    tagPrefix,
    workflowPath,
    releaseMode: normalizeReleaseMode(cfg)
  };
}

function renderWorkflow(cfg) {
  let text = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  text = text.replace(/\{\{UPSTREAM\}\}/g, cfg.upstream);
  text = text.replace(/\{\{BRANCH\}\}/g, cfg.branch);
  text = text.replace(/\{\{SECRET_NAME\}\}/g, cfg.secretName);
  text = text.replace(/\{\{TAG_PREFIX\}\}/g, cfg.tagPrefix);
  text = text.replace(/\{\{RELEASE_MODE\}\}/g, cfg.releaseMode);
  return text;
}

async function getDefaultBranch(repo) {
  const { data: info } = await ghGetOne(`repos/${repo}`);
  return info && info.default_branch ? info.default_branch : 'main';
}

async function resolveBranch(repo, desiredBranch) {
  const fallback = await getDefaultBranch(repo);
  if (!desiredBranch || desiredBranch === fallback) return fallback;
  // GitHub 的 branches/<name> 对不存在的分支可能仍返回默认分支(200)，
  // 必须核对返回的名称是否真的等于请求名称，否则会把 master 误判为存在。
  const { data: info } = await ghGetOne(`repos/${repo}/branches/${desiredBranch}`);
  const actual = info && info.name ? String(info.name).trim() : '';
  return actual === desiredBranch ? desiredBranch : fallback;
}

async function getUpstreamForRepo(repo) {
  const { data: info } = await ghGetOne(`repos/${repo}`);
  if (info && info.parent && info.parent.full_name) return info.parent.full_name;
  throw new Error('该仓库不是 fork，无法自动识别上游，请在配置中填写 upstream');
}

async function getWorkflowId(repo, workflowPath, workflowId) {
  if (workflowId) return String(workflowId);
  const got = await ghGetPaged(`repos/${repo}/actions/workflows`, (d) => d.workflows, '.workflows[]?|@json');
  if (!got.data) throw new Error('无法读取 workflows');
  const workflows = got.data;
  const found = workflows.find((wf) => wf.path === workflowPath || wf.name === 'Sync upstream');
  if (!found) {
    throw new Error('未找到 Sync upstream workflow，请先安装 workflow');
  }
  return String(found.id);
}

// 检查是否已有相同 workflow 的活跃 run（queued/in_progress），避免重复 dispatch 堆积
async function hasActiveSyncRun(repo, workflowId, token) {
  const path = `repos/${repo}/actions/workflows/${workflowId}/runs?per_page=100`;
  let runs = null;
  if (token) {
    const got = await ghGetPaged(path, (d) => d.workflow_runs, '.workflow_runs[]?|@json');
    if (got.data) runs = got.data;
  }
  if (!runs) {
    const r = await runGh(['api', path, '--paginate', '--jq', '.workflow_runs[]?|@json']);
    if (r.code === 0 && r.stdout) runs = parseJsonLines(r.stdout);
  }
  if (!runs) return false;
  return runs.some((run) => run.status === 'queued' || run.status === 'in_progress'
    || run.status === 'waiting' || run.status === 'requested');
}

async function handleApi(req, res, u) {
  const pathname = u.pathname;
  const method = req.method || 'GET';

  if (pathname === '/api/config/begin' && method === 'POST') {
    configCancelledAt = 0;
    sendJson(res, 200, { ok: true });
    return;
  }
  if (pathname === '/api/config/cancel' && method === 'POST') {
    configCancelledAt = Date.now();
    // 真正杀掉正在运行的 gh 进程树
    if (currentGhProc && currentGhProc.pid) {
      const pid = currentGhProc.pid;
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        } else {
          process.kill(pid, 'SIGKILL');
        }
      } catch (err) { /* 进程可能已退出 */ }
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/session' && method === 'GET') {
    const session = getSession(req);
    if (session) {
      sendJson(res, 200, {
        ok: true,
        authenticated: true,
        user: session.user,
        oauthConfigured: true
      });
      return;
    }
    const cliResult = await runGh(['api', 'user', '--jq', '@json']);
    let cliUser = null;
    if (cliResult.code === 0 && cliResult.stdout) {
      try { cliUser = JSON.parse(cliResult.stdout); } catch (err) { cliUser = null; }
    }
    sendJson(res, 200, {
      ok: true,
      authenticated: false,
      cliUser,
      oauthConfigured: Boolean(OAUTH_CLIENT_ID && OAUTH_CLIENT_SECRET),
      deviceConfigured: Boolean(DEVICE_CLIENT_ID)
    });
    return;
  }

  if (pathname === '/api/copilot/login/start' && method === 'POST') {
    const nonce = randomId();
    const codeVerifier = crypto.randomBytes(32).toString('hex');
    const callbackUrl = `${baseUrlFromRequest(req)}/auth/callback?nonce=${encodeURIComponent(nonce)}`;
    copilotPending.set(nonce, {
      state: callbackUrl,
      codeVerifier,
      createdAt: Date.now()
    });
    const params = new URLSearchParams({
      client_id: COPILOT_CLIENT_ID,
      redirect_uri: COPILOT_REDIRECT_URI,
      scope: COPILOT_SCOPE,
      state: callbackUrl,
      code_challenge: pkceChallenge(codeVerifier),
      code_challenge_method: 'S256',
      get_started_with: 'copilot-vscode',
      prompt: 'select_account'
    });
    sendJson(res, 200, {
      ok: true,
      authUrl: `https://github.com/login/oauth/authorize?${params.toString()}`,
      expiresIn: 300,
      intervalSeconds: 1
    });
    return;
  }

  if (pathname === '/api/device/start' && method === 'POST') {
    if (!DEVICE_CLIENT_ID) {
      throw new Error('未配置 GITHUB_DEVICE_CLIENT_ID，请设置后重启服务');
    }
    const response = await fetch('https://github.com/login/device/code', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'fork-manager'
      },
      body: JSON.stringify({ client_id: DEVICE_CLIENT_ID, scope: DEVICE_SCOPE })
    });
    const data = await response.json();
    if (data.error) throw new Error(data.error_description || data.error);
    const loginId = randomId();
    deviceFlows.set(loginId, {
      deviceCode: data.device_code,
      interval: data.interval || 5,
      expiresAt: Date.now() + Number(data.expires_in || 900) * 1000
    });
    sendJson(res, 200, {
      ok: true,
      loginId,
      verificationUri: data.verification_uri,
      userCode: data.user_code,
      interval: data.interval || 5,
      expiresIn: data.expires_in
    });
    return;
  }

  if (pathname === '/api/device/poll' && method === 'POST') {
    const body = await readBody(req);
    const flow = deviceFlows.get(String(body.loginId || ''));
    if (!flow) {
      sendJson(res, 200, { ok: true, done: true, error: '登录请求不存在或已结束' });
      return;
    }
    if (Date.now() > flow.expiresAt) {
      deviceFlows.delete(body.loginId);
      sendJson(res, 200, { ok: true, done: true, error: '登录超时，请重新发起' });
      return;
    }
    const response = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'fork-manager'
      },
      body: JSON.stringify({
        client_id: DEVICE_CLIENT_ID,
        device_code: flow.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
      })
    });
    const data = await response.json();
    if (data.error === 'authorization_pending') {
      sendJson(res, 200, { ok: true, done: false, interval: flow.interval });
      return;
    }
    if (data.error === 'slow_down') {
      flow.interval = Math.min(flow.interval + 5, 60);
      sendJson(res, 200, { ok: true, done: false, interval: flow.interval });
      return;
    }
    if (data.error) {
      deviceFlows.delete(body.loginId);
      sendJson(res, 200, { ok: true, done: true, error: data.error_description || data.error });
      return;
    }
    const userResult = await runGh(['api', 'user', '--jq', '@json'], { token: data.access_token });
    if (userResult.code !== 0 || !userResult.stdout) {
      deviceFlows.delete(body.loginId);
      throw new Error(userResult.stderr || '获取 GitHub 用户信息失败');
    }
    const user = JSON.parse(userResult.stdout);
    createSession(res, data.access_token, user);
    deviceFlows.delete(body.loginId);
    sendJson(res, 200, { ok: true, done: true, user });
    return;
  }

  if (pathname === '/api/token-login' && method === 'POST') {
    const body = await readBody(req);
    const pat = String(body.pat || '').trim();
    if (!pat) throw new Error('PAT 不能为空');
    const userResult = await runGh(['api', 'user', '--jq', '@json'], { token: pat });
    if (userResult.code !== 0 || !userResult.stdout) {
      throw new Error(userResult.stderr || 'PAT 无效或权限不足');
    }
    const user = JSON.parse(userResult.stdout);
    createSession(res, pat, user);
    sendJson(res, 200, { ok: true, user });
    return;
  }

  if (pathname === '/api/status' && method === 'GET') {
    const userResult = await runGh(['api', 'user', '--jq', '.login']);
    const versionResult = await runGh(['--version']);
    sendJson(res, 200, {
      ok: true,
      user: userResult.code === 0 ? userResult.stdout : null,
      ghVersion: versionResult.code === 0 ? versionResult.stdout.split('\n')[0] : null,
      error: userResult.code === 0 ? null : userResult.stderr
    });
    return;
  }

  if (pathname === '/api/repos' && method === 'GET') {
    const token = await resolveToken(null);
    let repos = null;
    let repoSource = token ? 'curl' : 'gh';
    if (token) {
      const got = await ghGetList('user/repos', token);
      if (got.data) repos = got.data;
    }
    if (!repos) {
      const result = await runGh([
        'api', 'user/repos?per_page=100', '--paginate', '--jq', '.[]|@json'
      ]);
      if (result.code !== 0) throw new Error(result.stderr || '无法读取仓库列表');
      repos = result.stdout ? parseJsonLines(result.stdout) : [];
      repoSource = 'gh';
    }
    const simplified = repos.map((repo) => ({
      full_name: repo.full_name,
      owner: repo.owner && repo.owner.login,
      private: repo.private,
      fork: repo.fork,
      parent: repo.parent && repo.parent.full_name ? repo.parent.full_name : null,
      default_branch: repo.default_branch,
      html_url: repo.html_url,
      description: repo.description,
      updated_at: repo.updated_at
    }));
    simplified.sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
    sendJson(res, 200, { ok: true, source: repoSource, repos: simplified });
    return;
  }

  const repoMatch = pathname.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/([^/]+)$/);
  if (!repoMatch) {
    sendJson(res, 404, { ok: false, error: 'Unknown endpoint' });
    return;
  }

  const repo = `${repoMatch[1]}/${repoMatch[2]}`;
  const action = repoMatch[3];
  const workflowPath = u.searchParams.get('workflowPath') || '.github/workflows/sync-upstream.yml';
  const secretName = u.searchParams.get('secretName') || 'SYNC_PAT';

  // 轻量接口：只取自动识别所需的上游与默认分支
  if (action === 'meta' && method === 'GET') {
    const { data: info, source } = await ghGetOne(`repos/${repo}`);
    if (!info) {
      throw new Error('无法读取仓库信息');
    }
    sendJson(res, 200, {
      ok: true,
      source,
      defaultBranch: info.default_branch || 'main',
      detectedUpstream: info.parent && info.parent.full_name ? info.parent.full_name : null
    });
    return;
  }

  if (action === 'overview' && method === 'GET') {
    const sources = [];
    const [infoRes, wfRes, secretsRes, wfListRes, commitRes] = await Promise.all([
      ghGetOne(`repos/${repo}`),
      ghGetOne(`repos/${repo}/contents/${workflowPath}`),
      ghGetList(`repos/${repo}/actions/secrets`),
      ghGetList(`repos/${repo}/actions/workflows`),
      ghGetOne(`repos/${repo}/commits/HEAD`)
    ]);
    [infoRes, wfRes, secretsRes, wfListRes, commitRes].forEach((r) => sources.push(r.source || 'none'));
    const info = infoRes.data;
    if (!info) {
      throw new Error('无法读取仓库信息');
    }
    const branch = info.default_branch || 'main';
    const workflowInstalled = Boolean(wfRes.data);
    const secrets = secretsRes.data || [];
    const secretConfigured = secrets.some((item) => item.name === secretName);
    const workflows = wfListRes.data || [];
    const syncWorkflow = workflows.find((wf) => wf.path === workflowPath || wf.name === 'Sync upstream');
    const commit = commitRes.data;

    let runs = [];
    if (syncWorkflow) {
      const runRes = await ghGetList(`repos/${repo}/actions/workflows/${syncWorkflow.id}/runs?per_page=5`);
      sources.push(runRes.source || 'none');
      runs = runRes.data || [];
    }

    sendJson(res, 200, {
      ok: true,
      source: [...new Set(sources)].join('+'),
      repo,
      defaultBranch: branch,
      htmlUrl: info.html_url,
      detectedUpstream: info.parent && info.parent.full_name ? info.parent.full_name : null,
      private: info.private,
      fork: info.fork,
      workflowInstalled,
      workflowId: syncWorkflow ? String(syncWorkflow.id) : null,
      workflowState: syncWorkflow ? syncWorkflow.state : null,
      secretConfigured,
      secretUpdatedAt: secrets.find((item) => item.name === secretName)?.updated_at || null,
      latestCommit: commit,
      runs: runs.map((run) => ({
        id: run.id,
        status: run.status,
        conclusion: run.conclusion,
        created_at: run.created_at,
        html_url: run.html_url,
        display_title: run.display_title
      }))
    });
    return;
  }

  if (action === 'install-workflow' && method === 'POST') {
    if (isConfigCancelled()) throw new Error('配置已取消');
    const body = await readBody(req);
    if (!String(body.upstream || '').trim()) {
      body.upstream = await getUpstreamForRepo(repo);
    }
    const cfg = validateConfig(body);
    cfg.branch = await resolveBranch(repo, cfg.branch);
    const branch = cfg.branch;
    const yaml = renderWorkflow(cfg);
    const wfToken = await resolveToken(null);
    let sha = null;
    let installSource = 'gh';
    let existingSha = null;
    if (wfToken) {
      const obj = await curlGetJson(`repos/${repo}/contents/${cfg.workflowPath}?ref=${encodeURIComponent(branch)}`, wfToken);
      if (obj && obj.sha) { existingSha = obj.sha; installSource = 'curl'; }
    }
    if (!existingSha) {
      const existing = await runGh([
        'api', `repos/${repo}/contents/${cfg.workflowPath}?ref=${branch}`, '--jq', '.sha'
      ]);
      if (existing.code === 0 && existing.stdout) existingSha = existing.stdout.trim();
    }
    if (existingSha) sha = existingSha;
    const payload = {
      message: 'Install or update fork sync workflow',
      content: Buffer.from(yaml, 'utf8').toString('base64'),
      branch
    };
    if (sha) payload.sha = sha;
    let putOk = false;
    if (wfToken) {
      putOk = (await curlWrite(`repos/${repo}/contents/${cfg.workflowPath}`, 'PUT', wfToken, payload)).ok;
    }
    if (!putOk) {
      const put = await runGh(['api', '-X', 'PUT', `repos/${repo}/contents/${cfg.workflowPath}`, '--input', '-'], { stdin: JSON.stringify(payload) });
      putOk = put.code === 0;
      if (!putOk) { const e = put.stderr || put.stdout || '安装 workflow 失败'; throw new Error(e); }
      installSource = 'gh';
    }
    sendJson(res, 200, { ok: true, source: installSource, repo, path: cfg.workflowPath, branch, sha: sha || null });
    return;
  }

  if (action === 'set-secret' && method === 'POST') {
    if (isConfigCancelled()) throw new Error('配置已取消');
    const body = await readBody(req);
    const name = String(body.secretName || secretName).trim();
    const pat = String(body.pat || '');
    if (!/^[A-Za-z0-9_]+$/.test(name)) {
      throw new Error('secret 名只能包含字母、数字和下划线');
    }
    if (!pat.trim()) {
      throw new Error('PAT 不能为空');
    }
    const result = await runGh(['secret', 'set', name, '--repo', repo], { stdin: pat });
    if (result.code !== 0) {
      throw new Error(result.stderr || result.stdout || '设置 secret 失败');
    }
    sendJson(res, 200, { ok: true, repo, secretName: name });
    return;
  }

  if (action === 'secrets' && method === 'GET') {
    const { data: secrets, source } = await ghGetList(`repos/${repo}/actions/secrets`);
    if (secrets === null) {
      throw new Error('无法读取 secrets');
    }
    sendJson(res, 200, {
      ok: true,
      source,
      secrets: secrets.map((item) => ({ name: item.name, updated_at: item.updated_at }))
    });
    return;
  }

  if (action === 'run' && method === 'POST') {
    if (isConfigCancelled()) throw new Error('配置已取消');
    const body = await readBody(req);
    if (!String(body.upstream || '').trim()) {
      body.upstream = await getUpstreamForRepo(repo);
    }
    const cfg = validateConfig(body);
    cfg.branch = await resolveBranch(repo, cfg.branch);
    const ref = String(body.ref || '').trim() || cfg.branch;
    const workflowId = await getWorkflowId(repo, cfg.workflowPath, body.workflowId);
    const inputs = {
      upstream: cfg.upstream,
      branch: cfg.branch,
      release_mode: cfg.releaseMode,
      tag_prefix: cfg.tagPrefix
    };
    const runToken = await resolveToken(null);
    // 去重：已有相同 workflow 的活跃 run 就不重复触发，避免风控
    if (await hasActiveSyncRun(repo, workflowId, runToken)) {
      sendJson(res, 200, { ok: true, skipped: true, reason: '已有同步任务在运行中', source: runToken ? 'curl' : 'gh', repo, workflowId, ref });
      return;
    }
    let dispatched = false;
    let runSource = 'gh';
    if (runToken) {
      dispatched = (await curlWrite(`repos/${repo}/actions/workflows/${workflowId}/dispatches`, 'POST', runToken, { ref, inputs })).ok;
      if (dispatched) runSource = 'curl';
    }
    if (!dispatched) {
      const result = await runGh([
        'api', '-X', 'POST', `repos/${repo}/actions/workflows/${workflowId}/dispatches`, '--input', '-'
      ], { stdin: JSON.stringify({ ref, inputs }) });
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || '触发 workflow 失败');
    }
    sendJson(res, 200, { ok: true, source: runSource, repo, workflowId, ref, inputs });
    return;
  }

  if (action === 'runs' && method === 'GET') {
    const all = u.searchParams.get('all') === '1';
    let apiPath;
    if (all) {
      // 全部 workflows 的运行记录（与 GitHub "All workflows" 页面一致），含 name
      apiPath = `repos/${repo}/actions/runs?per_page=100`;
    } else {
      const workflowId = await getWorkflowId(repo, workflowPath, u.searchParams.get('workflowId'));
      apiPath = `repos/${repo}/actions/workflows/${workflowId}/runs?per_page=100`;
    }
    const { data: runs, source } = await ghGetPaged(apiPath, (d) => d.workflow_runs, '.workflow_runs[]?|@json');
    if (runs === null) {
      throw new Error('无法读取运行记录');
    }
    sendJson(res, 200, {
      ok: true,
      source,
      runs: runs.map((run) => ({
        id: run.id,
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        created_at: run.created_at,
        updated_at: run.updated_at,
        html_url: run.html_url,
        display_title: run.display_title,
        event: run.event
      }))
    });
    return;
  }

  // 删除运行记录（与真实仓库同步）：支持批量
  if (action === 'runs-delete' && method === 'POST') {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : [];
    if (!ids.length) {
      sendJson(res, 200, { ok: true, deleted: [], failed: [] });
      return;
    }
    const deleted = [];
    const failed = [];
    const delToken = await resolveToken(null);
    let delSource = delToken ? 'curl' : 'gh';
    for (const rawId of ids) {
      const id = String(rawId).trim();
      if (!/^\d+$/.test(id)) { failed.push({ id: rawId, error: '非法 run id' }); continue; }
      let ok = false;
      if (delToken) ok = (await curlWrite(`repos/${repo}/actions/runs/${id}`, 'DELETE', delToken)).ok;
      if (!ok) {
        const result = await runGh(['api', '-X', 'DELETE', `repos/${repo}/actions/runs/${id}`]);
        ok = result.code === 0;
        if (ok) delSource = 'gh';
      }
      if (ok) deleted.push(id);
      else failed.push({ id, error: '删除失败' });
    }
    sendJson(res, 200, { ok: true, source: delSource, deleted, failed });
    return;
  }

  if (action === 'releases' && method === 'GET') {
    const upstream = String(u.searchParams.get('upstream') || '').trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(upstream)) {
      throw new Error('upstream 格式应为 owner/repo');
    }
    const [forkRes, upstreamRes] = await Promise.all([
      ghGetList(`repos/${repo}/releases`),
      ghGetList(`repos/${upstream}/releases`)
    ]);
    const forkTags = (forkRes.data || []).filter((r) => !r.draft).map((r) => r.tag_name);
    const upstreamTags = (upstreamRes.data || []).filter((r) => !r.draft).map((r) => r.tag_name);
    const missing = upstreamTags.filter((tag) => !forkTags.includes(tag));
    sendJson(res, 200, {
      ok: true,
      source: [forkRes.source, upstreamRes.source].join('+'),
      forkCount: forkTags.length,
      upstreamCount: upstreamTags.length,
      missingCount: missing.length,
      forkLatest: forkTags[0] || null,
      upstreamLatest: upstreamTags[0] || null,
      missingPreview: missing.slice(0, 20)
    });
    return;
  }

  if (action === 'releases-list' && method === 'GET') {
    const upstream = String(u.searchParams.get('upstream') || '').trim();
    if (upstream && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(upstream)) {
      throw new Error('upstream 格式应为 owner/repo');
    }
    // parts 可指定只取某一部分：fork-releases / fork-tags / up-releases / up-tags
    const parts = String(u.searchParams.get('parts') || '').split(',').filter(Boolean);
    const want = (name) => !parts.length || parts.includes(name);
    // 过滤 draft：草稿 release 在 GitHub 公开页面不可见（仅仓库管理员能看到），
    // 用户视角“仓库没有这个”，故默认不展示、不计入缺失对比。
    const mapRel = (x) => ({
      tag: x.tag_name || '', name: x.name || '', draft: Boolean(x.draft),
      prerelease: Boolean(x.prerelease), assets: Array.isArray(x.assets) ? x.assets.length : 0,
      createdAt: x.created_at || '', htmlUrl: x.html_url || ''
    });
    const mapTag = (x) => ({ name: x.name || '', sha: (x.commit && x.commit.sha) || '' });
    const sources = [];
    const list = async (target, kind, map) => {
      const apiPath = `repos/${target}/${kind}`;
      const { data, source } = await ghGetList(apiPath);
      sources.push(source || 'none');
      const items = (data || []).map(map);
      return kind === 'releases' ? items.filter((r) => !r.draft) : items;
    };
    const forkRel = want('fork-releases') ? await list(repo, 'releases', mapRel) : [];
    const forkTags = want('fork-tags') ? await list(repo, 'tags', mapTag) : [];
    const upRel = upstream && want('up-releases') ? await list(upstream, 'releases', mapRel) : [];
    const upTags = upstream && want('up-tags') ? await list(upstream, 'tags', mapTag) : [];
    sendJson(res, 200, {
      ok: true,
      source: [...new Set(sources)].join('+'), // 本次数据获取路径，如 curl / gh / curl+gh
      fork: { releases: forkRel, tags: forkTags },
      upstream: { releases: upRel, tags: upTags }
    });
    return;
  }

  if (action === 'releases-delete' && method === 'POST') {
    const body = await readBody(req);
    const items = Array.isArray(body.items) ? body.items : [];
    const deleted = [];
    const failed = [];
    const token = await resolveToken(null);
    for (const item of items) {
      const kind = item && item.kind;
      const name = item && String(item.name || '').trim();
      if (!name) continue;
      const enc = encodeURIComponent(name);
      if (kind === 'release') {
        // curl 直连取 release id（1 次请求，无进程开销），失败回退 gh
        let id = null;
        if (token) {
          const found = await curlGetJson(`repos/${repo}/releases/tags/${enc}`, token);
          if (found && found.id) id = String(found.id);
        }
        if (!id) {
          const find = await runGh(['api', `repos/${repo}/releases/tags/${enc}`, '--jq', '.id']);
          if (find.code === 0 && find.stdout.trim()) id = find.stdout.trim();
        }
        if (!id) { failed.push({ kind, name, error: '未找到 release' }); continue; }
        const del = token ? await curlWrite(`repos/${repo}/releases/${id}`, 'DELETE', token)
          : { ok: runGh(['api', '-X', 'DELETE', `repos/${repo}/releases/${id}`]).code === 0 };
        if (del.ok) deleted.push({ kind, name });
        else failed.push({ kind, name, error: '删除失败' });
      } else if (kind === 'tag') {
        const del = token ? await curlWrite(`repos/${repo}/git/refs/tags/${enc}`, 'DELETE', token)
          : { ok: runGh(['api', '-X', 'DELETE', `repos/${repo}/git/refs/tags/${enc}`]).code === 0 };
        if (del.ok) deleted.push({ kind, name });
        else failed.push({ kind, name, error: '删除失败' });
      } else {
        failed.push({ kind, name, error: '非法类型' });
      }
    }
    sendJson(res, 200, { ok: true, source: token ? 'curl' : 'gh', deleted, failed });
    return;
  }

  if (action === 'releases-mirror' && method === 'POST') {
    const body = await readBody(req);
    const upstream = String(body.upstream || '').trim();
    const releases = Array.isArray(body.releases) ? body.releases.map((t) => String(t).trim()).filter(Boolean) : [];
    const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean) : [];
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(upstream)) {
      throw new Error('upstream 格式应为 owner/repo');
    }
    // 单次同步限量：防止一次创建几十个 tag/ref 触发风控与连锁 workflow
    const BATCH_LIMIT = Number(process.env.FM_MIRROR_BATCH_LIMIT || 10);
    const total = releases.length + tags.length;
    let truncated = 0;
    if (total > BATCH_LIMIT) {
      truncated = total - BATCH_LIMIT;
      if (releases.length > BATCH_LIMIT) {
        truncated = releases.length - BATCH_LIMIT;
        releases.length = BATCH_LIMIT;
        tags.length = 0;
        truncated += tags.length;
      } else {
        const left = BATCH_LIMIT - releases.length;
        truncated = tags.length - left;
        tags.length = left;
      }
    }
    const mirrored = [];
    const failed = [];
    const mirrorToken = await resolveToken(null);
    let mirrorUsedGh = false;

    // 确保 fork 上存在该 tag（不存在则从上游 git ref 复制）
    const ensureTag = async (tag) => {
      const enc = encodeURIComponent(tag);
      let sha = null;
      if (mirrorToken) {
        const obj = await curlGetJson(`repos/${repo}/git/ref/tags/${enc}`, mirrorToken);
        if (obj && obj.object && obj.object.sha) sha = obj.object.sha;
      }
      if (!sha) {
        const refR = await runGh(['api', `repos/${repo}/git/ref/tags/${enc}`, '--jq', '.object.sha']);
        if (refR.code === 0 && refR.stdout.trim()) { sha = refR.stdout.trim(); mirrorUsedGh = true; }
      }
      if (sha) return; // 已存在
      let upSha = null;
      if (mirrorToken) {
        const obj = await curlGetJson(`repos/${upstream}/git/ref/tags/${enc}`, mirrorToken);
        if (obj && obj.object && obj.object.sha) upSha = obj.object.sha;
      }
      if (!upSha) {
        const fetchR = await runGh(['api', `repos/${upstream}/git/ref/tags/${enc}`, '--jq', '.object.sha']);
        if (fetchR.code === 0 && fetchR.stdout.trim()) { upSha = fetchR.stdout.trim(); mirrorUsedGh = true; }
      }
      if (!upSha) throw new Error('上游 tag 不存在');
      let created = false;
      if (mirrorToken) created = (await curlWrite(`repos/${repo}/git/refs`, 'POST', mirrorToken, { ref: `refs/tags/${tag}`, sha: upSha })).ok;
      if (!created) {
        const createRef = await runGh(['api', '-X', 'POST', `repos/${repo}/git/refs`, '--input', '-'],
          { stdin: JSON.stringify({ ref: `refs/tags/${tag}`, sha: upSha }) });
        if (createRef.code !== 0) throw new Error((createRef.stderr || '创建 tag 失败').trim());
        mirrorUsedGh = true;
      }
    };

    // 只镜像元数据（tag/标题/正文/pre），assets 由云端 workflow 负责，不在本地下载上传。
    for (const tag of releases) {
      try {
        const enc = encodeURIComponent(tag);
        let meta = null;
        if (mirrorToken) meta = await curlGetJson(`repos/${upstream}/releases/tags/${enc}`, mirrorToken);
        if (!meta) {
          const metaR = await runGh(['api', `repos/${upstream}/releases/tags/${enc}`, '--jq', '@json']);
          if (metaR.code !== 0) throw new Error((metaR.stderr || '读取上游 release 失败').trim());
          meta = JSON.parse(metaR.stdout);
          mirrorUsedGh = true;
        }
        await ensureTag(tag);
        const payload = {
          tag_name: meta.tag_name,
          name: meta.name || meta.tag_name,
          body: meta.body || '',
          // 强制转正式 release：上游 draft 若照搬会生成 untagged 草稿（不产生真实 tag），镜像无意义
          draft: false,
          prerelease: Boolean(meta.prerelease)
        };
        let relCreated = false;
        if (mirrorToken) relCreated = (await curlWrite(`repos/${repo}/releases`, 'POST', mirrorToken, payload)).ok;
        if (!relCreated) {
          const createRel = await runGh(['api', '-X', 'POST', `repos/${repo}/releases`, '--input', '-'], { stdin: JSON.stringify(payload) });
          if (createRel.code !== 0) throw new Error((createRel.stderr || '创建 release 失败').trim());
          mirrorUsedGh = true;
        }
        mirrored.push({ name: tag, kind: 'release' });
      } catch (err) {
        failed.push({ name: tag, tag, kind: 'release', error: err.message || String(err) });
      }
    }

    // 只同步 tag（上游可能没有对应 release）
    for (const tag of tags) {
      try {
        await ensureTag(tag);
        mirrored.push({ name: tag, kind: 'tag' });
      } catch (err) {
        failed.push({ name: tag, tag, kind: 'tag', error: err.message || String(err) });
      }
    }
    sendJson(res, 200, { ok: true, source: mirrorToken ? (mirrorUsedGh ? 'curl+gh' : 'curl') : 'gh', mirrored, failed, truncated, batchLimit: BATCH_LIMIT });
    return;
  }

  if (action === 'releases-snapshot' && method === 'POST') {
    const body = await readBody(req);
    const prefix = String(body.prefix || 'pre-sync/').trim();
    if (/[\r\n'"/\s]/.test(prefix)) throw new Error('tag 前缀含有不允许的字符');
    const branch = String(body.branch || '').trim();
    const snapToken = await resolveToken(null);
    let snapUsedGh = false;
    let sha = null;
    if (snapToken) {
      const obj = await curlGetJson(`repos/${repo}/branches/${encodeURIComponent(branch || 'HEAD')}`, snapToken);
      if (obj && obj.commit && obj.commit.sha) sha = obj.commit.sha;
    }
    if (!sha) {
      const headR = await runGh(['api', `repos/${repo}/branches/${encodeURIComponent(branch || 'HEAD')}`, '--jq', '.commit.sha']);
      if (headR.code === 0 && headR.stdout.trim()) sha = headR.stdout.trim();
      snapUsedGh = true;
    }
    if (!sha && snapToken) {
      const obj = await curlGetJson(`repos/${repo}/commits/HEAD`, snapToken);
      if (obj && obj.sha) sha = obj.sha;
    }
    if (!sha) {
      const alt = await runGh(['api', `repos/${repo}/commits/HEAD`, '--jq', '.sha']);
      sha = alt.code === 0 ? alt.stdout.trim() : '';
      snapUsedGh = true;
    }
    if (!sha) throw new Error('无法读取 HEAD commit');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const tag = `${prefix}${stamp}`;
    let created = false;
    if (snapToken) created = (await curlWrite(`repos/${repo}/git/refs`, 'POST', snapToken, { ref: `refs/tags/${tag}`, sha })).ok;
    if (!created) {
      const create = await runGh(['api', '-X', 'POST', `repos/${repo}/git/refs`, '--input', '-'], { stdin: JSON.stringify({ ref: `refs/tags/${tag}`, sha }) });
      if (create.code !== 0) throw new Error((create.stderr || create.stdout || '创建快照 tag 失败').trim());
      snapUsedGh = true;
    }
    sendJson(res, 200, { ok: true, source: snapToken ? (snapUsedGh ? 'curl+gh' : 'curl') : 'gh', tag, sha });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Unknown endpoint' });
}

async function handleAuth(req, res, u) {
  const pathname = u.pathname;

  if (pathname === '/auth/login') {
    if (!OAUTH_CLIENT_ID || !OAUTH_CLIENT_SECRET) {
      sendJson(res, 400, {
        ok: false,
        configured: false,
        error: 'GitHub OAuth 未配置',
        message: '请设置 GITHUB_CLIENT_ID 与 GITHUB_CLIENT_SECRET 环境变量后重启服务。'
      });
      return true;
    }
    const state = randomId();
    oauthStates.set(state, Date.now());
    setCookie(res, 'fm_oauth_state', state, 10 * 60 * 1000);
    const params = new URLSearchParams({
      client_id: OAUTH_CLIENT_ID,
      redirect_uri: OAUTH_REDIRECT_URI,
      scope: OAUTH_SCOPE,
      state,
      allow_signup: 'true'
    });
    redirect(res, `https://github.com/login/oauth/authorize?${params.toString()}`);
    return true;
  }

  if (pathname === '/auth/callback') {
    const cookies = parseCookies(req.headers.cookie);
    const state = u.searchParams.get('state');
    const code = u.searchParams.get('code');
    const nonce = u.searchParams.get('nonce');
    if (nonce && copilotPending.has(nonce)) {
      await handleCopilotCallback(res, nonce, code, state);
      return true;
    }
    if (!state || state !== cookies.fm_oauth_state || !oauthStates.has(state)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('OAuth state 校验失败，请重新登录。');
      return true;
    }
    oauthStates.delete(state);
    setCookie(res, 'fm_oauth_state', '', 0);

    try {
      const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'fork-manager'
        },
        body: JSON.stringify({
          client_id: OAUTH_CLIENT_ID,
          client_secret: OAUTH_CLIENT_SECRET,
          code,
          redirect_uri: OAUTH_REDIRECT_URI
        })
      });
      const tokenData = await tokenResponse.json();
      if (tokenData.error || !tokenData.access_token) {
        throw new Error(tokenData.error_description || tokenData.error || '换取 access_token 失败');
      }
      const userResponse = await fetch('https://api.github.com/user', {
        headers: {
          'Authorization': `Bearer ${tokenData.access_token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'fork-manager'
        }
      });
      const user = await userResponse.json();
      createSession(res, tokenData.access_token, user);
      redirect(res, '/');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`OAuth 登录失败：${err.message}`);
    }
    return true;
  }

  if (pathname === '/auth/logout') {
    const sid = parseCookies(req.headers.cookie).fm_session;
    if (sid) sessions.delete(sid);
    setCookie(res, 'fm_session', '', 0);
    redirect(res, '/');
    return true;
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (await handleAuth(req, res, u)) return;
  if (u.pathname.startsWith('/api/')) {
    const session = getSession(req);
    try {
      await tokenStore.run(session ? session.token : null, () => handleApi(req, res, u));
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message || String(err) });
    }
    return;
  }
  serveStatic(res, u.pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`Fork Manager running at http://${HOST}:${PORT}`);
});
