const DEFAULTS = {
  upstream: '',
  branch: 'master',
  secretName: 'SYNC_PAT',
  workflowPath: '.github/workflows/sync-upstream.yml',
  tagPrefix: 'pre-sync/',
  releaseMode: 'all'
};

const RELEASE_MODES = ['all', 'latest', 'none'];

function normalizeReleaseMode(value, fallback = 'all') {
  if (value === true) return 'all';
  if (value === false) return 'none';
  return RELEASE_MODES.includes(value) ? value : fallback;
}

const STORAGE_KEY = 'forkManagerSettings';
const REPO_CONFIG_KEY = 'forkManagerRepoConfigs';
const REPO_KIND_KEY = 'forkManagerRepoKinds';
const SORT_KEY = 'forkManagerSort';

const state = {
  settings: loadJSON(STORAGE_KEY, DEFAULTS),
  repoConfigs: loadJSON(REPO_CONFIG_KEY, {}),
  repoKinds: loadJSON(REPO_KIND_KEY, {}),
  sort: loadJSON(SORT_KEY, { key: 'name', dir: 'asc' }),
  currentUser: null,
  repoMeta: {},
  kindFilter: 'all',
  repos: [],
  selected: new Set(),
  overview: {},
  releases: {},
  repoLogs: {},
  repoLogRepo: null,
  batchSeq: null,
  configRepo: null,
  detailsRepo: null
};

function $(id) {
  return document.getElementById(id);
}

function initTheme() {
  const saved = localStorage.getItem('forkManagerTheme');
  const apply = (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    const btn = $('themeToggle');
    if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
  };
  apply(saved === 'dark' || saved === 'light'
    ? saved
    : (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  const btn = $('themeToggle');
  if (btn) {
    btn.addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      localStorage.setItem('forkManagerTheme', next);
      apply(next);
    });
  }
}

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { ...fallback };
    return { ...fallback, ...JSON.parse(raw) };
  } catch (err) {
    return { ...fallback };
  }
}

function saveSettings() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
}

function saveRepoConfigs() {
  localStorage.setItem(REPO_CONFIG_KEY, JSON.stringify(state.repoConfigs));
}

function saveRepoKinds() {
  localStorage.setItem(REPO_KIND_KEY, JSON.stringify(state.repoKinds));
}

function saveSort() {
  localStorage.setItem(SORT_KEY, JSON.stringify(state.sort));
}

// 下拉排序选项：参考 GitHub 仓库列表的常用排序，并结合本项目场景。
// value 形如 "key:dir"；default 表示保持 GitHub API 原始顺序。
const SORT_OPTIONS = [
  { value: 'default:asc', label: '默认排序' },
  { value: 'name:asc', label: '名称 A → Z' },
  { value: 'name:desc', label: '名称 Z → A' },
  { value: 'kind:asc', label: '类型：Fork 优先' },
  { value: 'kind:desc', label: '类型：原创优先' },
  { value: 'updated:asc', label: '最近更新' },
  { value: 'run:asc', label: '最近运行' },
  { value: 'release:asc', label: 'Release 缺失最少' },
  { value: 'release:desc', label: 'Release 缺失最多' },
  { value: 'workflow:asc', label: 'Workflow 已安装优先' },
  { value: 'secret:asc', label: 'Secret 已设置优先' }
];

function sortValueFor(repo, key) {
  const name = repo.full_name;
  const ov = state.overview[name];
  const rel = state.releases[name];
  switch (key) {
    case 'name':
      return String(name || '').toLowerCase();
    case 'kind':
      // Fork 排在 Original 之前（稳定、直观）
      return repoKind(repo) === 'fork' ? 0 : 1;
    case 'branch':
      return String(repo.default_branch || '').toLowerCase();
    case 'updated':
      // 最近更新：时间戳取负，使升序(asc)即最新在前
      {
        const t = repo.updated_at ? Date.parse(repo.updated_at) : 0;
        return Number.isFinite(t) ? -t : Number.MAX_SAFE_INTEGER;
      }
    case 'workflow':
      return ov ? (ov.workflowInstalled ? 0 : 1) : 4;
    case 'secret':
      return ov ? (ov.secretConfigured ? 0 : 1) : 4;
    case 'release':
      // 缺失数越少越靠前；未检查排最后
      if (!rel) return 9999;
      return rel.missingCount > 0 ? rel.missingCount : 0;
    case 'run': {
      // 最近运行按时间倒序优先（这里返回时间戳负值，升序即最新在前）
      const run = ov && ov.runs && ov.runs[0];
      const t = run && run.created_at ? Date.parse(run.created_at) : 0;
      return Number.isFinite(t) ? -t : Number.MAX_SAFE_INTEGER;
    }
    default:
      return String(name || '').toLowerCase();
  }
}

function applySort(repos) {
  const { key, dir } = state.sort;
  // 默认排序：保持 GitHub API 返回的原始顺序
  if (key === 'default') return repos.slice();
  const factor = dir === 'desc' ? -1 : 1;
  return repos.slice().sort((a, b) => {
    const av = sortValueFor(a, key);
    const bv = sortValueFor(b, key);
    let cmp;
    if (typeof av === 'number' && typeof bv === 'number') {
      cmp = av - bv;
    } else {
      cmp = String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' });
    }
    if (cmp === 0 && key !== 'name') {
      // 同级按仓库名兜底，保证顺序稳定
      cmp = String(a.full_name).localeCompare(String(b.full_name), undefined, { sensitivity: 'base' });
    }
    return cmp * factor;
  });
}

// 把当前排序状态同步到下拉框与表头指示器
function syncSortUI() {
  const value = `${state.sort.key}:${state.sort.dir}`;
  const select = $('sortSelect');
  if (select) {
    // 若持久化了下拉里没有的组合，回退到默认
    select.value = SORT_OPTIONS.some((o) => o.value === value) ? value : 'default:asc';
  }
  updateSortIndicators();
}

function repoInfo(repo) {
  return state.repos.find((item) => item.full_name === repo) || null;
}

function configFor(repo) {
  const info = repoInfo(repo);
  const ov = state.overview[repo];
  const detected = {
    upstream: (ov && ov.detectedUpstream) || (info && info.parent) || '',
    branch: (ov && ov.defaultBranch) || (info && info.default_branch) || ''
  };
  const explicit = { ...(state.repoConfigs[repo] || {}) };
  // 空的上游/分支视为“未指定”，让自动识别生效
  if (!String(explicit.upstream || '').trim()) delete explicit.upstream;
  if (!String(explicit.branch || '').trim()) delete explicit.branch;
  const merged = {
    ...DEFAULTS,
    ...state.settings,
    ...detected,
    ...explicit
  };
  // 分支始终以仓库实际默认分支为准，避免历史保存的 master 在不存在的分支上安装失败
  if (detected.branch) merged.branch = detected.branch;
  // 兼容旧设置：以前用 mirrorRelease 布尔值
  if (merged.releaseMode === 'all' && (merged.mirrorRelease === false || merged.mirrorRelease === 'false')) {
    merged.releaseMode = 'none';
  }
  merged.releaseMode = normalizeReleaseMode(merged.releaseMode);
  return merged;
}

function renderSettings() {
  $('cfgUpstream').value = state.settings.upstream || '';
  $('cfgBranch').value = state.settings.branch || DEFAULTS.branch;
  $('cfgSecretName').value = state.settings.secretName || DEFAULTS.secretName;
  $('cfgWorkflowPath').value = state.settings.workflowPath || DEFAULTS.workflowPath;
  $('cfgTagPrefix').value = state.settings.tagPrefix === undefined ? DEFAULTS.tagPrefix : state.settings.tagPrefix;
  const globalMode = normalizeReleaseMode(
    state.settings.releaseMode,
    state.settings.mirrorRelease === false ? 'none' : 'all'
  );
  ['cfgModeAll', 'cfgModeLatest', 'cfgModeNone'].forEach((id) => {
    $(id).checked = $(id).value === globalMode;
  });
}

function bindSettings() {
  const map = {
    cfgUpstream: 'upstream',
    cfgBranch: 'branch',
    cfgSecretName: 'secretName',
    cfgWorkflowPath: 'workflowPath',
    cfgTagPrefix: 'tagPrefix'
  };
  Object.entries(map).forEach(([id, key]) => {
    $(id).addEventListener('change', () => {
      state.settings[key] = $(id).value.trim();
      if (key !== 'upstream' && !state.settings[key]) state.settings[key] = DEFAULTS[key];
      saveSettings();
      renderStats();
    });
  });
  ['cfgModeAll', 'cfgModeLatest', 'cfgModeNone'].forEach((id) => {
    $(id).addEventListener('change', () => {
      if (!$(id).checked) return;
      state.settings.releaseMode = $(id).value;
      saveSettings();
    });
  });
}

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function encodeRepo(repo) {
  return repo.split('/').map(encodeURIComponent).join('/');
}

async function api(url, options = {}) {
  if (window.FM_DESKTOP && window.fmInvoke) {
    return window.fmInvoke(url, options);
  }
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  let data;
  try {
    data = await response.json();
  } catch (err) {
    data = { ok: response.ok };
  }
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return data;
}

function announce(message) {
  const live = $('liveStatus');
  live.textContent = '';
  setTimeout(() => { live.textContent = message; }, 50);
}

let toastTimer = null;
function toast(message, type = 'info') {
  const el = $('toast');
  if (!el) return;
  clearTimeout(toastTimer);
  el.textContent = message;
  el.dataset.type = type;
  el.hidden = false;
  el.classList.remove('show');
  // 触发重排以重启动画
  void el.offsetWidth;
  el.classList.add('show');
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
    toastTimer = setTimeout(() => { el.hidden = true; }, 220);
  }, 2600);
}

function makeLogLine(entry) {
  const line = document.createElement('div');
  line.className = `log-line ${entry.type}`;
  line.textContent = `${entry.time}  ${entry.message}`;
  return line;
}

const _logQueue = new Map(); // container -> entries[]
let _logFlushScheduled = false;
function appendLogLine(container, entry) {
  if (!_logQueue.has(container)) _logQueue.set(container, []);
  _logQueue.get(container).push(entry);
  if (_logFlushScheduled) return;
  _logFlushScheduled = true;
  requestAnimationFrame(() => {
    _logFlushScheduled = false;
    for (const [c, entries] of _logQueue) {
      const frag = document.createDocumentFragment();
      for (const e of entries) frag.appendChild(makeLogLine(e));
      c.appendChild(frag);
      c.scrollTop = c.scrollHeight;
    }
    _logQueue.clear();
  });
}

function renderRepoLog(repo) {
  const container = $('repoLogContent');
  if (!container) return;
  container.innerHTML = '';
  const entries = state.repoLogs[repo] || [];
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '暂无该项目的日志';
    container.appendChild(empty);
    return;
  }
  entries.forEach((entry) => container.appendChild(makeLogLine(entry)));
}

function log(message, type = 'info', repo = null) {
  let fullMessage = message;
  if (state.batchSeq) {
    const { index, total } = state.batchSeq;
    fullMessage = `[${index}/${total}] ${message}`;
  }
  const entry = {
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    message: fullMessage,
    type
  };
  appendLogLine($('log'), entry);
  if (repo) {
    if (!state.repoLogs[repo]) state.repoLogs[repo] = [];
    state.repoLogs[repo].push(entry);
    if (state.repoLogs[repo].length > 200) state.repoLogs[repo].shift();
    if ($('repoLogDialog').open && $('repoLogRepo').textContent === repo) {
      renderRepoLog(repo);
    }
  }
}

function openRepoLog(repo) {
  state.repoLogRepo = repo;
  $('repoLogRepo').textContent = repo;
  renderRepoLog(repo);
  $('repoLogDialog').showModal();
}

function badge(text, type = '') {
  return `<span class="badge ${type}">${escapeHtml(text)}</span>`;
}

function repoKind(repo) {
  const saved = state.repoKinds[repo.full_name];
  if (saved === 'fork' || saved === 'own') return saved;
  return repo.fork ? 'fork' : 'own';
}

