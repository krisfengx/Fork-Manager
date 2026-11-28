/* Fork Manager · 轻量中英文切换
 * 以中文原文为 key；英文模式下对文本节点与属性做「长句优先」的片段替换。
 * 原文保存在节点上，切回中文可无损还原；动态节点由 MutationObserver 处理。 */
(function () {
  'use strict';

  var LANG_KEY = 'forkManagerLang';
  var RAW_TEXT = '__fmRawText';
  var RAW_ATTR = '__fmRawAttr';
  var ATTRS = ['placeholder', 'title', 'aria-label'];
  var RAW_TITLE = null;

  // 中文 -> 英文。较长条目优先匹配，保证复合句先按整体翻译。
  var DICT = {
    /* ---- 顶栏 / 页面标题 ---- */
    '跳到主内容': 'Skip to main content',
    '正在检查 GitHub CLI...': 'Checking GitHub CLI...',
    'GitHub 登录': 'Sign in with GitHub',
    '刷新仓库': 'Refresh repos',
    'Fork 同步控制台': 'Fork Sync Console',
    '集中管理 fork 的上游同步、workflow、Release 镜像与 Actions 密钥。':
      'Centrally manage upstream sync, workflows, Release mirroring and Actions secrets for your forks.',
    '仓库': 'Repos',
    '已选': 'Selected',
    '缺失 Release': 'Missing releases',

    /* ---- 全局默认值 ---- */
    '全局默认值': 'Global defaults',
    '默认上游仓库': 'Default upstream repo',
    '默认分支': 'Default branch',
    'Secret 名': 'Secret name',
    'Workflow 路径': 'Workflow path',
    '快照 tag 前缀': 'Snapshot tag prefix',
    'Release 同步': 'Release sync',
    '同步全部缺失 Release': 'Sync all missing releases',
    '仅同步最新 Release': 'Sync latest release only',
    '不同步 Release': 'Do not sync releases',
    '格式 owner/repo；留空则自动使用所选 fork 的父仓库': 'Format owner/repo; leave blank to auto-detect the fork parent',
    '格式 owner/repo；可留空，安装时自动识别 fork 父仓库': 'Format owner/repo; leave blank to auto-detect the fork parent on install',
    '留空表示不为所有仓库预设；可在每个仓库的“配置”里单独填写。': 'Leave blank to avoid presetting for all repos; set it per repo in "Configure".',
    '请输入 owner/repo 格式，或留空。': 'Enter owner/repo format, or leave blank.',
    '请输入 owner/repo 格式。': 'Enter owner/repo format.',
    '关闭': 'Close',
    '概览': 'Overview',
    '仓库排序方式': 'Repository sort order',
    '按属性过滤仓库': 'Filter repositories by type',
    '在 GitHub 上打开项目仓库（新窗口）': 'Open the project repo on GitHub (new window)',
    '查看 GPL-3.0 许可证（新窗口）': 'View the GPL-3.0 license (new window)',
    '关闭批量操作弹窗': 'Close batch operations dialog',
    '关闭项目日志弹窗': 'Close repo log dialog',
    '关闭检查结果弹窗': 'Close check result dialog',
    '关闭登录说明弹窗': 'Close sign-in dialog',
    '关闭配置弹窗': 'Close configuration dialog',
    '关闭详情弹窗': 'Close details dialog',
    '刷新详情': 'Refresh details',
    '使用已缓存的详情数据（': 'Using cached details (',
    '正在重新加载详情：': 'Reloading details: ',
    '正在加载详情：': 'Loading details: ',
    '数据获取路径：': 'Data source: ',
    'Release 数据路径：': 'Release data source: ',
    '运行记录路径：': 'Run records source: ',
    'curl 直连': 'curl direct',
    'gh CLI': 'gh CLI',
    'curl / gh': 'curl / gh',
    '关闭同步弹窗': 'Close sync dialog',
    '留空则使用批量操作区的 PAT': 'Leave blank to use the PAT from the batch area',
    '终止正在进行的配置': 'Stop the running configuration',
    '切换明暗主题': 'Toggle light / dark theme',

    /* ---- 仓库表 ---- */
    '属性': 'Type',
    '排序': 'Sort',
    '清空选择': 'Clear selection',
    '检查选中': 'Check selected',
    '批量操作 / 日志': 'Batch / Logs',
    '仓库列表及同步状态': 'Repository list and sync status',
    '选择': 'Select',
    '最近运行': 'Last run',
    '操作': 'Actions',
    '正在加载仓库...': 'Loading repositories...',
    '当前过滤条件下没有仓库': 'No repositories match this filter',
    '没有找到仓库': 'No repositories found',
    '私有': 'Private',
    '未检查': 'Not checked',
    '无记录': 'No records',
    '待检查': 'Pending check',
    '未设上游': 'No upstream set',
    '已安装': 'Installed',
    '未安装': 'Not installed',
    '已设置': 'Configured',
    '未设置': 'Not configured',
    '已同步': 'Synced',
    '检查': 'Check',
    '日志': 'Log',
    '配置': 'Configure',
    '详情': 'Details',
    '同步': 'Sync',

    /* ---- 批量操作弹窗 ---- */
    '批量操作与日志': 'Batch operations & logs',
    '批量操作': 'Batch',
    '对勾选的仓库按顺序执行，避免 API 限流。': 'Run on selected repositories in order to avoid API rate limits.',
    'PAT（仅本次使用，不会保存）': 'PAT (used once, never saved)',
    '获取 PAT ↗': 'Get PAT ↗',
    '创建 fine-grained PAT': 'Create a fine-grained PAT',
    'fine-grained PAT，需要 Contents 与 Workflows 写权限': 'Fine-grained PAT with Contents and Workflows write access',
    '粘贴 PAT': 'Paste PAT',
    '批量检查': 'Batch check',
    '批量设置密钥': 'Batch set secrets',
    '批量安装': 'Batch install',
    '批量同步': 'Batch sync',
    '一键配置并同步': 'Configure & sync all',
    '总日志': 'Main log',
    '清空': 'Clear',

    /* ---- 项目日志 / 检查结果弹窗 ---- */
    '项目日志': 'Repo log',
    '只显示该项目的操作记录。': 'Shows only this repository\'s activity.',
    '检查结果': 'Check result',
    '执行日志（实时）': 'Execution log (live)',

    /* ---- 认证弹窗 ---- */
    '添加 GitHub 账号': 'Add GitHub account',
    '选择一种方式登录，完成后自动回到这里。': 'Choose a sign-in method; you will return here when done.',
    'OAuth 授权': 'OAuth',
    'Token / JSON': 'Token / JSON',
    '本地导入': 'Local import',
    '点击下方按钮，在浏览器中完成 GitHub 授权。': 'Use the button below to complete GitHub authorization in your browser.',
    '在浏览器中打开': 'Open in browser',
    '等待授权完成...': 'Waiting for authorization...',
    '完成授权后，此窗口将自动更新。': 'This window updates automatically after authorization.',
    '复制': 'Copy',
    '正在准备授权信息...': 'Preparing authorization...',
    '粘贴 GitHub Personal Access Token，验证通过即登录。': 'Paste a GitHub Personal Access Token; a valid token signs you in.',
    '使用 PAT 登录': 'Sign in with PAT',
    '正在验证 PAT...': 'Verifying PAT...',
    '选择包含 token 的 JSON 或文本文件，导入后自动登录。': 'Choose a JSON or text file containing a token to sign in.',
    '选择文件': 'Choose file',
    '请选择文件': 'Choose file',
    '未选择文件': 'No file chosen',
    '导入并登录': 'Import & sign in',
    '正在读取文件...': 'Reading file...',
    '正在获取登录码...': 'Getting sign-in code...',
    '授权有效期：': 'Authorization valid for: ',
    '轮询间隔：': 'Polling interval: ',
    '或 ghp': ' or ghp',
    '创建页': 'creation page',
    '添加 GitHub 账号方式': 'Add GitHub account',
    '请在 GitHub 页面输入上方代码完成授权。': 'Enter the code above on GitHub to finish authorization.',
    '浏览器未授予剪贴板权限，请手动复制选中的链接。': 'Clipboard permission not granted; please copy the selected link manually.',

    /* ---- 单仓库配置弹窗 ---- */
    '单仓库配置': 'Repo configuration',
    '上游仓库': 'Upstream repo',
    '分支': 'Branch',
    '保存配置': 'Save config',
    '安装/更新': 'Install / Update',
    '设置密钥': 'Set secret',
    '取消配置': 'Cancel config',
    '保存配置只存参数，不存 PAT。执行“设置密钥”或“一键配置”时才会使用上面的 PAT。':
      'Saving stores settings only, not the PAT. The PAT above is used only when you run "Set secret" or "Configure & sync".',

    /* ---- 详情 / 对比 ---- */
    '仓库详情': 'Repo details',
    '同步进度': 'Sync progress',
    '查看完整详情': 'View full details',
    '最新提交': 'Latest commit',
    '完整信息、快照和运行历史请在': 'Full info, snapshots and run history are in ',
    '中查看。': '.',
    '缺失示例：': 'Missing examples: ',
    '未对比': 'Not compared',
    '未识别': 'Not detected',
    '自动识别（fork 父仓库）': 'Auto-detect (fork parent)',
    '未识别到上游': 'Upstream not detected',
    '未配置上游，无法对比': 'No upstream configured, cannot compare',
    '数（fork / 上游）': ' (fork / upstream)',
    'Release 数（fork / 上游）': 'Releases (fork / upstream)',
    '上游）': ' upstream)',

    /* ---- 运行记录 ---- */
    '全选': 'Select all',
    '删除选中': 'Delete selected',
    '一键清除': 'Clear all',
    '暂无运行记录': 'No run records',
    '条运行记录': ' run records',
    '确定删除选中的': 'Delete selected ',
    '确定删除全部': 'Delete all ',
    '删除运行记录：': 'Deleting run records: ',
    '删除完成：成功': 'Delete finished: succeeded ',
    '正在删除': 'Deleting ',
    '删除失败：': 'Delete failed: ',
    '加载运行记录失败：': 'Failed to load run records: ',
    '刷新中...': 'Refreshing...',
    '已加载全部': 'Loaded all ',
    '条运行记录？此操作将从 GitHub 仓库真实删除，不可恢复。': ' run records? This permanently deletes them from the GitHub repo and cannot be undone.',

    /* ---- 通用状态 / 提示 ---- */
    '正在加载...': 'Loading...',
    '暂无该项目的日志': 'No logs for this repo yet',
    '未知账号': 'Unknown account',
    '当前使用本机 gh CLI：': 'Using local gh CLI: ',
    '已登录：': 'Signed in as: ',
    '已连接：': 'Connected: ',
    '未就绪：': 'Not ready: ',
    '请先选择仓库': 'Please select repositories first',
    '请先填写 PAT': 'Please enter a PAT',
    '请填写 PAT': 'Please enter a PAT',
    '一键配置需要填写 PAT': 'Configure-all requires a PAT',
    '文件里没有找到 token': 'No token found in the file',
    '请先选择文件': 'Please choose a file',
    '登录失败：': 'Sign-in failed: ',
    '登录准备失败：': 'Sign-in setup failed: ',
    '登录结束': 'Sign-in finished',
    '设备码登录失败：': 'Device code sign-in failed: ',
    '会话读取失败：': 'Session read failed: ',
    '本地导入登录失败：': 'Local import sign-in failed: ',
    '正在识别上游仓库…': 'Detecting upstream repo...',
    '正在加载全部运行记录…': 'Loading all run records...',
    '正在读取仓库概览...': 'Reading repo overview...',
    '正在执行': 'Running',
    '使用已缓存的概览数据': 'Using cached overview data',
    '概览读取完成': 'Overview loaded',
    '详情加载完成': 'Details loaded',
    '详情加载失败：': 'Failed to load details: ',
    '开始加载详情：': 'Loading details: ',
    '开始检查：': 'Starting check: ',
    '开始同步：': 'Starting sync: ',
    '开始一键配置：': 'Starting one-click setup: ',
    '检查完成：': 'Check complete: ',
    '✓ 检查完成': '✓ Check complete',
    '检查完成，': 'Check complete, ',
    '检查失败：': 'Check failed: ',
    '状态检查失败：': 'Status check failed: ',
    '同步失败：': 'Sync failed: ',
    '刷新仓库失败：': 'Failed to refresh repos: ',
    '加载仓库失败：': 'Failed to load repos: ',
    '已触发同步：': 'Sync triggered: ',
    '正在触发同步工作流...': 'Triggering sync workflow...',
    '正在准备同步参数并保存到本地...': 'Preparing sync settings and saving locally...',
    '同步工作流已触发（在 GitHub Actions 后台运行）': 'Sync workflow triggered (running in GitHub Actions)',
    '可到该仓库 Actions 页面查看实际同步进度': 'Check the repo\'s Actions page for actual progress',
    '正在安装/更新 workflow 文件...': 'Installing/updating workflow file...',
    '已安装/更新 workflow：': 'Installed/updated workflow: ',
    '文件已写入': 'File written',
    '已设置 secret': 'Secret set',
    '一键配置完成：': 'One-click setup complete: ',
    '一键配置并同步全部完成': 'One-click setup & sync fully complete',
    '参数已保存到浏览器本地': 'Settings saved to this browser',
    '配置已保存到浏览器本地': 'Configuration saved to this browser',
    '对比完成': 'Compare complete',
    '对比失败：': 'Compare failed: ',
    '正在对比 Release（上游': 'Comparing releases (upstream ',
    '收到取消请求，正在终止后台命令…': 'Cancel requested, terminating background command...',
    '正在取消后台命令…': 'Cancelling background command...',
    '配置已取消，后台命令已终止': 'Configuration cancelled, background command terminated',
    '配置已取消': 'Configuration cancelled',
    '已取消': 'Cancelled',
    '已复制': 'Copied',
    '已保存': 'Saved',

    /* ---- 批量日志（整句优先，片段兜底）---- */
    '已全选当前筛选的': 'Selected all filtered',
    '已按属性过滤：': 'Filtered by type: ',
    '个，失败': ', failed ',
    '个仓库': ' repos',
    '，共 ': ', ',
    '个': '',

    /* ---- 批量日志整句（动态拼接，整句优先命中）---- */
    '▶ 开始检查，共 ': '▶ Started check, ',
    '▶ 开始设置密钥，共 ': '▶ Started setting secrets, ',
    '▶ 开始安装 workflow，共 ': '▶ Started installing workflow, ',
    '▶ 开始触发同步，共 ': '▶ Started triggering sync, ',
    '▶ 开始一键配置并同步，共 ': '▶ Started one-click setup, ',
    ' 个仓库': ' repos',
    '开始处理：': 'Processing: ',
    '✓ 已检查：': '✓ Checked: ',
    '✓ 已设置密钥：': '✓ Secrets set: ',
    '✓ 已安装 workflow：': '✓ Workflow installed: ',
    '✓ 已触发同步：': '✓ Sync triggered: ',
    '✓ 已一键配置并同步：': '✓ Configured & synced: ',
    '设置密钥失败：': 'Set secrets failed: ',
    '安装 workflow失败：': 'Install workflow failed: ',
    '触发同步失败：': 'Trigger sync failed: ',
    '一键配置并同步失败：': 'One-click setup failed: ',
    '■ 检查全部完成：成功 ': '■ Check fully completed: succeeded ',
    '■ 设置密钥全部完成：成功 ': '■ Set secrets fully completed: succeeded ',
    '■ 安装 workflow全部完成：成功 ': '■ Install workflow fully completed: succeeded ',
    '■ 触发同步全部完成：成功 ': '■ Trigger sync fully completed: succeeded ',
    '■ 一键配置并同步全部完成：成功 ': '■ One-click setup fully completed: succeeded ',
    '■ 检查结束：成功 ': '■ Check finished: succeeded ',
    '■ 设置密钥结束：成功 ': '■ Set secrets finished: succeeded ',
    '■ 安装 workflow结束：成功 ': '■ Install workflow finished: succeeded ',
    '■ 触发同步结束：成功 ': '■ Trigger sync finished: succeeded ',
    '■ 一键配置并同步结束：成功 ': '■ One-click setup finished: succeeded ',
    'PAT 输入已清空（仅本次使用，不会保存）': 'PAT field cleared (used once, never saved)',
    '已设置 secret ': 'Secret set: ',
    '正在写入 secret': 'Writing secret',
    '：': ': ',
    '，': ', ',
    '。': '.',
    '（': '(',
    '）': ')',

    /* ---- 排序下拉选项（整句，长于「排序」「名称」等短词优先命中）---- */
    '默认排序': 'Default order',
    '名称 A → Z': 'Name A → Z',
    '名称 Z → A': 'Name Z → A',
    '类型：Fork 优先': 'Type: Fork first',
    '类型：原创优先': 'Type: Original first',
    '最近更新': 'Recently updated',
    'Release 缺失最少': 'Fewest missing releases',
    'Release 缺失最多': 'Most missing releases',
    'Workflow 已安装优先': 'Workflow installed first',
    'Secret 已设置优先': 'Secret configured first',

    /* ---- 详情 / 运行记录表头与按钮 ---- */
    '上游': 'Upstream',
    '工作流': 'Workflow',
    '结论': 'Conclusion',
    '时间': 'Time',
    '链接': 'Link',
    '查看': 'View',
    '已刷新 ': 'Refreshed ',
    '刷新': 'Refresh',
    '，缺 ': ', missing ',
    '缺 ': 'missing ',
    '、': ', ',
    '同步已触发，正在 GitHub Actions 后台运行': 'Sync triggered, running in GitHub Actions',
    'Fork Manager 启动': 'Fork Manager started',

    /* ---- Releases / Tags 管理 ---- */
    'Releases / Tags 管理': 'Releases / Tags manager',
    '关闭 Releases 弹窗': 'Close releases dialog',
    '刷新列表': 'Refresh list',
    '一键删除全部': 'Delete all',
    '同步 Release': 'Sync releases',
    '同步缺失项': 'Sync missing',
    '同步最新': 'Sync latest',
    '同步选中项': 'Sync selected',
    '同步缺失项（': 'Syncing missing (',
    '同步最新 Release：': 'Syncing latest release: ',
    '同步选中项（': 'Syncing selected (',
    ' 个 Release）': ' releases)',
    ' 个单独 Tag）': ' standalone tags)',
    '，assets ': ', assets ',
    ' 个': '',
    '名称': 'Name',
    '正式版': 'Stable',
    '全部': 'All',
    '筛选版本类型': 'Filter release type',
    '当前筛选无匹配项': 'No match for current filter',
    '预发布版': 'Pre-release',
    '删除全部': 'delete all',
    '删除选中的': 'delete selected',
    'Fork 没有可删除的 Release / Tag': 'No releases/tags to delete in fork',
    '镜像缺失 Release': 'Mirror missing releases',
    '创建快照 tag': 'Create snapshot tag',
    '快照前缀 pre-sync/': 'Snapshot prefix pre-sync/',
    'Fork Releases': 'Fork releases',
    '上游 Releases': 'Upstream releases',
    'Fork Tags': 'Fork tags',
    '上游 Tags': 'Upstream tags',
    '无': 'None',
    'assets': 'assets',
    'draft': 'draft',
    'pre': 'pre',
    '正在读取 releases / tags...': 'Reading releases / tags...',
    '获取上游信息失败：': 'Failed to get upstream info: ',
    '正在读取 releases / tags（含上游 ': 'Reading releases / tags (including upstream ',
    '，仓库较多时可能需要一分钟）...': ', may take a minute for large repos)...',
    '正在读取 releases / tags（未识别到上游，仅列出 fork）...': 'Reading releases / tags (no upstream detected, fork only)...',
    '列表已加载': 'List loaded',
    '正在加载 releases / tags...': 'Loading releases / tags...',
    '使用已缓存的列表（': 'Using cached list (',
    '正在获取 ': 'Fetching ',
    '已获取 ': 'Fetched ',
    ' 条': ' items',
    '未识别到上游仓库，无法镜像': 'No upstream detected, cannot mirror',
    '没有缺失的 Release，无需镜像': 'No missing releases, nothing to mirror',
    '请先在上方勾选要同步的上游 Release / Tag': 'Select upstream releases/tags above first',
    '未识别到上游仓库，无法同步': 'No upstream detected, cannot sync',
    '正在同步 ': 'Syncing ',
    '正在删除 ': 'Deleting ',
    '已删除 ': 'Deleted ',
    '已同步 ': 'Synced ',
    '开始同步 ': 'Starting sync of ',
    '同步完成：成功 ': 'Sync finished: succeeded ',
    ' 项': ' items',
    ' 个 Release': ' releases',
    ' 个单独 Tag': ' standalone tags',
    '将选中的 ': 'Sync ',
    ' 从 ': ' from ',
    ' 同步到 ': ' to ',
    '？': '?',
    '操作不可恢复': 'cannot be undone',
    '开始删除': 'Deleting ',
    '开始创建快照 tag': 'Creating snapshot tag ',
    '快照 tag 已创建': 'Snapshot tag created: ',
    '加载中...': 'Loading...',
    '项': ' items',

    /* ---- 相关链接卡片（本项目）---- */
    '相关链接': 'Related links',
    '项目仓库': 'Project repo',
    'GPL-3.0 许可证': 'GPL-3.0 license'
  };

  var ENTRIES = Object.keys(DICT)
    .sort(function (a, b) { return b.length - a.length; })
    .map(function (k) { return [k, DICT[k]]; });

  function translate(text) {
    if (lang !== 'en' || !text) return text;
    var out = text;
    for (var i = 0; i < ENTRIES.length; i++) {
      if (out.indexOf(ENTRIES[i][0]) !== -1) {
        out = out.split(ENTRIES[i][0]).join(ENTRIES[i][1]);
      }
    }
    return out;
  }

  function translateNode(node) {
    if (node.nodeType === 3) {
      if (node.parentElement && node.parentElement.closest('[data-lang-toggle]')) return;
      if (node[RAW_TEXT] === undefined) node[RAW_TEXT] = node.nodeValue;
      var next = translate(node[RAW_TEXT]);
      if (node.nodeValue !== next) node.nodeValue = next;
    } else if (node.nodeType === 1) {
      if (node.closest && node.closest('[data-lang-toggle]')) return;
      if (!node[RAW_ATTR]) node[RAW_ATTR] = {};
      for (var i = 0; i < ATTRS.length; i++) {
        var a = ATTRS[i];
        if (node.hasAttribute(a)) {
          if (node[RAW_ATTR][a] === undefined) node[RAW_ATTR][a] = node.getAttribute(a);
          var v = translate(node[RAW_ATTR][a]);
          if (node.getAttribute(a) !== v) node.setAttribute(a, v);
        }
      }
    }
  }

  function walk(root) {
    if (!root) return;
    translateNode(root);
    var it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    var n;
    while ((n = it.nextNode())) translateNode(n);
  }

  function applyAll() {
    walk(document.body);
    if (RAW_TITLE === null) RAW_TITLE = document.title;
    document.title = translate(RAW_TITLE);
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    updateToggleLabels();
  }

  function updateToggleLabels() {
    var btns = document.querySelectorAll('[data-lang-toggle]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].textContent = lang === 'en' ? '中' : 'EN';
      btns[i].setAttribute('title', lang === 'en' ? 'Switch to Chinese' : 'Switch to English');
      btns[i].setAttribute('aria-label', lang === 'en' ? 'Switch to Chinese' : 'Switch to English');
    }
  }

  function setLang(next) {
    lang = next;
    try { localStorage.setItem(LANG_KEY, lang); } catch (e) {}
    applyAll();
  }

  var stored = null;
  try { stored = localStorage.getItem(LANG_KEY); } catch (e) {}
  var lang = stored === 'en' || stored === 'zh' ? stored : 'zh';

  function init() {
    applyAll();
    document.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('[data-lang-toggle]');
      if (btn) setLang(lang === 'en' ? 'zh' : 'en');
    });
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (r.type === 'childList') {
          for (var j = 0; j < r.addedNodes.length; j++) walk(r.addedNodes[j]);
        } else if (r.type === 'characterData') {
          translateNode(r.target);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.FMI18n = { t: translate, apply: walk, setLang: setLang, getLang: function () { return lang; } };
})();
