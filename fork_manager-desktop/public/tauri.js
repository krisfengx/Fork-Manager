/* Tauri ↔ Web 适配层
 * 在 Tauri 桌面端里把原有 /api/* 调用映射到 Rust command；
 * 在普通浏览器里回退到 fetch（原 Node 服务）。
 */
(function () {
  const isTauri = typeof window !== 'undefined' &&
    (window.__TAURI_INTERNALS__ || window.__TAURI_IPC__);

  window.FM_DESKTOP = isTauri;

  if (!isTauri) return;

  // Tauri v2 内部 invoke（无需额外依赖）
  // Rust command 返回 Err(String) 时，invoke 会 reject 一个字符串而非 Error，
  // 统一包装成 Error，避免前端 err.message 为 undefined。
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args)
    .catch((err) => {
      if (err instanceof Error) throw err;
      throw new Error(typeof err === 'string' ? err : (err && err.message) || String(err));
    });

  // 桌面端外链（仓库名 / workflow run 等 target="_blank" 链接）在 webview 里
  // 点击不会打开系统浏览器，这里统一拦截并交给 Rust 用默认浏览器打开。
  function installExternalLinkHandler() {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target && event.target.closest && event.target.closest('a[href]');
      if (!anchor) return;
      const href = anchor.getAttribute('href') || '';
      // 只接管需要新窗口打开的 http(s) 外链；页内锚点与其它协议交给默认行为
      if (!/^https?:\/\//i.test(href)) return;
      const target = (anchor.getAttribute('target') || '').toLowerCase();
      if (target !== '_blank' && target !== '_new') return;
      event.preventDefault();
      invoke('cmd_open_url', { url: href }).catch(() => { /* 打开失败静默，避免打断操作 */ });
    }, true);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', installExternalLinkHandler, { once: true });
  } else {
    installExternalLinkHandler();
  }

  function parseBody(options) {
    if (!options || !options.body) return {};
    try {
      return typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    } catch (e) {
      return {};
    }
  }

  function parseQuery(url) {
    const q = {};
    const idx = url.indexOf('?');
    if (idx === -1) return q;
    new URLSearchParams(url.slice(idx + 1)).forEach((v, k) => { q[k] = v; });
    return q;
  }

  // 把前端 config 对象映射到 Rust SyncConfig（snake_case）
  function toRustConfig(cfg) {
    if (!cfg) return undefined;
    return {
      upstream: cfg.upstream || '',
      branch: cfg.branch || '',
      secret_name: cfg.secretName || 'SYNC_PAT',
      workflow_path: cfg.workflowPath || '.github/workflows/sync-upstream.yml',
      tag_prefix: cfg.tagPrefix === undefined ? 'pre-sync/' : cfg.tagPrefix,
      release_mode: cfg.releaseMode || 'all',
      mirror_release: cfg.mirrorRelease,
      workflow_id: cfg.workflowId || ''
    };
  }

  // 统一返回 { ok:true, ... }，与 Node 版一致
  window.fmInvoke = async function fmInvoke(url, options = {}) {
    const body = parseBody(options);
    const query = parseQuery(url);

    // 顶层接口
    if (url === '/api/status') return invoke('cmd_status');
    if (url === '/api/session') return invoke('cmd_session');
    if (url === '/api/token-login') return invoke('cmd_token_login', { pat: body.pat || '' });
    if (url === '/api/logout') return invoke('cmd_logout');
    if (url === '/api/config/begin') return invoke('cmd_config_begin');
    if (url === '/api/config/cancel') return invoke('cmd_config_cancel');
    if (url === '/api/repos' && !url.includes('/overview')) return invoke('cmd_list_repos');

    // 桌面端 OAuth：loopback 回调 + 系统浏览器
    if (url === '/api/copilot/login/start' && (options.method || 'GET').toUpperCase() === 'POST') {
      return invoke('cmd_oauth_start');
    }
    if (url === '/api/oauth/status') return invoke('cmd_oauth_status');
    if (url === '/api/oauth/open') return invoke('cmd_open_url', { url: body.url || '' });

    // 设备码登录在桌面端由 Rust loopback OAuth 取代
    if (url === '/api/device/start' || url === '/api/device/poll') {
      throw new Error('桌面端请使用“OAuth 授权”登录');
    }

    // /api/repos/{owner}/{repo}/{action}
    const m = url.match(/^\/api\/repos\/([^/?]+)\/([^/?]+)\/([^?]+)/);
    if (m) {
      const repo = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
      const action = m[3];
      switch (action) {
        case 'meta':
          return invoke('cmd_repo_meta', { args: { repo } });
        case 'overview':
          return invoke('cmd_overview', {
            args: {
              repo,
              workflow_path: query.workflowPath,
              secret_name: query.secretName
            }
          });
        case 'releases':
          return invoke('cmd_releases', {
            args: { repo, upstream: query.upstream || '' }
          });
        case 'releases-list':
          return invoke('cmd_releases_list', {
            args: { repo, upstream: query.upstream || '', parts: query.parts || '' }
          });
        case 'releases-delete':
          return invoke('cmd_releases_delete', {
            args: { repo, items: body.items || [] }
          });
        case 'releases-mirror':
          return invoke('cmd_releases_mirror', {
            args: { repo, upstream: body.upstream || '', releases: body.releases || [], tags: body.tags || [], }
          });
        case 'releases-snapshot':
          return invoke('cmd_releases_snapshot', {
            args: { repo, prefix: body.prefix || 'pre-sync/', branch: body.branch || '' }
          });
        case 'install-workflow':
          return invoke('cmd_install_workflow', {
            args: {
              repo,
              upstream: body.upstream || '',
              config: toRustConfig(body.config || body)
            }
          });
        case 'set-secret':
          return invoke('cmd_set_secret', {
            args: {
              repo,
              secret_name: body.secretName,
              pat: body.pat || ''
            }
          });
        case 'run':
          return invoke('cmd_run_sync', {
            args: {
              repo,
              upstream: body.upstream || '',
              config: toRustConfig(body),
              ref_name: body.ref
            }
          });
        case 'runs':
          return invoke('cmd_list_runs', {
            args: {
              repo,
              workflow_path: query.workflowPath,
              workflow_id: query.workflowId,
              all: query.all === '1'
            }
          });
        case 'runs-delete':
          return invoke('cmd_delete_runs', { args: { repo, ids: body.ids || [] } });
        case 'secrets':
          return invoke('cmd_list_secrets', { args: { repo } });
        default:
          throw new Error(`不支持的桌面端接口：${action}`);
      }
    }

    throw new Error(`不支持的桌面端接口：${url}`);
  };
})();