function kindCell(repo) {
  const effective = repoKind(repo);
  return effective === 'fork'
    ? badge('Fork', 'warn')
    : badge('Original', 'ok');
}

function renderStats() {
  const missing = Object.values(state.releases).reduce((sum, rel) => sum + (rel && rel.missingCount ? rel.missingCount : 0), 0);
  $('statRepos').textContent = String(state.repos.length);
  $('statSelected').textContent = String(state.selected.size);
  $('statMissing').textContent = Object.keys(state.releases).length ? String(missing) : '-';
}

function updateSortIndicators() {
  document.querySelectorAll('.repo-table th[data-sort-col]').forEach((th) => {
    const key = th.getAttribute('data-sort-col');
    const active = key === state.sort.key;
    if (active) {
      th.setAttribute('aria-sort', state.sort.dir === 'asc' ? 'ascending' : 'descending');
    } else {
      th.setAttribute('aria-sort', 'none');
    }
  });
}

function patPageUrl() {
  // GitHub fine-grained PAT 创建页；带上当前登录账号预选资源所有者
  const base = 'https://github.com/settings/personal-access-tokens';
  const user = state.currentUser;
  return user ? `${base}?resource_owner=${encodeURIComponent(user)}` : base;
}

function applyPatLinks() {
  const url = patPageUrl();
  document.querySelectorAll('.pat-link').forEach((link) => {
    link.href = url;
    const label = state.currentUser ? `为 ${state.currentUser} 创建 fine-grained PAT` : '创建 fine-grained PAT';
    link.title = `${label}（需要 Contents 与 Workflows 写权限）`;
  });
}

function getFilteredRepos() {
  if (state.kindFilter === 'all') return state.repos;
  const wanted = state.kindFilter === 'fork' ? 'fork' : 'own';
  return state.repos.filter((repo) => repoKind(repo) === wanted);
}

function updateSelectAllButton() {
  const btn = $('selectAll');
  if (!btn) return;
  const count = getFilteredRepos().length;
  btn.textContent = state.kindFilter === 'all'
    ? `全选（${count}）`
    : `全选 ${state.kindFilter === 'fork' ? 'Fork' : 'Original'}（${count}）`;
}

function renderRepos() {
  const body = $('repoBody');
  const visibleRepos = applySort(getFilteredRepos());
  updateSelectAllButton();
  if (!visibleRepos.length) {
    body.innerHTML = `<tr><td colspan="9" class="muted">${state.repos.length ? '当前过滤条件下没有仓库' : '没有找到仓库'}</td></tr>`;
    $('repoSummary').textContent = `${state.repos.length} 个仓库，已选 ${state.selected.size} 个`;
    renderStats();
    syncSortUI();
    return;
  }

  body.innerHTML = visibleRepos.map((repo) => {
    const name = repo.full_name;
    const ov = state.overview[name];
    const rel = state.releases[name];
    const cfg = configFor(name);
    const checked = state.selected.has(name) ? 'checked' : '';
    const attrs = `data-repo="${escapeHtml(name)}"`;

    const tags = [];
    if (repo.private) tags.push(badge('私有'));

    let wfCell = badge('未检查');
    let secretCell = badge('未检查');
    let releaseCell = badge('未检查');
    let runCell = badge('未检查');

    if (ov) {
      wfCell = ov.workflowInstalled ? badge('已安装', 'ok') : badge('未安装', 'warn');
      secretCell = ov.secretConfigured ? badge('已设置', 'ok') : badge('未设置', 'warn');
      if (ov.runs && ov.runs.length) {
        const run = ov.runs[0];
        const conclusion = run.conclusion || run.status || 'unknown';
        const type = conclusion === 'success' ? 'ok' : (conclusion === 'failure' ? 'err' : 'warn');
        runCell = `<a class="repo-link" href="${escapeHtml(run.html_url)}" target="_blank" rel="noopener">${badge(conclusion, type)}</a>`;
      } else {
        runCell = badge('无记录');
      }
    }

    if (rel) {
      releaseCell = rel.missingCount > 0
        ? badge(`缺 ${rel.missingCount}`, 'warn')
        : badge('已同步', 'ok');
    } else if (cfg.upstream) {
      releaseCell = badge('待检查');
    } else {
      releaseCell = badge('未设上游');
    }

    return `
      <tr>
        <td data-label="选择"><input type="checkbox" ${checked} ${attrs} aria-label="选择 ${escapeHtml(name)}"></td>
        <td data-label="仓库"><a class="repo-link" href="${escapeHtml(repo.html_url)}" target="_blank" rel="noopener">${escapeHtml(name)}</a></td>
        <td data-label="属性">${kindCell(repo)}${tags.join('')}</td>
        <td data-label="默认分支">${escapeHtml(repo.default_branch)}</td>
        <td data-label="Workflow">${wfCell}</td>
        <td data-label="Secret">${secretCell}</td>
        <td data-label="Release">${releaseCell}</td>
        <td data-label="最近运行">${runCell}</td>
        <td data-label="操作">
          <div class="row-actions">
            <button type="button" data-action="check" ${attrs}>检查</button>
            <button type="button" data-action="log" ${attrs}>日志</button>
            <button type="button" data-action="config" ${attrs}>配置</button>
            <button type="button" data-action="detail" ${attrs}>详情</button>
            <button type="button" data-action="sync" ${attrs}>同步</button>
            <button type="button" data-action="release" ${attrs}>Release</button>
          </div>
        </td>
      </tr>`;
  }).join('');

  const filterNote = state.kindFilter === 'all' ? '' : ` · 显示 ${visibleRepos.length} 个 ${state.kindFilter === 'fork' ? 'Fork' : 'Original'}`;
  $('repoSummary').textContent = `${state.repos.length} 个仓库，已选 ${state.selected.size} 个${filterNote}`;
  renderStats();
  syncSortUI();
}

async function loadStatus() {
  try {
    const data = await api('/api/status');
    $('status').textContent = `已连接 ${data.user || '未知账号'} · gh ${data.ghVersion || ''}`;
    if (data.user) state.currentUser = data.user;
    applyPatLinks();
    log(`GitHub CLI 已连接：${data.user}`, 'success');
  } catch (err) {
    $('status').textContent = `GitHub CLI 未就绪：${err.message}`;
    log(`状态检查失败：${err.message}`, 'error');
  }
}

async function loadSession() {
  try {
    const data = await api('/api/session');
    const area = $('authArea');
    if (data.authenticated && data.user) {
      area.innerHTML = `<span class="auth-user"><img src="${escapeHtml(data.user.avatar_url || '')}" alt="">${escapeHtml(data.user.login || 'GitHub')}</span>`;
      if (data.user.login) state.currentUser = data.user.login;
      applyPatLinks();
      const logout = document.createElement('button');
      logout.type = 'button';
      logout.textContent = '退出';
      logout.addEventListener('click', async () => {
        if (window.FM_DESKTOP && window.fmInvoke) {
          try { await window.fmInvoke('/api/logout'); } catch (err) { /* 忽略 */ }
          window.location.href = '/';
          return;
        }
        window.location.href = '/auth/logout';
      });
      area.appendChild(logout);
      log(`GitHub OAuth 已登录：${data.user.login}`, 'success');
    } else {
      $('loginBtn').textContent = 'GitHub 登录';
      $('loginBtn').dataset.oauthConfigured = data.oauthConfigured ? 'true' : 'false';
      if (data.cliUser) {
        if (data.cliUser.login) state.currentUser = data.cliUser.login;
        applyPatLinks();
        log(`当前使用本机 gh CLI：${data.cliUser.login}`, 'info');
      }
    }
  } catch (err) {
    log(`会话读取失败：${err.message}`, 'warn');
  }
}

let devicePollTimer = null;

function stopDevicePoll() {
  if (devicePollTimer !== null) {
    clearTimeout(devicePollTimer);
    devicePollTimer = null;
  }
}

async function startDeviceLogin() {
  const status = $('deviceStatus');
  status.textContent = '正在获取登录码...';
  try {
    const data = await api('/api/device/start', { method: 'POST' });
    $('deviceCode').textContent = data.userCode;
    const link = $('deviceLink');
    link.href = data.verificationUri;
    link.textContent = data.verificationUri;
    $('devicePanel').hidden = false;
    status.textContent = '请在 GitHub 页面输入上方代码完成授权。';
    pollDevice(data.loginId, data.interval || 5);
  } catch (err) {
    status.textContent = err.message;
    log(`设备码登录失败：${err.message}`, 'error');
  }
}

async function pollDevice(loginId, intervalSeconds) {
  stopDevicePoll();
  try {
    const data = await api('/api/device/poll', {
      method: 'POST',
      body: JSON.stringify({ loginId })
    });
    if (data.done) {
      if (data.user) {
        window.location.href = '/';
        return;
      }
      $('deviceStatus').textContent = data.error || '登录结束';
      return;
    }
    $('deviceStatus').textContent = '等待授权中...';
    const next = data.interval || intervalSeconds || 5;
    devicePollTimer = setTimeout(() => pollDevice(loginId, next), next * 1000);
  } catch (err) {
    $('deviceStatus').textContent = err.message;
  }
}

async function loginWithPat() {
  const status = $('patLoginStatus');
  const pat = $('patLoginInput').value.trim();
  if (!pat) {
    status.textContent = '请先填写 PAT';
    return;
  }
  status.textContent = '正在验证 PAT...';
  try {
    await api('/api/token-login', {
      method: 'POST',
      body: JSON.stringify({ pat })
    });
    window.location.href = '/';
  } catch (err) {
    status.textContent = err.message;
    log(`PAT 登录失败：${err.message}`, 'error');
  }
}

let sessionPollTimer = null;

function stopSessionPoll() {
  if (sessionPollTimer !== null) {
    clearTimeout(sessionPollTimer);
    sessionPollTimer = null;
  }
}

function startSessionPoll() {
  stopSessionPoll();
  sessionPollTimer = setTimeout(async () => {
    try {
      const data = await api('/api/session');
      if (data.authenticated) {
        window.location.href = '/';
        return;
      }
      // 桌面端 OAuth 失败（取消授权 / 换 token 失败）时立刻提示并停止轮询
      if (data.oauthError) {
        $('oauthWaiting').hidden = true;
        $('oauthStatus').textContent = data.oauthError;
        log(`GitHub 登录失败：${data.oauthError}`, 'error');
        return;
      }
    } catch (err) {
      // keep polling until the user closes the dialog
    }
    startSessionPoll();
  }, 2000);
}

function setAuthTab(tab) {
  ['oauth', 'token', 'import'].forEach((name) => {
    const button = $(`authTab${name.charAt(0).toUpperCase()}${name.slice(1)}`);
    const panel = $(`authPanel${name.charAt(0).toUpperCase()}${name.slice(1)}`);
    if (!button || !panel) return;
    const selected = name === tab;
    button.setAttribute('aria-selected', selected ? 'true' : 'false');
    button.toggleAttribute('focusgroupstart', selected);
    panel.hidden = !selected;
  });
}

async function prepareOauthUrl() {
  const status = $('oauthStatus');
  status.textContent = '正在准备授权信息...';
  try {
    const data = await api('/api/copilot/login/start', { method: 'POST' });
    $('oauthUrl').value = data.authUrl;
    $('oauthMeta').textContent = `授权有效期：${data.expiresIn || 300}s；轮询间隔：${data.intervalSeconds || 1}s`;
    $('oauthOpen').disabled = false;
    status.textContent = '';
  } catch (err) {
    status.textContent = err.message;
    $('oauthOpen').disabled = true;
    log(`GitHub 登录准备失败：${err.message}`, 'error');
  }
}

async function copyOauthUrl() {
  const value = $('oauthUrl').value;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    $('oauthCopy').textContent = '已复制';
    setTimeout(() => { $('oauthCopy').textContent = '复制'; }, 2000);
  } catch (err) {
    $('oauthUrl').select();
    $('oauthStatus').textContent = '浏览器未授予剪贴板权限，请手动复制选中的链接。';
  }
}

async function openOauthInBrowser() {
  const url = $('oauthUrl').value;
  if (!url) return;
  if (window.FM_DESKTOP && window.fmInvoke) {
    // 桌面端：由 Rust 打开系统浏览器，避免 webview 内弹窗被拦截
    try {
      await window.fmInvoke('/api/oauth/open', { method: 'POST', body: JSON.stringify({ url }) });
    } catch (err) {
      $('oauthStatus').textContent = err.message;
      return;
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
  $('oauthWaiting').hidden = false;
  $('oauthWaiting').textContent = '等待授权完成，请在浏览器中继续...';
  startSessionPoll();
}

async function loginWithImport() {
  const status = $('importStatus');
  const input = $('importFile');
  const file = input.files && input.files[0];
  if (!file) {
    status.textContent = '请先选择文件';
    return;
  }
  status.textContent = '正在读取文件...';
  try {
    const text = await file.text();
    let token = text.trim();
    try {
      const data = JSON.parse(text);
      token = String(data.token || data.pat || data.access_token || data.accessToken || '').trim();
    } catch (err) {
      token = text.trim();
    }
    if (!token) {
      status.textContent = '文件里没有找到 token';
      return;
    }
    await api('/api/token-login', {
      method: 'POST',
      body: JSON.stringify({ pat: token })
    });
    window.location.href = '/';
  } catch (err) {
    status.textContent = err.message;
    log(`本地导入登录失败：${err.message}`, 'error');
  }
}

function showLoginDialog() {
  $('authDialogContent').innerHTML = `
    <div class="login-tabs" focusgroup="tablist" aria-label="添加 GitHub 账号方式">
      <button type="button" id="authTabOauth" aria-selected="true" focusgroupstart>OAuth 授权</button>
      <button type="button" id="authTabToken" aria-selected="false">Token / JSON</button>
      <button type="button" id="authTabImport" aria-selected="false">本地导入</button>
    </div>
    <div id="authPanelOauth" role="tabpanel" aria-labelledby="authTabOauth" tabindex="0">
      <p class="hint">点击下方按钮，在浏览器中完成 GitHub 授权。</p>
      <div class="oauth-url-box">
        <input id="oauthUrl" type="text" readonly aria-label="GitHub 授权链接" placeholder="正在准备授权信息...">
        <button id="oauthCopy" type="button">复制</button>
      </div>
      <p id="oauthMeta" class="oauth-hint"></p>
      <button id="oauthOpen" type="button" class="primary full-width" disabled>在浏览器中打开</button>
      <div id="oauthWaiting" class="add-status loading" hidden>等待授权完成...</div>
      <p id="oauthStatus" class="oauth-hint" role="status"></p>
      <p class="hint">完成授权后，此窗口将自动更新。</p>
    </div>
    <div id="authPanelToken" role="tabpanel" aria-labelledby="authTabToken" tabindex="0" hidden>
      <p class="hint">粘贴 GitHub Personal Access Token，验证通过即登录。</p>
      <div class="field">
        <label for="patLoginInput">PAT</label>
        <input id="patLoginInput" type="password" placeholder="github_pat_... 或 ghp_..." autocomplete="off">
      </div>
      <div class="button-row">
        <button id="patLoginBtn" type="button">使用 PAT 登录</button>
      </div>
      <p id="patLoginStatus" class="hint" role="status"></p>
    </div>
    <div id="authPanelImport" role="tabpanel" aria-labelledby="authTabImport" tabindex="0" hidden>
      <p class="hint">选择包含 token 的 JSON 或文本文件，导入后自动登录。</p>
      <div class="field">
        <label for="importFile">选择文件</label>
        <div class="file-picker">
          <input id="importFile" type="file" accept=".json,.txt,application/json,text/plain">
          <span class="file-picker-btn" aria-hidden="true">请选择文件</span>
          <span id="importFileName" class="file-picker-name">未选择文件</span>
        </div>
      </div>
      <div class="button-row">
        <button id="importLoginBtn" type="button">导入并登录</button>
      </div>
      <p id="importStatus" class="hint" role="status"></p>
    </div>
  `;
  $('authTabOauth').addEventListener('click', () => setAuthTab('oauth'));
  $('authTabToken').addEventListener('click', () => setAuthTab('token'));
  $('authTabImport').addEventListener('click', () => setAuthTab('import'));
  $('oauthCopy').addEventListener('click', copyOauthUrl);
  $('oauthOpen').addEventListener('click', openOauthInBrowser);
  $('patLoginBtn').addEventListener('click', loginWithPat);
  $('importLoginBtn').addEventListener('click', loginWithImport);
  $('importFile').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    $('importFileName').textContent = file ? file.name : '未选择文件';
  });
  $('authDialog').addEventListener('close', stopSessionPoll, { once: true });
  setAuthTab('oauth');
  $('authDialog').showModal();
  prepareOauthUrl();
}

async function loadRepos(options = {}) {
  const btn = options.button || null;
  const silent = Boolean(options.silent);
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-busy');
    btn.textContent = '刷新中...';
  }
  try {
    const data = await api('/api/repos');
    state.repos = data.repos || [];
    state.selected.clear();
    renderRepos();
    log(`已加载 ${state.repos.length} 个仓库`, 'success');
    if (!silent) {
      toast(`已刷新 ${state.repos.length} 个仓库`, 'success');
      announce(`已刷新 ${state.repos.length} 个仓库`);
    }
  } catch (err) {
    log(`加载仓库失败：${err.message}`, 'error');
    if (!silent) {
      toast(`刷新失败：${err.message}`, 'error');
      announce(`刷新仓库失败：${err.message}`);
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      // 始终写入中文原文，让 i18n 统一翻译；避免存入译文导致切回中文无法还原
      btn.textContent = '刷新仓库';
      if (window.FMI18n) window.FMI18n.apply(btn);
    }
  }
}

function pathLabel(source) {
  if (!source) return '';
  const map = { curl: 'curl 直连', gh: 'gh CLI', none: '无' };
  return source.split('+').map((s) => map[s] || s).join(' / ');
}

async function checkRepo(repo, step = () => {}, token = null) {
  const cancelled = () => token !== null && checkRunCancelled(token);
  const cfg = configFor(repo);
  const qs = new URLSearchParams({
    workflowPath: cfg.workflowPath,
    secretName: cfg.secretName
  });
  step('读取仓库概览（workflow / secret / 分支 / 提交）...', 'info');
  const ov = await api(`/api/repos/${encodeRepo(repo)}/overview?${qs}`);
  if (cancelled()) return null; // 已关闭/取消：不写任何状态、不重建表格
  if (ov && ov.source) step(`· 数据获取路径：${pathLabel(ov.source)}`, 'info');
  state.overview[repo] = ov;

  const upstream = cfg.upstream || ov.detectedUpstream;
  let rel = null;
  if (upstream) {
    step(`对比 Release（上游 ${upstream}）...`, 'info');
    try {
      rel = await api(`/api/repos/${encodeRepo(repo)}/releases?upstream=${encodeURIComponent(upstream)}`);
    } catch (err) {
      step(`Release 对比失败：${err.message}`, 'warn');
      log(`Release 对比失败：${repo} - ${err.message}`, 'warn', repo);
    }
  }
  if (cancelled()) return null;
  state.releases[repo] = rel;
  renderRepos();

  const wfText = ov.workflowInstalled ? 'workflow 已安装' : 'workflow 未安装';
  const secretText = ov.secretConfigured ? 'secret 已设置' : 'secret 未设置';
  const autoNote = !cfg.upstream && upstream ? '（自动识别上游）' : '';
  const releaseText = rel
    ? `Release ${rel.forkCount}/${rel.upstreamCount}，缺 ${rel.missingCount}${autoNote}`
    : `未做 Release 对比${cfg.upstream ? '' : '（未识别到上游）'}`;
  log(`检查完成：${repo} · ${wfText} · ${secretText} · ${releaseText}。点“详情”查看完整信息。`, 'success', repo);
  announce(`${repo} 检查完成，${wfText}，${secretText}。详情可点击该仓库的详情按钮。`);
  return ov;
}

async function installWorkflow(repo, cfg = configFor(repo), step = () => {}) {
  step('正在安装/更新 workflow 文件...', 'info');
  await api(`/api/repos/${encodeRepo(repo)}/install-workflow`, {
    method: 'POST',
    body: JSON.stringify(cfg)
  });
  step('✓ workflow 文件已写入', 'success');
  log(`已安装/更新 workflow：${repo}`, 'success', repo);
  await checkRepo(repo, step);
}

async function setSecret(repo, pat, secretName = configFor(repo).secretName, step = () => {}) {
  if (!pat || !pat.trim()) throw new Error('请先填写 PAT');
  step(`正在写入 secret ${secretName}...`, 'info');
  await api(`/api/repos/${encodeRepo(repo)}/set-secret`, {
    method: 'POST',
    body: JSON.stringify({ secretName, pat })
  });
  step(`✓ secret ${secretName} 已写入`, 'success');
  log(`已设置 secret ${secretName}：${repo}`, 'success', repo);
}

async function runSync(repo, cfg = configFor(repo), step = () => {}) {
  step('正在触发同步工作流...', 'info');
  const res = await api(`/api/repos/${encodeRepo(repo)}/run`, {
    method: 'POST',
    body: JSON.stringify({ ...cfg, ref: cfg.branch })
  });
  if (res && res.skipped) {
    step(`⏭ ${res.reason}，跳过重复触发`, 'info');
    log(`跳过重复同步：${repo}`, 'info', repo);
  } else {
    step('✓ 同步工作流已触发（在 GitHub Actions 后台运行）', 'success');
    log(`已触发同步：${repo}（上游 ${cfg.upstream || '自动识别'}）`, 'success', repo);
  }
}

async function runSyncWithLog(repo) {
  const cfg = configFor(repo);
  clearSteps('syncSteps', 'syncStepList');
  $('syncRepo').textContent = `${repo} · 上游 ${cfg.upstream || '自动识别（fork 父仓库）'} · 分支 ${cfg.branch}`;
  $('syncStatus').innerHTML = '';
  syncStep(`开始同步：${repo}`, 'info');
  $('syncDialog').showModal();
  const step = (message, type) => syncStep(message, type);
  try {
    step('正在准备同步参数并保存到本地...', 'info');
    state.repoConfigs[repo] = cfg;
    saveRepoConfigs();
    renderRepos();
    await runSync(repo, cfg, step);
    $('syncStatus').innerHTML = '<div class="status-result ok"><span class="status-icon" role="img" aria-label="成功">✓</span><span>同步已触发，正在 GitHub Actions 后台运行</span></div>';
    syncStep('可到该仓库 Actions 页面查看实际同步进度', 'info');
  } catch (err) {
    syncStep(`✗ 同步失败：${err.message}`, 'error');
    $('syncStatus').innerHTML = `<div class="status-result err"><span class="status-icon" role="img" aria-label="失败">!</span><span>同步失败：${escapeHtml(err.message)}</span></div>`;
    log(`同步失败：${repo} - ${err.message}`, 'error', repo);
  }
}

async function oneClickRepo(repo, pat, step = () => {}, token = null, isCancelled = null) {
  const cancelled = () => token !== null && isCancelled && isCancelled(token);
  const cfg = configFor(repo);
  step(`开始一键配置：${repo}`, 'info');
  await installWorkflow(repo, cfg, step);
  if (cancelled()) throw new Error(CONFIG_CANCELLED_ERR);
  await setSecret(repo, pat, cfg.secretName, step);
  if (cancelled()) throw new Error(CONFIG_CANCELLED_ERR);
  await runSync(repo, cfg, step);
  if (cancelled()) throw new Error(CONFIG_CANCELLED_ERR);
  step('🎉 一键配置并同步全部完成', 'success');
  log(`一键配置完成：${repo}`, 'success', repo);
}

function selectedRepos() {
  return Array.from(state.selected);
}

async function runBatch(label, task) {
  const repos = selectedRepos();
  if (!repos.length) {
    log('请先选择仓库', 'error');
    announce('请先选择仓库');
    return;
  }
  const total = repos.length;
  let success = 0;
  let failed = 0;
  log(`▶ 开始${label}，共 ${total} 个仓库`, 'info');
  for (let i = 0; i < total; i++) {
    const repo = repos[i];
    state.batchSeq = { index: i + 1, total };
    log(`开始处理：${repo}`, 'info', repo);
    try {
      await task(repo);
      success += 1;
      log(`✓ 已${label}：${repo}`, 'success', repo);
    } catch (err) {
      failed += 1;
      log(`✗ ${label}失败：${repo} - ${err.message}`, 'error', repo);
    } finally {
      state.batchSeq = null;
    }
  }
  const summary = failed === 0
    ? `■ ${label}全部完成：成功 ${success}/${total} 个`
    : `■ ${label}结束：成功 ${success}/${total} 个，失败 ${failed} 个`;
  log(summary, failed === 0 ? 'success' : 'warn');
  announce(summary);
}

async function batchCheck() {
  await runBatch('检查', (repo) => checkRepo(repo));
}

async function batchSetSecret() {
  const pat = $('batchPat').value;
  if (!pat.trim()) return log('请先填写 PAT', 'error');
  await runBatch('设置密钥', (repo) => setSecret(repo, pat, configFor(repo).secretName));
  $('batchPat').value = '';
  log('PAT 输入已清空（仅本次使用，不会保存）', 'info');
}

async function batchInstall() {
  await runBatch('安装 workflow', (repo) => installWorkflow(repo));
}

async function batchSync() {
  await runBatch('触发同步', (repo) => runSync(repo));
}

async function batchAll() {
  const pat = $('batchPat').value;
  if (!pat.trim()) return log('一键配置需要填写 PAT', 'error');
  await runBatch('一键配置并同步', (repo) => oneClickRepo(repo, pat));
  $('batchPat').value = '';
  log('PAT 输入已清空（仅本次使用，不会保存）', 'info');
}

function currentConfigFromDialog() {
  return {
    upstream: $('repoUpstream').value.trim(),
    branch: $('repoBranch').value.trim() || DEFAULTS.branch,
    secretName: $('repoSecret').value.trim() || DEFAULTS.secretName,
    workflowPath: $('repoWorkflow').value.trim() || DEFAULTS.workflowPath,
    tagPrefix: $('repoTagPrefix').value,
    releaseMode: $('repoModeAll').checked ? 'all' : ($('repoModeLatest').checked ? 'latest' : 'none')
  };
}

function saveCurrentConfig(close = false) {
  const repo = state.configRepo;
  if (!repo) return;
  state.repoConfigs[repo] = currentConfigFromDialog();
  saveRepoConfigs();
  renderRepos();
  log(`已保存 ${repo} 的单独配置`, 'success', repo);
  if (close) {
    configMetaToken++;
    state.configRepo = null;
    $('configDialog').close();
  }
}

function configStep(message, type = 'info') {
  const wrap = $('configSteps');
  const list = $('configStepList');
  if (!wrap || !list) return;
  wrap.hidden = false;
  appendLogLine(list, {
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    message,
    type
  });
}

function clearConfigSteps() {
  const wrap = $('configSteps');
  const list = $('configStepList');
  if (list) { list.innerHTML = ''; _logQueue.delete(list); }
  if (wrap) wrap.hidden = true;
}

let checkActive = false;
let checkUiToken = 0;   // 弹窗 DOM 有效性：关闭弹窗时递增，阻止往已关闭的弹窗写
let checkRunToken = 0;  // 后台流程有效性：仅“取消”时递增，真正终止后台检查
function checkUiClosed(token) { return token !== checkUiToken; }
function checkRunCancelled(token) { return token !== checkRunToken; }

// 检查进度输出：弹窗开着写弹窗；弹窗关了但后台仍在跑，则写主日志区，保证进度可见。
// 只有“取消”后才完全不写。
function checkStep(message, type = 'info', runToken = null) {
  if (runToken !== null && checkRunCancelled(runToken)) return; // 已取消：完全不写
  const dialog = $('checkDialog');
  if (dialog && dialog.open) {
    const wrap = $('checkSteps');
    const list = $('checkStepList');
    if (!wrap || !list) return;
    wrap.hidden = false;
    appendLogLine(list, {
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      message,
      type
    });
  } else {
    // 弹窗已关闭、后台仍在进行：进度写入主日志区
    log(`[检查] ${message}`, type === 'success' ? 'success' : (type === 'error' ? 'error' : (type === 'warn' ? 'warn' : 'info')));
  }
}

function setCheckRunning(running) {
  checkActive = running;
  // 检查进行中锁定弹窗：禁用“关闭”，Esc/遮罩由 cancel/close 事件拦截
  const closeBtn = $('closeCheck');
  if (closeBtn) {
    closeBtn.disabled = running;
    closeBtn.title = running ? '检查完成前不能关闭' : '关闭检查结果弹窗';
  }
}

let detailActive = false;
function setDetailLoading(loading) {
  detailActive = loading;
  // 详情加载中锁定弹窗：禁用“关闭”，Esc/遮罩由 cancel/close 事件拦截
  const closeBtn = $('closeDetail');
  if (closeBtn) {
    closeBtn.disabled = loading;
    closeBtn.title = loading ? '加载完成前不能关闭' : '关闭详情弹窗';
  }
}

// 关闭详情弹窗：加载中不允许关闭
function closeDetailDialog() {
  if (detailActive) return;
  $('detailDialog').close();
}

function clearCheckSteps() {
  const wrap = $('checkSteps');
  const list = $('checkStepList');
  if (list) list.innerHTML = '';
  if (wrap) wrap.hidden = true;
}

function stepTo(wrapId, listId, message, type = 'info') {
  const wrap = $(wrapId);
  const list = $(listId);
  if (!wrap || !list) return;
  wrap.hidden = false;
  appendLogLine(list, {
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    message,
    type
  });
}

function clearSteps(wrapId, listId) {
  const wrap = $(wrapId);
  const list = $(listId);
  if (list) list.innerHTML = '';
  if (wrap) wrap.hidden = true;
}

function detailStep(message, type = 'info') {
  stepTo('detailSteps', 'detailStepList', message, type);
}

function syncStep(message, type = 'info') {
  stepTo('syncSteps', 'syncStepList', message, type);
}

function releaseStep(message, type = 'info') {
  stepTo('releaseSteps', 'releaseStepList', message, type);
}

function renderReleaseStatus(kind, message) {
  const box = $('releaseStatus');
  if (!box) return;
  if (kind === 'clear') {
    box.innerHTML = '';
    clearSteps('releaseSteps', 'releaseStepList');
    return;
  }
  const ok = kind === 'ok';
  const isWarn = kind === 'warn';
  const icon = ok
    ? '<span class="status-icon" role="img" aria-label="成功">✓</span>'
    : (isWarn ? '<span class="status-icon" role="img" aria-label="已取消">■</span>'
              : '<span class="status-icon" role="img" aria-label="失败">!</span>');
  const cls = ok ? 'ok' : (isWarn ? 'warn' : 'err');
  box.innerHTML = `<div class="status-result ${cls}">${icon}<span>${escapeHtml(message)}</span></div>`;
}

function renderConfigStatus(kind, message) {
  const box = $('configStatus');
  if (!box) return;
  if (kind === 'clear') {
    box.innerHTML = '';
    clearConfigSteps();
    return;
  }
  if (kind === 'loading') {
    box.innerHTML = `
      <div class="check-loading">
        <progress class="loading-spinner" aria-label="正在执行"></progress>
        <p class="hint">${escapeHtml(message)}</p>
      </div>`;
    return;
  }
  const ok = kind === 'ok';
  const isWarn = kind === 'warn';
  const icon = ok
    ? '<span class="status-icon" role="img" aria-label="成功">✓</span>'
    : (isWarn ? '<span class="status-icon" role="img" aria-label="已取消">■</span>'
              : '<span class="status-icon" role="img" aria-label="失败">!</span>');
  const cls = ok ? 'ok' : (isWarn ? 'warn' : 'err');
  box.innerHTML = `<div class="status-result ${cls}">${icon}<span>${escapeHtml(message)}</span></div>`;
}

const CONFIG_ACTION_LABELS = {
  save: '保存配置',
  install: '安装/更新 workflow',
  secret: '设置密钥',
  sync: '触发同步',
  all: '一键配置并同步'
};

// 每轮配置一个 token；点“取消”会递增它并使后端标志置位。
let configRunToken = 0;
let configRunning = false;
const CONFIG_CANCELLED_ERR = '__CONFIG_CANCELLED__';

function configIsCancelled(token) {
  return token !== configRunToken;
}

function setConfigRunning(running) {
  configRunning = running;
  const cancelBtn = $('configCancel');
  if (cancelBtn) cancelBtn.disabled = !running;
}

async function configAction(action) {
  const repo = state.configRepo;
  if (!repo || configRunning) return;
  const cfg = currentConfigFromDialog();
  const label = CONFIG_ACTION_LABELS[action] || action;
  const token = ++configRunToken;
  setConfigRunning(true);

  // 清掉后端上一轮的取消标志
  try { await api('/api/config/begin', { method: 'POST' }); } catch (err) { /* 忽略 */ }
  if (configIsCancelled(token)) { setConfigRunning(false); return; }

  renderConfigStatus('loading', `正在${label}：${repo} ...`);
  clearConfigSteps();
  configStep(`开始「${label}」：${repo}`, 'info');
  const step = (message, type) => { if (!configIsCancelled(token)) configStep(message, type); };
  let cancelled = false;
  try {
    if (action === 'save') {
      saveCurrentConfig();
      configStep('✓ 配置已保存到浏览器本地', 'success');
      renderConfigStatus('ok', `已保存 ${repo} 的配置`);
      return;
    }
    state.repoConfigs[repo] = cfg;
    saveRepoConfigs();
    renderRepos();
    configStep('✓ 参数已保存到浏览器本地', 'success');

    if (action === 'install') await installWorkflow(repo, cfg, step);
    if (configIsCancelled(token)) { cancelled = true; throw new Error(CONFIG_CANCELLED_ERR); }

    if (action === 'sync') await runSync(repo, cfg, step);
    if (configIsCancelled(token)) { cancelled = true; throw new Error(CONFIG_CANCELLED_ERR); }

    if (action === 'secret') {
      await setSecret(repo, $('repoPat').value || $('batchPat').value, cfg.secretName, step);
    }
    if (configIsCancelled(token)) { cancelled = true; throw new Error(CONFIG_CANCELLED_ERR); }

    if (action === 'all') {
      const pat = $('repoPat').value || $('batchPat').value;
      if (!pat.trim()) throw new Error('请填写 PAT');
      await oneClickRepo(repo, pat, step, token, configIsCancelled);
    }
    if (configIsCancelled(token)) { cancelled = true; throw new Error(CONFIG_CANCELLED_ERR); }

    configStep(`✓ ${label}完成`, 'success');
    renderConfigStatus('ok', `${label}完成：${repo}`);
  } catch (err) {
    if (err.message === CONFIG_CANCELLED_ERR || err.message === '配置已取消') {
      cancelled = true;
    } else if (!configIsCancelled(token)) {
      configStep(`✗ ${label}失败：${err.message}`, 'error');
      renderConfigStatus('err', `${label}失败：${err.message}`);
      log(`${action} 失败：${repo} - ${err.message}`, 'error', repo);
    }
  } finally {
    setConfigRunning(false);
    const cancelBtn = $('configCancel');
    if (cancelBtn) cancelBtn.textContent = '取消配置';
    if (cancelled) {
      configStep('■ 配置已取消，后台命令已终止', 'warn');
      renderConfigStatus('warn', `已取消「${label}」`);
      // 恢复后端标志，避免影响之后的 status / 列表等读取命令
      try { await api('/api/config/begin', { method: 'POST' }); } catch (err) { /* 忽略 */ }
    }
  }
}

async function cancelConfig() {
  if (!configRunning) return;
  // 立即给出反馈，不等待后端/ gh 命令返回
  setConfigRunning(false);
  const cancelBtn = $('configCancel');
  if (cancelBtn) cancelBtn.textContent = '取消中…';
  configStep('■ 收到取消请求，正在终止后台命令…', 'warn');
  renderConfigStatus('warn', '正在取消后台命令…');
  configRunToken++;
  try {
    await api('/api/config/cancel', { method: 'POST' });
  } catch (err) { /* 忽略 */ }
}

let configMetaToken = 0;

function openConfigDialog(repo) {
  state.configRepo = repo;
  const cfg = configFor(repo);
  $('configRepo').textContent = repo;
  $('repoUpstream').value = cfg.upstream || '';
  $('repoBranch').value = cfg.branch || DEFAULTS.branch;
  $('repoSecret').value = cfg.secretName || DEFAULTS.secretName;
  $('repoWorkflow').value = cfg.workflowPath || DEFAULTS.workflowPath;
  $('repoTagPrefix').value = cfg.tagPrefix === undefined ? DEFAULTS.tagPrefix : cfg.tagPrefix;
  const mode = normalizeReleaseMode(cfg.releaseMode);
  ['repoModeAll', 'repoModeLatest', 'repoModeNone'].forEach((id) => {
    $(id).checked = $(id).value === mode;
  });
  $('repoPat').value = '';
  renderConfigStatus('clear', '');
  $('configDialog').showModal();

  // 后台补全上游与默认分支（fork 父仓库）。
  // 用轻量 meta 接口（1 次 gh 调用）代替 overview（6+ 次），并在关闭/切换时
  // 通过 token 让在途回调彻底跳过 DOM 写入，避免关闭瞬间的卡顿。
  const token = ++configMetaToken;
  const meta = state.repoMeta[repo];
  if (meta) {
    applyRepoMeta(repo, meta, token);
  } else {
    setConfigMetaHint('正在识别上游仓库…');
    api(`/api/repos/${encodeRepo(repo)}/meta`).then((m) => {
      state.repoMeta[repo] = m;
      applyRepoMeta(repo, m, token);
    }).catch(() => {
      if (token === configMetaToken) setConfigMetaHint('');
    });
  }
}

function setConfigMetaHint(text) {
  const el = $('configMetaHint');
  if (el) el.textContent = text;
}

function applyRepoMeta(repo, meta, token) {
  // 弹窗已关闭或已切换到别的仓库/新一轮请求：完全不碰 DOM
  if (token !== configMetaToken || state.configRepo !== repo || !$('configDialog').open) return;
  setConfigMetaHint('');
  const explicit = state.repoConfigs[repo] || {};
  if (!String(explicit.upstream || '').trim() && meta.detectedUpstream && !$('repoUpstream').value.trim()) {
    $('repoUpstream').value = meta.detectedUpstream;
  }
  if (!String(explicit.branch || '').trim() && meta.defaultBranch) {
    $('repoBranch').value = meta.defaultBranch;
  }
}

function renderCheckLoading(repo) {
  $('checkRepo').textContent = repo;
  clearCheckSteps();
  checkStep(`开始检查：${repo}`, 'info');
  $('checkContent').innerHTML = '<p class="muted loading-line"><span class="inline-spinner" aria-hidden="true"></span>正在加载...</p>';
}

function renderCheckError(repo, err) {
  $('checkContent').innerHTML = `<p class="badge err">${escapeHtml(err.message || String(err))}</p>`;
}

function renderCheckResult(repo) {
  const ov = state.overview[repo];
  const rel = state.releases[repo];
  const cfg = configFor(repo);
  $('checkRepo').textContent = repo;
  const upstream = cfg.upstream || (ov && ov.detectedUpstream) || '未识别';
  const wfText = ov ? (ov.workflowInstalled ? '已安装' : '未安装') : '未检查';
  const secretText = ov ? (ov.secretConfigured ? '已设置' : '未设置') : '未检查';
  const releaseText = rel
    ? `${rel.forkCount} / ${rel.upstreamCount}，缺 ${rel.missingCount}`
    : '未对比';

  $('checkContent').innerHTML = `
    <div class="detail-grid">
      <div class="detail-item"><strong>Workflow</strong>${escapeHtml(wfText)}</div>
      <div class="detail-item"><strong>Secret</strong>${escapeHtml(secretText)}</div>
      <div class="detail-item"><strong>Release（fork / 上游）</strong>${escapeHtml(releaseText)}</div>
      <div class="detail-item"><strong>上游</strong>${escapeHtml(upstream)}</div>
      <div class="detail-item"><strong>默认分支</strong>${escapeHtml((ov && ov.defaultBranch) || (cfg.branch || '-'))}</div>
      <div class="detail-item"><strong>最近运行</strong>${escapeHtml(ov && ov.runs && ov.runs.length ? (ov.runs[0].conclusion || ov.runs[0].status || '-') : '无记录')}</div>
    </div>
    <p class="hint">完整信息、快照和运行历史请在“详情”中查看。</p>
    <div class="dialog-actions">
      <button id="checkOpenDetail" type="button">查看完整详情</button>
    </div>
  `;
  $('checkOpenDetail').addEventListener('click', () => {
    $('checkDialog').close();
    openDetail(repo);
  });
}

function openCheckDialog(repo) {
  checkUiToken++;   // 新一轮：旧弹窗 DOM 回调失效
  checkRunToken++;  // 新一轮：旧后台流程失效
  setCheckRunning(true);
  renderCheckLoading(repo);
  $('checkDialog').showModal();
  return { uiToken: checkUiToken, runToken: checkRunToken };
}

// 关闭检查弹窗：检查进行中不允许关闭；只有检查结束后才能关。
function closeCheckDialog() {
  if (checkActive) return; // 检查未完成：忽略关闭请求
  checkUiToken++;
  $('checkDialog').close();
}

async function runCheckFlow(repo) {
  // 开始新检查前清除上一轮取消标志
  try { await api('/api/config/begin', { method: 'POST' }); } catch (err) { /* 忽略 */ }
  const { uiToken, runToken } = openCheckDialog(repo);
  let cancelled = false;
  try {
    // 进度：传 runToken，取消后不再写；弹窗关了会自动写到主日志区
    const ov = await checkRepo(repo, (message, type) => {
      checkStep(message, type, runToken);
    }, runToken);
    if (checkRunCancelled(runToken) || !ov) { cancelled = true; return; }
    checkStep('✓ 检查完成', 'success', runToken);
    // 只有弹窗仍开着（uiToken 未变）才往弹窗写结果
    if (!checkUiClosed(uiToken)) renderCheckResult(repo);
  } catch (err) {
    if (checkRunCancelled(runToken)) { cancelled = true; return; }
    checkStep(`✗ 检查失败：${err.message}`, 'error', runToken);
    log(`检查失败：${repo} - ${err.message}`, 'error', repo);
    if (!checkUiClosed(uiToken)) renderCheckError(repo, err);
  } finally {
    setCheckRunning(false);
    if (cancelled) {
      // 恢复后端标志，避免影响之后的读取命令
      try { await api('/api/config/begin', { method: 'POST' }); } catch (err) { /* 忽略 */ }
    }
  }
}

// 详情缓存：repo -> { ov, rel, runs }，无操作时复用，刷新/操作后重新拉取
const detailCache = new Map();

async function openDetail(repo, force = false) {
  state.detailsRepo = repo;
  setDetailLoading(true);
  const cfg = configFor(repo);
  const cached = detailCache.get(repo);

  clearSteps('detailSteps', 'detailStepList');
  $('detailRepo').textContent = repo;
  if (cached && !force) {
    // 有缓存且非强制：直接显示上次数据，不发请求
    detailStep(`使用已缓存的详情数据（${repo}）`, 'info');
    state.overview[repo] = cached.ov;
    if (cached.rel) state.releases[repo] = cached.rel;
    state.detailRuns = cached.runs || [];
    renderDetail(cached.ov, cached.rel || null, { runs: state.detailRuns, loading: false });
    $('detailDialog').showModal();
    setDetailLoading(false);
    return;
  }

  state.detailRuns = null;
  detailStep(force ? `正在重新加载详情：${repo}` : `正在加载详情：${repo}`, 'info');
  $('detailContent').innerHTML = '<p class="muted loading-line"><span class="inline-spinner" aria-hidden="true"></span>正在加载...</p>';
  $('detailDialog').showModal();

  // 全量运行记录与概览并行加载（二者互不依赖），缩短整体等待
  void loadAllRuns(repo, false, true);

  const qs = new URLSearchParams({
    workflowPath: cfg.workflowPath,
    secretName: cfg.secretName
  });
  try {
    detailStep('正在读取仓库概览...', 'info');
    const ov = await api(`/api/repos/${encodeRepo(repo)}/overview?${qs}`);
    state.overview[repo] = ov;
    if (ov && ov.source) detailStep(`· 数据获取路径：${pathLabel(ov.source)}`, 'info');
    detailStep('✓ 概览读取完成', 'success');
    renderDetail(ov, null, { runs: state.detailRuns || [], loading: !state.detailRuns });
    const upstream = cfg.upstream || ov.detectedUpstream;
    let rel = null;
    if (upstream) {
      detailStep(`正在对比 Release（上游 ${upstream}）...`, 'info');
      try {
        const relRes = await api(`/api/repos/${encodeRepo(repo)}/releases?upstream=${encodeURIComponent(upstream)}`);
        rel = relRes;
        state.releases[repo] = rel;
        if (relRes.source) detailStep(`· Release 数据路径：${pathLabel(relRes.source)}`, 'info');
        detailStep('✓ Release 对比完成', 'success');
        renderRepos();
        renderDetail(ov, rel, { runs: state.detailRuns || [], loading: !state.detailRuns });
      } catch (err) {
        detailStep(`Release 对比失败：${err.message}`, 'warn');
        log(`Release 对比失败：${repo} - ${err.message}`, 'warn', repo);
      }
    }
    detailCache.set(repo, { ov, rel, runs: state.detailRuns || [] });
    detailStep('✓ 详情加载完成', 'success');
  } catch (err) {
    detailStep(`✗ 详情加载失败：${err.message}`, 'error');
    $('detailContent').innerHTML = `<p class="badge err">${escapeHtml(err.message)}</p>`;
  } finally {
    setDetailLoading(false);
  }
}

function renderDetail(ov, rel, runsData) {
  const commit = ov.latestCommit;
  const commitLine = commit
    ? `${escapeHtml(commit.sha.slice(0, 10))} ${escapeHtml(commit.message || '')}`
    : '未知';
  const releaseLine = rel
    ? `${rel.forkCount} / ${rel.upstreamCount}（缺 ${rel.missingCount}）`
    : '未配置上游，无法对比';
  const missing = rel && rel.missingPreview && rel.missingPreview.length
    ? `<p class="hint">缺失示例：${rel.missingPreview.slice(0, 10).map((x) => escapeHtml(x)).join('、')}</p>`
    : '';
  // 全量运行记录存于 state.detailRuns；runsData.runs 作为初始/兼容来源
  const runs = (runsData && runsData.runs) || state.detailRuns || [];
  state.detailRuns = runs;
  state.detailRunsLoading = !!(runsData && runsData.loading);
  const runsHtml = renderRunsSection(runs, state.detailRunsLoading);

  $('detailContent').innerHTML = `
    <div class="detail-grid">
      <div class="detail-item"><strong>默认分支</strong>${escapeHtml(ov.defaultBranch)}</div>
      <div class="detail-item"><strong>Workflow</strong>${ov.workflowInstalled ? '已安装' : '未安装'}</div>
      <div class="detail-item"><strong>Secret</strong>${ov.secretConfigured ? '已设置' : '未设置'}</div>
      <div class="detail-item"><strong>Release 数（fork / 上游）</strong>${releaseLine}</div>
      <div class="detail-item"><strong>最新提交</strong>${commitLine}</div>
    </div>
    ${missing}
    <div id="detailRunsSection">${runsHtml}</div>
  `;
  bindRunsActions();
}

/* ================= Releases / Tags 管理 ================= */
let releaseData = null;
const releaseCache = new Map(); // repo -> { data, upstream }
let releaseLoading = false;
const releaseFilters = { release: 'all', 'up-release': 'all' }; // 版本筛选：all/stable/pre

// 重绘前保存勾选状态，筛选切换后恢复（避免丢失用户选择）
function captureReleaseSelection() {
  const del = [];
  const sync = [];
  document.querySelectorAll('.release-check:checked').forEach((cb) => {
    del.push({ kind: cb.getAttribute('data-kind'), name: cb.getAttribute('data-name') });
  });
  document.querySelectorAll('.sync-check:checked').forEach((cb) => {
    sync.push({ kind: cb.getAttribute('data-kind'), version: cb.getAttribute('data-version') });
  });
  return { del, sync };
}

function restoreReleaseSelection(sel) {
  if (!sel) return;
  document.querySelectorAll('.release-check').forEach((cb) => {
    if (sel.del.some((x) => x.kind === cb.getAttribute('data-kind') && x.name === cb.getAttribute('data-name'))) cb.checked = true;
  });
  document.querySelectorAll('.sync-check').forEach((cb) => {
    if (sel.sync.some((x) => x.kind === cb.getAttribute('data-kind') && x.version === cb.getAttribute('data-version'))) cb.checked = true;
  });
}

function releaseRepoInfo() {
  return state.releaseRepo || '';
}

function releaseUpstream() {
  const name = releaseRepoInfo();
  const cfg = configFor(name);
  return cfg.upstream || (state.overview[name] && state.overview[name].detectedUpstream) || '';
}

function renderReleaseList(preserveSelection = false) {
  const box = $('releaseContent');
  if (!box) return;
  const savedSelection = preserveSelection ? captureReleaseSelection() : null;
  if (!releaseData) {
    box.innerHTML = '<p class="muted">加载中...</p>';
    return;
  }
  const fork = releaseData.fork || { releases: [], tags: [] };
  const up = releaseData.upstream || { releases: [], tags: [] };
  const forkRelTags = new Set(fork.releases.map((r) => r.tag));
  const upRelTags = new Set(up.releases.map((r) => r.tag));
  const missingReleases = [...upRelTags].filter((t) => !forkRelTags.has(t));

  const relSection = (title, rows, kind, repoForLink) => {
    const deletable = kind === 'release' || kind === 'tag';
    const syncable = kind === 'up-release' || kind === 'up-tag';
    const isRelease = kind === 'release' || kind === 'up-release';

    const renderRow = (r) => {
      const tag = r.tag || r.name;
      const box = deletable
        ? `<input type="checkbox" class="release-check" data-kind="${kind}" data-name="${escapeHtml(tag)}">`
        : (syncable
          ? `<input type="checkbox" class="sync-check" data-kind="${kind}" data-version="${escapeHtml(tag)}">`
          : '');
      // 链接：优先用 tag 名构造稳定的 release/tag 地址（draft 的 htmlUrl 是临时 untagged-*），
      // 没有 tag 名（如纯 tag 行）时用仓库 tree/<tag>。
      const link = repoForLink
        ? (r.tag
            ? `https://github.com/${encodeURI(repoForLink)}/releases/tag/${encodeURIComponent(r.tag)}`
            : `https://github.com/${encodeURI(repoForLink)}/tree/${encodeURIComponent(tag)}`)
        : (r.htmlUrl || '');
      const linkHtml = link
        ? `<a class="release-link" href="${escapeHtml(link)}" target="_blank" rel="noopener">查看</a>`
        : '';
      const date = r.createdAt ? String(r.createdAt).slice(0, 10) : '';
      return `<div class="release-row">
        ${box}
        <span class="release-title">
          <span class="release-name">${escapeHtml(tag)}</span>
          ${r.name && r.name !== tag ? `<span class="release-desc">${escapeHtml(r.name)}</span>` : ''}
          ${r.draft ? '<span class="badge warn">draft</span>' : ''}
          ${r.prerelease ? '<span class="badge warn">pre</span>' : ''}
          ${r.assets ? `<span class="release-meta">${r.assets} assets</span>` : ''}
        </span>
        <span class="release-date">${escapeHtml(date)}</span>
        ${linkHtml}
      </div>`;
    };

    const head = `<div class="release-head">
      <span></span><span>名称</span><span>时间</span><span>链接</span>
    </div>`;

    let list;
    if (isRelease) {
      const filter = releaseFilters[kind] || 'all';
      const shown = filter === 'stable' ? rows.filter((r) => !r.prerelease)
        : filter === 'pre' ? rows.filter((r) => r.prerelease)
        : rows;
      const stable = shown.filter((r) => !r.prerelease);
      const pre = shown.filter((r) => r.prerelease);
      const block = (label, items) => items.length
        ? `<div class="release-subhead">${escapeHtml(label)} <span class="runs-count">(${items.length})</span></div>${head}${items.map(renderRow).join('')}`
        : '';
      list = shown.length
        ? `<div class="release-list">${block('正式版', stable)}${block('预发布版', pre)}</div>`
        : `<p class="muted">${rows.length ? '当前筛选无匹配项' : '无'}</p>`;
    } else {
      list = rows.length
        ? `<div class="release-list">${head}${rows.map(renderRow).join('')}</div>`
        : '<p class="muted">无</p>';
    }
    const filterSelect = isRelease
      ? `<select class="release-filter" data-kind="${kind}" aria-label="筛选版本类型">
          <option value="all"${(releaseFilters[kind] || 'all') === 'all' ? ' selected' : ''}>全部</option>
          <option value="stable"${releaseFilters[kind] === 'stable' ? ' selected' : ''}>正式版</option>
          <option value="pre"${releaseFilters[kind] === 'pre' ? ' selected' : ''}>预发布版</option>
        </select>`
      : '';
    return `<section class="release-group">
      <h3>${escapeHtml(title)} <span class="runs-count">(${rows.length})</span>${filterSelect}</h3>
      ${list}
    </section>`;
  };

  const forkRepoName = releaseRepoInfo();
  const upRepoName = releaseUpstream();
  box.innerHTML = `
    <div class="release-columns">
      ${relSection('Fork Releases', fork.releases, 'release', forkRepoName)}
      ${relSection('上游 Releases', up.releases, 'up-release', upRepoName)}
      ${relSection('Fork Tags', fork.tags.map((t) => ({ name: t.name })), 'tag', forkRepoName)}
      ${relSection('上游 Tags', up.tags.map((t) => ({ name: t.name })), 'up-tag', upRepoName)}
    </div>
    ${missingReleases.length ? `<p class="hint">上游有 ${missingReleases.length} 个 Release 尚未镜像到 fork：${escapeHtml(missingReleases.slice(0, 10).join('、'))}${missingReleases.length > 10 ? '…' : ''}</p>` : ''}
  `;
  // 版本筛选下拉
  box.querySelectorAll('.release-filter').forEach((sel) => {
    sel.addEventListener('change', () => {
      releaseFilters[sel.getAttribute('data-kind')] = sel.value;
      renderReleaseList(true);
    });
  });
  restoreReleaseSelection(savedSelection);
  updateReleaseDeleteButton();
  box.querySelectorAll('.release-check').forEach((cb) => {
    cb.addEventListener('change', updateReleaseDeleteButton);
  });
  // 上游 release 与 tag 按版本绑定：勾选/取消一个，同版本的另一个同步
  box.querySelectorAll('.sync-check').forEach((cb) => {
    cb.addEventListener('change', () => {
      const version = cb.getAttribute('data-version');
      if (!version) return;
      box.querySelectorAll('.sync-check').forEach((other) => {
        if (other !== cb && other.getAttribute('data-version') === version) {
          other.checked = cb.checked;
        }
      });
    });
  });
}

// 收集勾选的上游项：返回 { releases: [版本], tags: [版本] }（去重）
function selectedSyncItems() {
  const releases = new Set();
  const tags = new Set();
  document.querySelectorAll('.sync-check:checked').forEach((cb) => {
    const version = cb.getAttribute('data-version');
    if (!version) return;
    if (cb.getAttribute('data-kind') === 'up-release') releases.add(version);
    if (cb.getAttribute('data-kind') === 'up-tag') tags.add(version);
  });
  return { releases: [...releases], tags: [...tags] };
}

function updateReleaseDeleteButton() {
  const btn = $('releaseDeleteSelected');
  const all = $('releaseSelectAll');
  const checks = [...document.querySelectorAll('.release-check')];
  const checked = checks.filter((c) => c.checked);
  if (btn) btn.disabled = !checked.length;
  if (all) {
    all.checked = checks.length > 0 && checked.length === checks.length;
    all.indeterminate = checked.length > 0 && checked.length < checks.length;
  }
}

async function loadReleaseData(force = false) {
  const name = releaseRepoInfo();
  if (!name || releaseLoading) return;
  const upstream = releaseUpstream();

  // 非强制刷新且已有缓存：直接复用，不重复请求
  const cached = releaseCache.get(name);
  if (!force && cached && cached.upstream === upstream) {
    releaseData = cached.data;
    renderReleaseList();
    releaseStep(`使用已缓存的列表（${name}）`, 'info');
    return;
  }

  releaseLoading = true;
  renderReleaseStatus('loading', '正在加载 releases / tags...');
  const parts = [
    { key: 'fork-releases', label: 'Fork Releases' },
    { key: 'fork-tags', label: 'Fork Tags' },
    ...(upstream ? [
      { key: 'up-releases', label: `上游 Releases（${upstream}）` },
      { key: 'up-tags', label: `上游 Tags（${upstream}）` }
    ] : [])
  ];
  releaseData = {
    fork: { releases: [], tags: [] },
    upstream: { releases: [], tags: [] }
  };
  try {
    parts.forEach((p) => releaseStep(`正在获取 ${p.label}...`, 'info'));
    // 4 段并发请求，谁先回来先记一条进度日志并刷新列表（总耗时≈最慢一段，而非各段之和）
    const tasks = parts.map(async (part) => {
      const qs = new URLSearchParams({ parts: part.key });
      if (upstream) qs.set('upstream', upstream);
      const chunk = await api(`/api/repos/${encodeRepo(name)}/releases-list?${qs}`);
      return { part, chunk };
    });
    for await (const { part, chunk } of tasks) {
      if (chunk.fork) {
        releaseData.fork.releases.push(...(chunk.fork.releases || []));
        releaseData.fork.tags.push(...(chunk.fork.tags || []));
      }
      if (chunk.upstream) {
        releaseData.upstream.releases.push(...(chunk.upstream.releases || []));
        releaseData.upstream.tags.push(...(chunk.upstream.tags || []));
      }
      const count = (chunk.fork ? chunk.fork.releases.length + chunk.fork.tags.length : 0)
        + (chunk.upstream ? chunk.upstream.releases.length + chunk.upstream.tags.length : 0);
      const src = chunk.source ? `（${pathLabel(chunk.source)}）` : '';
      releaseStep(`✓ 已获取 ${part.label}：${count} 条${src}`, 'success');
      renderReleaseList();
    }
    releaseCache.set(name, { data: releaseData, upstream });
    renderReleaseStatus('ok', '列表已加载');
  } catch (err) {
    releaseStep(`✗ 加载失败：${err.message}`, 'error');
    renderReleaseStatus('error', err.message);
  } finally {
    releaseLoading = false;
  }
}

async function openRelease(repo) {
  state.releaseRepo = repo;
  $('releaseRepo').textContent = repo;
  $('releasePrefix').value = state.settings.tagPrefix || 'pre-sync/';
  renderReleaseStatus('clear');
  clearSteps('releaseSteps', 'releaseStepList');
  $('releaseDialog').showModal();

  const cached = releaseCache.get(repo);
  if (cached) {
    releaseData = cached.data;
    renderReleaseList();
    releaseStep(`使用已缓存的列表（${repo}）`, 'info');
    return;
  }

  releaseData = null;
  $('releaseContent').innerHTML = '<p class="muted">加载中...</p>';
  // 仓库列表接口不返回 parent；用轻量 meta 接口补出上游，供 releases-list 使用
  try {
    const meta = await api(`/api/repos/${encodeRepo(repo)}/meta`);
    if (meta && meta.detectedUpstream) {
      if (!state.overview[repo]) state.overview[repo] = {};
      state.overview[repo].detectedUpstream = meta.detectedUpstream;
      const info = state.repos.find((r) => r.full_name === repo);
      if (info) info.parent = meta.detectedUpstream;
    }
  } catch (err) {
    releaseStep(`获取上游信息失败：${err.message}`, 'warn');
  }
  await loadReleaseData();
}

async function releaseDelete(items, label) {
  const name = releaseRepoInfo();
  if (!items.length) return;
  if (!confirm(`确定从 ${name} ${label} ${items.length} 项？此操作不可恢复。`)) return;
  renderReleaseStatus('loading', `正在删除 ${items.length} 项...`);
  releaseStep(`开始删除 ${items.length} 项（${label}）`, 'info');
  let ok = 0;
  let fail = 0;
  // 逐项调用后端，每完成一项实时打一条日志
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const display = `${item.kind === 'release' ? 'Release' : 'Tag'} ${item.name}`;
    releaseStep(`[${i + 1}/${items.length}] 正在删除 ${display}...`, 'info');
    try {
      const res = await api(`/api/repos/${encodeRepo(name)}/releases-delete`, {
        method: 'POST',
        body: JSON.stringify({ items: [item] })
      });
      const d = (res.deleted || []).length;
      if (d) {
        ok += d;
        const src = res.source ? `（${pathLabel(res.source)}）` : '';
        releaseStep(`✓ [${i + 1}/${items.length}] 已删除 ${display}${src}`, 'success');
      }
      (res.failed || []).forEach((f) => {
        fail += 1;
        releaseStep(`✗ [${i + 1}/${items.length}] 删除 ${display} 失败：${f.error}`, 'error');
      });
    } catch (err) {
      fail += 1;
      releaseStep(`✗ [${i + 1}/${items.length}] 删除 ${display} 失败：${err.message}`, 'error');
    }
  }
  releaseStep(`删除完成：成功 ${ok} 项，失败 ${fail} 项`, ok ? 'success' : 'error');
  renderReleaseStatus('ok', `删除完成：成功 ${ok} 项${fail ? `，失败 ${fail} 项` : ''}`);
  await loadReleaseData(true);
}

async function releaseDeleteSelected() {
  const items = [...document.querySelectorAll('.release-check:checked')]
    .filter((cb) => cb.dataset.kind === 'release' || cb.dataset.kind === 'tag')
    .map((cb) => ({ kind: cb.dataset.kind, name: cb.dataset.name }));
  if (!items.length) return;
  await releaseDelete(items, '删除选中的');
}

async function releaseDeleteAll() {
  if (!releaseData) return;
  const fork = releaseData.fork || { releases: [], tags: [] };
  const items = [
    ...(fork.releases || []).map((r) => ({ kind: 'release', name: r.tag })),
    ...(fork.tags || []).map((t) => ({ kind: 'tag', name: t.name }))
  ].filter((x) => x.name);
  if (!items.length) {
    renderReleaseStatus('ok', 'Fork 没有可删除的 Release / Tag');
    return;
  }
  await releaseDelete(items, '删除全部');
}

// 三种同步模式：missing=全部缺失项，latest=上游最新，selected=勾选的上游项
async function releaseSync(mode) {
  const name = releaseRepoInfo();
  const upstream = releaseUpstream();
  if (!upstream) {
    renderReleaseStatus('error', '未识别到上游仓库，无法同步');
    return;
  }
  if (!releaseData) return;
  const upReleases = (releaseData.upstream.releases || []).filter((r) => r.tag);
  const forkRelTags = new Set((releaseData.fork.releases || []).map((r) => r.tag));

  let releases = [];
  let tags = [];
  let desc = '';
  if (mode === 'missing') {
    releases = upReleases.map((r) => r.tag).filter((t) => !forkRelTags.has(t));
    desc = `同步缺失项（${releases.length} 个 Release）`;
  } else if (mode === 'latest') {
    const latest = upReleases[0];
    releases = latest ? [latest.tag] : [];
    desc = latest ? `同步最新 Release：${latest.tag}` : '上游没有 Release';
  } else {
    const picked = selectedSyncItems();
    const relSet = new Set(picked.releases);
    releases = picked.releases;
    tags = picked.tags.filter((t) => !relSet.has(t));
    desc = `同步选中项（${releases.length} 个 Release${tags.length ? ` + ${tags.length} 个单独 Tag` : ''}）`;
  }

  if (!releases.length && !tags.length) {
    // 没有新 release 可同步时，仍触发云端 workflow 补 assets
    await triggerCloudAssets(name, upstream, 'all');
    return;
  }
  if (!confirm(`将${desc}，从 ${upstream} 同步到 ${name}？Release 元数据本地快速创建，assets 交由云端 GitHub Actions 同步（不下载到本地）。`)) return;
  renderReleaseStatus('loading', `正在${desc}...`);
  releaseStep(`开始${desc}（${upstream} → ${name}）`, 'info');
  // 逐项创建元数据（不含 assets），每完成一项实时打日志
  const jobs = [
    ...releases.map((t) => ({ kind: 'release', name: t })),
    ...tags.map((t) => ({ kind: 'tag', name: t }))
  ];
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    const display = `${job.kind === 'release' ? 'Release' : 'Tag'} ${job.name}`;
    releaseStep(`[${i + 1}/${jobs.length}] 正在同步 ${display}...`, 'info');
    try {
      const res = await api(`/api/repos/${encodeRepo(name)}/releases-mirror`, {
        method: 'POST',
        body: JSON.stringify({
          upstream,
          releases: job.kind === 'release' ? [job.name] : [],
          tags: job.kind === 'tag' ? [job.name] : []
        })
      });
      const d = (res.mirrored || []).length;
      if (d) {
        ok += d;
        const src = res.source ? `（${pathLabel(res.source)}）` : '';
        releaseStep(`✓ [${i + 1}/${jobs.length}] 已同步元数据 ${display}${src}`, 'success');
      }
      (res.failed || []).forEach((f) => {
        fail += 1;
        releaseStep(`✗ [${i + 1}/${jobs.length}] 同步 ${display} 失败：${f.error}`, 'error');
      });
    } catch (err) {
      fail += 1;
      releaseStep(`✗ [${i + 1}/${jobs.length}] 同步 ${display} 失败：${err.message}`, 'error');
    }
  }
  releaseStep(`元数据同步完成：成功 ${ok} 项，失败 ${fail} 项`, ok ? 'success' : 'error');
  // 触发云端 workflow 补 assets（在 GitHub 服务器上下载+上传，不占本地带宽）
  await triggerCloudAssets(name, upstream, 'all');
  renderReleaseStatus('ok', `元数据成功 ${ok} 项${fail ? `，失败 ${fail} 项` : ''}；assets 交由云端同步`);
  await loadReleaseData(true);
}

// 触发云端 workflow 镜像 assets（GitHub Actions 在服务器端下载+上传）
async function triggerCloudAssets(name, upstream, releaseMode) {
  try {
    const cfg = configFor(name);
    const res = await api(`/api/repos/${encodeRepo(name)}/run`, {
      method: 'POST',
      body: JSON.stringify({ ...cfg, upstream, releaseMode, ref: cfg.branch })
    });
    if (res && res.skipped) {
      releaseStep(`⏭ 已有同步任务在运行中，跳过重复触发（${res.reason}）`, 'info');
    } else {
      releaseStep('✓ 已触发云端同步工作流，assets 将在 GitHub Actions 中同步（进度见仓库 Actions 页）', 'success');
    }
  } catch (err) {
    releaseStep(`⚠ 触发云端 assets 工作流失败：${err.message}（可到仓库 Actions 手动触发）`, 'warn');
  }
}

async function releaseCreateSnapshot() {
  const name = releaseRepoInfo();
  const prefix = $('releasePrefix').value.trim() || 'pre-sync/';
  const cfg = configFor(name);
  renderReleaseStatus('loading', '正在创建快照 tag...');
  releaseStep(`开始创建快照 tag：${prefix}...`, 'info');
  try {
    const res = await api(`/api/repos/${encodeRepo(name)}/releases-snapshot`, {
      method: 'POST',
      body: JSON.stringify({ prefix, branch: cfg.branch })
    });
    const src = res.source ? `（${pathLabel(res.source)}）` : '';
    releaseStep(`✓ 快照 tag 已创建：${res.tag}${src}`, 'success');
    renderReleaseStatus('ok', `快照 tag：${res.tag}`);
    await loadReleaseData();
  } catch (err) {
    releaseStep(`✗ 创建快照失败：${err.message}`, 'error');
    renderReleaseStatus('error', err.message);
  }
}

function bindReleaseActions() {
  const bind = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  bind('closeRelease', () => $('releaseDialog').close());
  bind('releaseRefresh', () => { renderReleaseStatus('clear'); loadReleaseData(true); });
  const allEl = $('releaseSelectAll');
  if (allEl) allEl.addEventListener('change', () => {
    document.querySelectorAll('.release-check').forEach((cb) => { cb.checked = allEl.checked; });
    updateReleaseDeleteButton();
  });
  bind('releaseDeleteSelected', releaseDeleteSelected);
  bind('releaseDeleteAll', releaseDeleteAll);
  bind('releaseSnapshot', releaseCreateSnapshot);
  bind('clearReleaseSteps', () => clearSteps('releaseSteps', 'releaseStepList'));
  // 同步下拉菜单
  const toggle = $('releaseSyncToggle');
  const menu = $('releaseSyncMenu');
  const closeMenu = () => {
    if (menu) menu.hidden = true;
    if (toggle) toggle.setAttribute('aria-expanded', 'false');
  };
  if (toggle && menu) {
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
      toggle.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
    });
    menu.querySelectorAll('[data-sync-mode]').forEach((item) => {
      item.addEventListener('click', () => {
        closeMenu();
        releaseSync(item.getAttribute('data-sync-mode'));
      });
    });
    document.addEventListener('click', (e) => {
      if (!menu.hidden && !e.target.closest('.release-dropdown')) closeMenu();
    });
  }
}

function renderRunsSection(runs, loading) {
  const head = `<div class="runs-head">
    <h3>最近运行 <span class="runs-count">(${runs.length})</span></h3>
    <div class="runs-actions">
      <label class="runs-select-all"><input type="checkbox" id="runsSelectAll"> 全选</label>
      <button id="runsDeleteSelected" type="button" class="danger" disabled>删除选中</button>
      <button id="runsDeleteAll" type="button" class="danger" ${runs.length ? '' : 'disabled'}>一键清除</button>
      <button id="runsRefresh" type="button">刷新</button>
    </div>
  </div>`;
  if (loading) {
    return head + '<div class="runs-scroll"><p class="muted loading-line"><span class="inline-spinner" aria-hidden="true"></span>正在加载全部运行记录…</p></div>';
  }
  if (!runs.length) {
    return head + '<div class="runs-scroll"><p class="muted">暂无运行记录</p></div>';
  }
  const rows = runs.map((run) => `
    <tr>
      <td class="runs-check"><input type="checkbox" class="run-check" value="${escapeHtml(run.id)}"></td>
      <td class="run-name"><strong>${escapeHtml(run.name || '-')}</strong><span class="run-title">${escapeHtml(run.display_title || '')}</span></td>
      <td>${escapeHtml(run.conclusion || run.status || '-')}</td>
      <td>${escapeHtml(run.created_at)}</td>
      <td><a class="repo-link" href="${escapeHtml(run.html_url)}" target="_blank" rel="noopener">查看</a></td>
    </tr>`).join('');
  return head + `<div class="runs-scroll">
    <table class="runs-table">
      <thead><tr><th scope="col"></th><th scope="col">工作流</th><th scope="col">结论</th><th scope="col">时间</th><th scope="col">链接</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function bindRunsActions() {
  const selectAll = $('runsSelectAll');
  const delSelected = $('runsDeleteSelected');
  const delAll = $('runsDeleteAll');
  const refresh = $('runsRefresh');
  const updateDelState = () => {
    const anyChecked = document.querySelectorAll('.run-check:checked').length > 0;
    if (delSelected) delSelected.disabled = !anyChecked;
  };
  if (selectAll) selectAll.addEventListener('change', () => {
    document.querySelectorAll('.run-check').forEach((cb) => { cb.checked = selectAll.checked; });
    updateDelState();
  });
  document.querySelectorAll('.run-check').forEach((cb) => cb.addEventListener('change', () => {
    const all = document.querySelectorAll('.run-check');
    const checked = document.querySelectorAll('.run-check:checked');
    if (selectAll) { selectAll.checked = all.length > 0 && checked.length === all.length; selectAll.indeterminate = checked.length > 0 && checked.length < all.length; }
    updateDelState();
  }));
  if (delSelected) delSelected.addEventListener('click', () => {
    const ids = Array.from(document.querySelectorAll('.run-check:checked')).map((cb) => cb.value);
    deleteRuns(ids);
  });
  if (delAll) delAll.addEventListener('click', () => {
    const ids = (state.detailRuns || []).map((r) => String(r.id));
    if (ids.length && confirm(`确定删除全部 ${ids.length} 条运行记录？此操作将从 GitHub 仓库真实删除，不可恢复。`)) deleteRuns(ids);
  });
  if (refresh) refresh.addEventListener('click', () => loadAllRuns(state.detailsRepo));
}

async function deleteRuns(ids) {
  if (!ids || !ids.length) return;
  const repo = state.detailsRepo;
  if (!repo) return;
  if (!confirm(`确定删除选中的 ${ids.length} 条运行记录？此操作将从 GitHub 仓库真实删除，不可恢复。`)) return;
  detailStep(`正在删除 ${ids.length} 条运行记录…`, 'info');
  try {
    const res = await api(`/api/repos/${encodeRepo(repo)}/runs-delete`, {
      method: 'POST',
      body: JSON.stringify({ ids })
    });
    const ok = (res.deleted || []).length;
    const fail = (res.failed || []).length;
    detailStep(`✓ 删除完成：成功 ${ok} 条${fail ? `，失败 ${fail} 条` : ''}`, fail ? 'warn' : 'success');
    log(`删除运行记录：${repo} 成功 ${ok} 条，失败 ${fail} 条`, fail ? 'warn' : 'success', repo);
    await loadAllRuns(repo, true);
  } catch (err) {
    detailStep(`✗ 删除失败：${err.message}`, 'error');
    log(`删除运行记录失败：${repo} - ${err.message}`, 'error', repo);
  }
}

// 加载全量运行记录并刷新详情的运行区域
async function loadAllRuns(repo, silent = false, updateCache = false) {
  if (!repo) return;
  if (!silent) detailStep('正在加载全部运行记录…', 'info');
  const cfg = configFor(repo);
  const qs = new URLSearchParams({ workflowPath: cfg.workflowPath });
  if (cfg.workflowId) qs.set('workflowId', cfg.workflowId);
  qs.set('all', '1');
  try {
    const res = await api(`/api/repos/${encodeRepo(repo)}/runs?${qs}`);
    state.detailRuns = res.runs || [];
    if (res.source && !silent) detailStep(`· 运行记录路径：${pathLabel(res.source)}`, 'info');
    // 同步进详情缓存（供下次打开复用）
    if (updateCache || detailCache.has(repo)) {
      const c = detailCache.get(repo) || {};
      c.runs = state.detailRuns;
      detailCache.set(repo, c);
    }
    // 只重绘运行区域，避免覆盖其它详情内容
    const section = $('detailRunsSection');
    if (section) {
      section.innerHTML = renderRunsSection(state.detailRuns, false);
      bindRunsActions();
    }
    if (!silent) detailStep(`✓ 已加载全部 ${state.detailRuns.length} 条运行记录`, 'success');
  } catch (err) {
    if (!silent) detailStep(`✗ 加载运行记录失败：${err.message}`, 'error');
  }
}

function linkError(el, shown) {
  const errorId = el.dataset.error;
  if (!errorId) return;
  const ids = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== errorId);
  if (shown) ids.push(errorId);
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
  else el.removeAttribute('aria-describedby');
}

function syncAria(el) {
  if (!el.matches?.('input, select, textarea')) return;
  let invalid = false;
  try {
    invalid = el.matches(':user-invalid');
  } catch (err) {
    invalid = el.dataset.touched === 'true' && !el.validity.valid;
  }
  el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
  linkError(el, invalid);
}

function bindValidation() {
  document.querySelectorAll('input[data-error]').forEach((el) => {
    el.setAttribute('aria-invalid', 'false');
    syncAria(el);
    el.addEventListener('blur', () => {
      el.dataset.touched = 'true';
      syncAria(el);
    });
    el.addEventListener('input', () => {
      if (el.getAttribute('aria-invalid') === 'true') syncAria(el);
    });
    el.addEventListener('invalid', () => syncAria(el));
  });
}

function bindDialogLightDismissFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (event, dialog) => {
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (event) => { pressedOutside = outside(event, dialog); });
    dialog.addEventListener('pointerup', (event) => {
      if (pressedOutside && outside(event, dialog)) dialog.close();
    });
  });
}

function bindEvents() {
  $('globalForm').addEventListener('submit', (event) => event.preventDefault());
  $('configForm').addEventListener('submit', (event) => event.preventDefault());
  $('refreshRepos').addEventListener('click', () => loadRepos({ button: $('refreshRepos') }));
  $('clearLog').addEventListener('click', () => { $('log').innerHTML = ''; });
  $('closeDetail').addEventListener('click', closeDetailDialog);
  const detailRefresh = $('detailRefresh');
  if (detailRefresh) detailRefresh.addEventListener('click', () => {
    if (state.detailsRepo) openDetail(state.detailsRepo, true);
  });
  bindReleaseActions();
  // Esc 触发 cancel：详情加载中阻止关闭（按钮禁用 + 此处拦截已足够锁定）
  $('detailDialog').addEventListener('cancel', (event) => {
    if (detailActive) event.preventDefault();
  });
  $('closeCheck').addEventListener('click', closeCheckDialog);
  // Esc 触发 cancel：检查中阻止关闭
  $('checkDialog').addEventListener('cancel', (event) => {
    if (checkActive) event.preventDefault();
  });
  // close 事件：检查中已由按钮禁用 + cancel 拦截锁住；正常关闭时递增 uiToken 使弹窗 DOM 失效
  $('checkDialog').addEventListener('close', () => {
    checkUiToken++;
  });
  $('clearCheckSteps').addEventListener('click', clearCheckSteps);
  $('closeSync').addEventListener('click', () => $('syncDialog').close());
  $('clearSyncSteps').addEventListener('click', () => clearSteps('syncSteps', 'syncStepList'));
  $('clearDetailSteps').addEventListener('click', () => clearSteps('detailSteps', 'detailStepList'));
  $('closeRepoLog').addEventListener('click', () => $('repoLogDialog').close());
  $('clearRepoLog').addEventListener('click', () => {
    const repo = state.repoLogRepo;
    if (!repo) return;
    state.repoLogs[repo] = [];
    renderRepoLog(repo);
  });
  const invalidateConfigMeta = () => { configMetaToken++; state.configRepo = null; };
  $('closeConfig').addEventListener('click', () => {
    invalidateConfigMeta(); // 让在途的自动识别回调失效，避免关闭瞬间写 DOM 卡顿
    $('configDialog').close();
  });
  // Esc / 点遮罩等原生关闭方式也走同一失效逻辑
  $('configDialog').addEventListener('close', invalidateConfigMeta);
  $('clearConfigSteps').addEventListener('click', clearConfigSteps);
  $('openBatch').addEventListener('click', () => $('batchDialog').showModal());
  $('closeBatch').addEventListener('click', () => $('batchDialog').close());
  $('closeAuth').addEventListener('click', () => $('authDialog').close());
  $('loginBtn').addEventListener('click', showLoginDialog);

  $('saveConfig').addEventListener('click', () => configAction('save'));
  $('configInstall').addEventListener('click', () => configAction('install'));
  $('configSecret').addEventListener('click', () => configAction('secret'));
  $('configSync').addEventListener('click', () => configAction('sync'));
  $('configAll').addEventListener('click', () => configAction('all'));
  $('configCancel').addEventListener('click', cancelConfig);
  $('configCancel').addEventListener('click', cancelConfig);

  $('selectAll').addEventListener('click', () => {
    const repos = getFilteredRepos();
    state.selected.clear();
    repos.forEach((repo) => state.selected.add(repo.full_name));
    renderRepos();
    const label = state.kindFilter === 'all' ? '' : `（${state.kindFilter === 'fork' ? 'Fork' : 'Original'}）`;
    announce(`已全选当前筛选${label}的 ${repos.length} 个仓库`);
  });
  $('clearSelection').addEventListener('click', () => {
    state.selected.clear();
    renderRepos();
  });

  $('checkSelected').addEventListener('click', batchCheck);
  $('batchCheck').addEventListener('click', batchCheck);
  $('batchSetSecret').addEventListener('click', batchSetSecret);
  $('batchInstall').addEventListener('click', batchInstall);
  $('batchSync').addEventListener('click', batchSync);
  $('batchAll').addEventListener('click', batchAll);

  $('repoBody').addEventListener('change', (event) => {
    const target = event.target;
    if (target && target.matches('input[type="checkbox"][data-repo]')) {
      const repo = target.getAttribute('data-repo');
      if (target.checked) state.selected.add(repo);
      else state.selected.delete(repo);
      $('repoSummary').textContent = `${state.repos.length} 个仓库，已选 ${state.selected.size} 个`;
      renderStats();
    }
  });

  $('kindFilter').addEventListener('change', (event) => {
    state.kindFilter = event.target.value;
    renderRepos();
    const label = state.kindFilter === 'all' ? 'All' : (state.kindFilter === 'fork' ? 'Fork' : 'Original');
    announce(`已按属性过滤：${label}`);
  });

  const sortSelect = $('sortSelect');
  if (sortSelect) {
    sortSelect.innerHTML = SORT_OPTIONS.map((opt) => `<option value="${opt.value}">${escapeHtml(opt.label)}</option>`).join('');
    sortSelect.addEventListener('change', () => {
      const [key, dir] = sortSelect.value.split(':');
      state.sort = { key, dir: dir === 'desc' ? 'desc' : 'asc' };
      saveSort();
      renderRepos();
      const opt = SORT_OPTIONS.find((o) => o.value === sortSelect.value);
      announce(`已排序：${opt ? opt.label : sortSelect.value}`);
    });
  }
  syncSortUI();

  $('repoBody').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const repo = button.getAttribute('data-repo');
    const action = button.getAttribute('data-action');
    try {
      if (action === 'check') {
        await runCheckFlow(repo);
      }
      if (action === 'config') openConfigDialog(repo);
      if (action === 'detail') await openDetail(repo);
      if (action === 'log') openRepoLog(repo);
      if (action === 'sync') await runSyncWithLog(repo);
      if (action === 'release') await openRelease(repo);
    } catch (err) {
      log(`${action} 失败：${repo} - ${err.message}`, 'error', repo);
    }
  });
}

async function init() {
  if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
    import('https://esm.sh/@microsoft/focusgroup-polyfill')
      .then((module) => { if (typeof module.polyfill === 'function') module.polyfill(); })
      .catch(() => { /* 标签仍可点击使用，仅键盘方向键导航降级 */ });
  }
  if (window.FM_DESKTOP) document.body.classList.add('fm-desktop');
  initTheme();
  ['cfgUpstream', 'repoUpstream'].forEach((id) => $(id).setAttribute('pattern', '[^\\s/]+/[^\\s/]+'));
  renderSettings();
  bindSettings();
  bindValidation();
  bindDialogLightDismissFallback();
  bindEvents();
  log('Fork Manager 启动', 'info');
  await loadSession();
  await loadStatus();
  await loadRepos({ silent: true });
}

init();
