(() => {
  const I18N = {
    en: {
      'nav.why': 'Why Topics',
      'nav.install': 'Quick Start',
      'nav.adapters': 'Adapters',
      'nav.plugins': 'Plugins',
      'nav.build': 'Build a Plugin',
      'nav.releases': 'Releases',
      'nav.security': 'Security',
      'hero.eyebrow': 'Open Source · Local-First · Node.js 24+',
      'hero.releaseNotes': 'Release Notes',
      'hero.title': 'No more stray chats. Just Topics.',
      'hero.subtitle': 'A local host where your agent CLIs collaborate around topics, artifacts, and pluggable workbenches.',
      'hero.ctaInstall': 'Get Started in 2 Minutes',
      'hero.ctaPlugins': 'Explore Official Plugins',
      'hero.meta': 'MIT Licensed · Runs on 127.0.0.1 · Plain files in ~/.hostlet/ · Zero vendor lock-in',
      'scene.dev': 'Software Dev',
      'scene.research': 'Artifact Annotation',
      'scene.travel': 'Travel Workbench',
      'demo.kicker': 'Walkthrough',
      'demo.title': 'Local Hostlet console · Sample data',
      'demo.desc': 'Switch between the animated walkthrough and full-resolution light or dark three-pane views with live Mermaid rendering.',
      'demo.tabGif': 'Walkthrough GIF',
      'demo.tabLight': 'Light Workbench',
      'demo.tabDark': 'Dark Workbench',
      'why.kicker': 'Philosophy',
      'why.title': 'Topics & artifacts sit in the center. Chat steps aside.',
      'why.desc': 'Most tools lock you into disposable chat histories or a single Git repository. Hostlet treats every topic as a durable workspace where multiple agent CLIs leave real files, reviews, and plans behind.',
      'why.c1Title': 'Durable Context & Works',
      'why.c1Body': 'Every topic owns its folder, summary, artifacts, built-in viewers (Markdown, Mermaid, PDF, Office, spreadsheets, media), and optional project directory references.',
      'why.c2Title': 'Use Every CLI You Already Pay For',
      'why.c2Body': 'Bring Claude Code, Codex, Gemini, Kimi, opencode, and any ACP client into one room. Let different model families build, blind-review, and hand off work seamlessly.',
      'why.c3Title': 'Small Core, Explicit Boundaries',
      'why.c3Body': 'A thin microkernel with one declarative operation surface (entry.op). Agent and member host operations go through explicit approval and signature gates, while trusted local plugins extend workflows cleanly.',
      'why.motto': 'Small core, explicit boundaries: plugins and agents only do what the host lets.',
      'why.mottoSub': 'Host + -let (lightweight microkernel) × Host + let (capability-gated contract)',
      'why.readDesign': 'Read Design Docs →',
      'install.kicker': 'Quick Start',
      'install.title': 'Running on your machine in two minutes.',
      'install.desc': 'Requires Node.js 24+ and npm. No cloud account, no Docker stack, no external database.',
      'install.tabSource': 'From Source',
      'install.tabAi': 'Ask Your AI CLI',
      'common.copy': 'Copy',
      'common.copied': 'Copied',
      'adapters.kicker': 'Built-in Adapters',
      'adapters.title': '6 agent adapters out of the box.',
      'adapters.desc': 'Sign in with your own CLI accounts or API keys locally. Hostlet routes mentions, tracks model capabilities, and handles turn recovery uniformly.',
      'plugins.kicker': 'Official Ecosystem · mindfn/Hostlet-plugins',
      'plugins.title': 'One microkernel. Pluggable worlds.',
      'plugins.desc': 'Domain workflows live outside the core as hot-reloadable external plugins. Browse the official catalog in Settings → Extensions, or enter a package name under Install from npm (for example @hostlet-plugins/adapter-echo).',
      'build.kicker': 'Co-Create & Extend',
      'build.title': 'Write a plugin in 5 minutes—or let your AI CLI build it.',
      'build.desc': 'A Hostlet plugin is just a folder with plugin.yaml, an entrypoint exporting start(ctx), optional declarative PDL views, and bundled Skills. Hot-reload while iterating.',
      'build.aiTitle': 'Let your AI CLI author contract-compliant plugins.',
      'build.aiSub': 'Grab the starter template and public plugin-authoring Skill from mindfn/Hostlet-plugins—point Claude Code or Codex at it and ship your own workbench in minutes.',
      'build.aiCta': 'Starter Template & Skill →',
      'rel.kicker': 'Releases & Changelog',
      'rel.title': 'Latest version & release notes.',
      'rel.desc': 'Published on npm and GitHub Releases via OIDC Trusted Publishing with byte-identical tarballs and SLSA provenance.',
      'rel.allGitHub': 'All GitHub Releases →',
      'rel.latestBadge': 'Latest',
      'rel.upgradeLabel': 'Upgrade via npm:',
      'rel.githubBtn': 'GitHub Release',
      'rel.npmBtn': 'npm Package',
      'rel.historyLabel': 'Previous releases',
      'rel.emptyDesc': 'Verified release metadata is currently unavailable. Browse published releases directly on GitHub Releases or npm.',
      'sec.kicker': 'Security & Control',
      'sec.title': 'Local-first, inspectable, and explicitly gated.',
      'sec.desc': 'No black-box cloud relay. You own every file on disk and approve every boundary-crossing action.',
      'sec.c1Title': 'Loopback + Origin Checks',
      'sec.c1Body': 'Binds to 127.0.0.1 with no external exposure by default. Every mutating /api/ call enforces the host\'s own Origin header.',
      'sec.c2Title': 'Approval & Signature Cards',
      'sec.c2Body': 'Sensitive host operations requested by members surface structured approval cards and cross-family signatures. External plugins run as trusted local Node.js code inside the host process—install only plugins you trust.',
      'sec.c3Title': 'Plain Files in ~/.hostlet/',
      'sec.c3Body': 'Topics, summaries, artifacts, and secrets live as plain files under ~/.hostlet/, while SQLite (hostlet.db) stores indexes, turns, read cursors, and delivery state—back up the full directory including hostlet.db.',
    },
    zh: {
      'nav.why': '为什么是主题',
      'nav.install': '快速上手',
      'nav.adapters': 'CLI 适配器',
      'nav.plugins': '外部插件',
      'nav.build': '写一个插件',
      'nav.releases': '更新日志',
      'nav.security': '安全边界',
      'hero.eyebrow': '开源 · 本地优先 · Node.js 24+',
      'hero.releaseNotes': '更新日志',
      'hero.title': '告别零散对话，一切归于主题。',
      'hero.subtitle': '把你已有的 Agent CLI 收进同一个本地宿主，围绕主题树、产物与可塑工作台协作。',
      'hero.ctaInstall': '2 分钟本地跑起来',
      'hero.ctaPlugins': '浏览官方外部插件',
      'hero.meta': 'MIT 开源 · 仅监听 127.0.0.1 · 纯文件存于 ~/.hostlet/ · 无厂商绑定',
      'scene.dev': '多模型协作开发',
      'scene.research': '产物选区批注',
      'scene.travel': '旅行地图工作台',
      'demo.kicker': '操作演示',
      'demo.title': '本机实机界面 · 示例数据',
      'demo.desc': '可一键切换动态演练 GIF，或查看带真实 Mermaid 流程图渲染的亮色 / 深色三栏高清截图。',
      'demo.tabGif': '动态演练 GIF',
      'demo.tabLight': '亮色三栏工作台',
      'demo.tabDark': '深色三栏工作台',
      'why.kicker': '设计理念',
      'why.title': '主题与产物坐中间，聊天退回协作组件。',
      'why.desc': '传统 AI 工具把你困在聊完就丢的对话框或单一代码仓里。Hostlet 以主题树为中心，让多个异构 CLI 围绕真实文件、复核与计划协同干活。',
      'why.c1Title': '可沉淀的主题与产物',
      'why.c1Body': '每个主题拥有独立目录、摘要、产物区、内置多格式查看器（Markdown/Mermaid/PDF/Office/表格/媒体）与可选项目目录引用。',
      'why.c2Title': '汇聚你已订阅的所有 CLI',
      'why.c2Body': '把 Claude Code、Codex、Gemini、Kimi、opencode 与通用 ACP 客户端放进同一主题，跨模型家族实现、盲审与交接。',
      'why.c3Title': 'Host + let：克制微核，明确边界',
      'why.c3Body': '保持极薄微核与单一声明接口（entry.op）。成员与 Agent 发起的宿主操作由审批卡与会签把关，外部插件作为受信任的本机代码按契约自由扩展。',
      'why.motto': '克制微核，明确边界：插件与 Agent 只做宿主明确允许的事。',
      'why.mottoSub': 'Host + -let（轻小微核）× Host + let（契约与授权边界）',
      'why.readDesign': '阅读架构设计文档 →',
      'install.kicker': '快速上手',
      'install.title': '两分钟在自己电脑上跑通。',
      'install.desc': '仅需 Node.js 24+ 与 npm。无需注册云账号、无需 Docker、无需外置数据库。',
      'install.tabSource': '源码启动',
      'install.tabAi': '让你的 AI 帮你装',
      'common.copy': '复制',
      'common.copied': '已复制',
      'adapters.kicker': '内置适配器',
      'adapters.title': '开箱支持 6 个 Agent CLI 适配器。',
      'adapters.desc': '复用你本机已登录的 CLI 账号或 API Key，统一处理点名路由、额度探测与回合恢复。',
      'plugins.kicker': '官方插件生态 · mindfn/Hostlet-plugins',
      'plugins.title': '一个微核，万物皆插件。',
      'plugins.desc': '垂类场景彻底外置为可热插拔外部插件，在「设置 → 扩展能力」即可浏览官方目录一键安装，或在「从 npm 安装」输入具体包名（例如 @hostlet-plugins/adapter-echo）。',
      'build.kicker': '社区共建',
      'build.title': '5 分钟写一个插件——或直接让你的 AI CLI 帮你写。',
      'build.desc': '一个外部插件只需 plugin.yaml、导出 start(ctx) 的入口、可选声明式 PDL 视图与随包 Skill，修改后热重载即生效。',
      'build.aiTitle': '把官方 Skill 喂给你的 Coding CLI，自动生成合规插件。',
      'build.aiSub': '从 mindfn/Hostlet-plugins 获取最小插件模板与公开版插件开发 Skill，让 Claude Code 或 Codex 按契约在几分钟内搭建专属工作台。',
      'build.aiCta': '获取起始模板与 Skill →',
      'rel.kicker': '版本动态与更新日志',
      'rel.title': '当前版本与 Release Notes。',
      'rel.desc': '通过 GitHub Actions OIDC 自动构建并同步发布至 npm 与 GitHub Releases，归档逐字节一致并附带 SLSA 来源证明。',
      'rel.allGitHub': '查看全部 GitHub Releases →',
      'rel.latestBadge': '最新版',
      'rel.upgradeLabel': '一键升级：',
      'rel.githubBtn': 'GitHub Release',
      'rel.npmBtn': 'npm 主包',
      'rel.historyLabel': '历史版本',
      'rel.emptyDesc': '暂未加载到已确认发布的版本列表，可直接前往 GitHub Releases 或 npm 查看公开发布记录。',
      'sec.kicker': '安全与控制边界',
      'sec.title': '本地优先、全程透明、显式授权。',
      'sec.desc': '无黑盒云端中转，所有数据留在你自己的磁盘里，越界操作均有显式闸门。',
      'sec.c1Title': '本机回环 + Origin 校验',
      'sec.c1Body': '默认仅监听 127.0.0.1，不暴露局域网或公网；所有写操作 /api/ 均强制校验宿主自身 Origin。',
      'sec.c2Title': '审批卡与跨系列会签',
      'sec.c2Body': '成员发起的高影响宿主操作经审批卡与跨系列会签把关；外部插件以受信任的本机 Node.js 代码运行在宿主进程内（并非沙箱），请仅安装可信插件。',
      'sec.c3Title': '~/.hostlet/ 明文文件与本地库',
      'sec.c3Body': '主题、摘要、产物与密钥以明文文件存于本地 ~/.hostlet/，SQLite（hostlet.db）同时保存索引、回合、已读游标与投递状态，备份时请保留整个数据目录含 hostlet.db。',
    }
  };

  const INSTALL = {
    'npm-unix': {
      code: `npm install -g hostlet && hostlet`,
      en: 'Requires Node.js 24+. Open http://127.0.0.1:4170 after starting. Run "hostlet doctor" anytime to verify.',
      zh: '需 Node.js 24+。启动后打开 http://127.0.0.1:4170，可随时运行 hostlet doctor 自检。'
    },
    'npm-win': {
      code: `npm.cmd install -g hostlet; if ($LASTEXITCODE -eq 0) { hostlet.cmd }`,
      en: 'Works in Windows PowerShell 5.1+ under the default execution policy. Verify anytime with "hostlet.cmd doctor".',
      zh: '兼容 Windows PowerShell 5.1 默认执行策略。启动后打开 http://127.0.0.1:4170，自检运行 hostlet.cmd doctor。'
    },
    'release-unix': {
      code: `curl -fsSL https://github.com/mindfn/hostlet/releases/latest/download/install.sh | sh && hostlet`,
      en: 'Downloads and installs the latest public GitHub Release over HTTPS without Git. Verify anytime with "hostlet doctor".',
      zh: '通过 HTTPS 直接拉取并安装最新公开 GitHub Release，无需 Git。自检运行 hostlet doctor。'
    },
    'release-win': {
      code: `irm https://github.com/mindfn/hostlet/releases/latest/download/install.ps1 | iex; if ($? -and $LASTEXITCODE -eq 0) { hostlet.cmd }`,
      en: 'Works in Windows PowerShell with no Git required. Persist custom ports in %USERPROFILE%\\.hostlet\\.env.',
      zh: '在 Windows PowerShell 中直接执行，无需 Git。自定义端口可写入 %USERPROFILE%\\.hostlet\\.env（HOSTLET_PORT=4180）。'
    },
    source: {
      code: `git clone https://github.com/mindfn/hostlet.git && cd hostlet && npm install && npm start`,
      en: 'Node.js 24+ runs Hostlet TypeScript source directly—no build step needed during local development.',
      zh: 'Node.js 24+ 直接运行 TypeScript 源码，本地开发无需预先编译。'
    },
    ai: {
      code: `Install Hostlet ("npm install -g hostlet", Node.js 24+ required),\nrun "hostlet doctor" to verify it starts cleanly, then start hostlet on http://127.0.0.1:4170.`,
      en: 'Paste this into Claude Code, Codex, Gemini, or any coding CLI you already use.',
      zh: '把上面这段提示词直接粘贴给本机已装的 Claude Code / Codex / Gemini 等 CLI 即可自动完成安装。'
    }
  };

  const ADAPTERS = [
    { id: 'claude', name: 'Claude Code', en: 'Local sign-in or Anthropic key. Tool streaming & quota probing.', zh: '本机登录或 Anthropic Key，支持工具流与额度探测。' },
    { id: 'codex', name: 'OpenAI Codex', en: 'Local sign-in or Responses key. Mid-turn steer/append & quota.', zh: '本机登录或 Responses Key，支持运行中插话与额度探测。' },
    { id: 'agy', name: 'Gemini (agy)', en: 'ACP session bridge with mid-turn supersede & quota tracking.', zh: 'ACP 接入，支持运行中接续覆盖与额度识别。' },
    { id: 'kimi', name: 'Kimi Code', en: 'Local sign-in or OpenAI/Anthropic key with quota & skills dir.', zh: '本机登录或 API Key，支持额度探测与 Skill 目录。' },
    { id: 'opencode', name: 'opencode', en: 'ACP bridge supporting multi-protocol custom provider keys.', zh: 'ACP 接入，支持多协议自定义模型密钥桥接。' },
    { id: 'acp', name: 'Generic ACP', en: 'Register any custom ACP-compatible agent CLI from Settings.', zh: '在设置中接入任意兼容 ACP 协议的外部 CLI。' },
  ];

  const PLUGINS = [
    { id: 'software-dev', tags: ['Dev', 'Review'], en: 'Cross-family code review, cryptographic signing gates, and fast-forward merge workflow.', zh: '跨模型系列代码盲审、签名门禁与主干快进合入工作流。' },
    { id: 'browser', tags: ['Playwright', 'Web'], en: 'Shared persistent Chromium pool with automatic per-topic tab isolation.', zh: '共享常驻无头浏览器池，按主题自动隔离标签页。' },
    { id: 'travel', tags: ['PDL', 'Maps'], en: 'Real maps, weather, 5-lane schedule board, and mobile navigation export.', zh: '接入真实地图与天气的结构化行程规划、5 泳道图与手机地图导出。' },
    { id: 'github', tags: ['PR', 'Issues'], en: 'Track repositories, PRs, and issues directly inside dedicated Hostlet topics.', zh: '在主题内集中跟踪 GitHub 仓库、PR 与 Issue 动态。' },
    { id: 'voice', tags: ['ASR', 'TTS'], en: 'Dictation with custom term glossary calibration and read-aloud synthesis.', zh: '麦克风语音转文字（带术语校准）与朗读输出。' },
    { id: 'memory-atlas', tags: ['Memory', 'Graph'], en: 'Cognitive graph memory engine with cross-topic recall and provenance.', zh: '认知图谱记忆引擎，支持跨主题多跳检索与出处回跳。' },
    { id: 'feishu', tags: ['IM Bridge'], en: 'Route Feishu direct chats into Hostlet topics and push updates back.', zh: '把飞书对话桥接到本地 Hostlet 主题并双向推送。' },
    { id: 'weixin', tags: ['IM Bridge'], en: 'Reply to WeChat chats or dispatch local agents remotely via WeChat.', zh: '通过微信远程指挥本机多 Agent 干活或同步回复。' },
    { id: 'remote-access', tags: ['PWA', 'Mobile'], en: 'Pair phones as a Home Screen PWA over a Cloudflare tunnel, trusted LAN, or your own HTTPS server.', zh: '通过 Cloudflare 隧道、可信局域网或自备 HTTPS 服务器扫码配对手机与主屏 PWA。' },
    { id: 'adapter-devin', tags: ['Adapter', 'ACP'], en: 'External Devin ACP adapter with mid-turn append, session resume, and quota probing.', zh: '外置 Devin ACP 适配器，支持运行中追加、会话续接与额度探测。' },
    { id: 'adapter-echo', tags: ['Adapter', 'Test'], en: 'Zero-model local Echo test adapter for instant trial and workflow regression testing.', zh: '外置零模型回声测试适配器，用于即刻试用与宿主流程验证。' },
    { id: 'computer-use', tags: ['macOS', 'Optional'], en: 'Inspect active macOS windows and run owner-approved keyboard/mouse actions locally.', zh: '可选 macOS 桌面插件，查看前台窗口并在机主逐批批准后执行键鼠操作。' },
  ];

  const qp = new URLSearchParams(window.location.search).get('lang');
  let lang = (qp === 'en' || qp === 'zh')
    ? qp
    : (navigator.language && navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en');
  let scene = 'dev';
  let installTab = 'npm-unix';
  let releaseData = null;
  let releaseStatus = 'loading';

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const inlineMd = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

  const pickLang = (obj, fallback = '') => {
    if (!obj) return fallback;
    if (typeof obj === 'string') return obj;
    return obj[lang] || obj.en || obj.zh || fallback;
  };

  const renderReleases = () => {
    const pill = document.getElementById('heroReleasePill');
    const latestBox = document.getElementById('releaseLatest');
    const historyBox = document.getElementById('releaseHistory');
    const list = Array.isArray(releaseData?.releases) ? releaseData.releases : [];
    const latest = list[0];
    if (pill && latest) {
      pill.textContent = `${latest.tag} · ${I18N[lang]['hero.releaseNotes']} →`;
      pill.hidden = false;
    } else if (pill) {
      pill.textContent = '';
      pill.hidden = true;
    }
    if (!latestBox || !historyBox) return;
    if (!latest) {
      if (releaseStatus === 'empty') {
        latestBox.innerHTML = `
          <article class="release-featured">
            <p class="release-summary">${esc(I18N[lang]['rel.emptyDesc'])}</p>
            <div class="release-links">
              <a class="btn btn-primary" href="https://github.com/mindfn/hostlet/releases" target="_blank" rel="noopener">${esc(I18N[lang]['rel.githubBtn'])}</a>
              <a class="btn" href="https://www.npmjs.com/package/hostlet" target="_blank" rel="noopener">${esc(I18N[lang]['rel.npmBtn'])}</a>
            </div>
          </article>`;
      } else {
        latestBox.innerHTML = '';
      }
      historyBox.innerHTML = '';
      return;
    }

    const upgradeCmd = 'npm install -g hostlet@latest';
    const items = Array.isArray(latest.highlights?.[lang])
      ? latest.highlights[lang]
      : (Array.isArray(latest.highlights?.en) ? latest.highlights.en : []);

    latestBox.innerHTML = `
      <article class="release-featured">
        <div class="release-top">
          <div>
            <div class="release-meta">
              <span class="release-tag">${esc(latest.tag)}</span>
              <span class="pill pill-ok">${esc(I18N[lang]['rel.latestBadge'])}</span>
              ${latest.date ? `<span class="release-date">${esc(latest.date)}</span>` : ''}
            </div>
            <h3>${esc(pickLang(latest.title, latest.tag))}</h3>
          </div>
          <div class="release-links">
            <a class="btn btn-primary" href="${esc(latest.url)}" target="_blank" rel="noopener">${esc(I18N[lang]['rel.githubBtn'])}</a>
            <a class="btn" href="${esc(latest.npmUrl || 'https://www.npmjs.com/package/hostlet')}" target="_blank" rel="noopener">${esc(I18N[lang]['rel.npmBtn'])}</a>
          </div>
        </div>
        <p class="release-summary">${inlineMd(pickLang(latest.summary))}</p>
        ${items.length ? `<ul class="release-list">${items.map((line) => `<li>${inlineMd(line)}</li>`).join('')}</ul>` : ''}
        <div class="release-upgrade">
          <div class="release-upgrade-cmd">
            <span>${esc(I18N[lang]['rel.upgradeLabel'])}</span>
            <code>${esc(upgradeCmd)}</code>
          </div>
          <button class="btn btn-ghost" type="button" id="copyUpgrade">${esc(I18N[lang]['common.copy'])}</button>
        </div>
      </article>`;

    const copyUpgrade = document.getElementById('copyUpgrade');
    if (copyUpgrade) {
      copyUpgrade.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(upgradeCmd);
          copyUpgrade.textContent = I18N[lang]['common.copied'];
          setTimeout(() => { copyUpgrade.textContent = I18N[lang]['common.copy']; }, 1500);
        } catch {}
      });
    }

    const previous = list.slice(1);
    if (!previous.length) {
      historyBox.innerHTML = '';
      return;
    }
    historyBox.innerHTML = `
      <div class="release-history" aria-label="${esc(I18N[lang]['rel.historyLabel'])}">
        ${previous.map((rel) => {
          const histItems = Array.isArray(rel.highlights?.[lang])
            ? rel.highlights[lang]
            : (Array.isArray(rel.highlights?.en) ? rel.highlights.en : []);
          return `
            <details class="release-hist-item">
              <summary>
                <span class="release-hist-left">
                  <span class="release-tag">${esc(rel.tag)}</span>
                  <span class="release-hist-title">${esc(pickLang(rel.title, rel.tag))}</span>
                </span>
                ${rel.date ? `<span class="release-date">${esc(rel.date)}</span>` : ''}
              </summary>
              <div class="release-hist-body">
                <p>${inlineMd(pickLang(rel.summary))}</p>
                ${histItems.length ? `<ul class="release-hist-list">${histItems.map((line) => `<li>${inlineMd(line)}</li>`).join('')}</ul>` : ''}
                <div class="release-links">
                  <a class="btn btn-ghost" href="${esc(rel.url)}" target="_blank" rel="noopener">${esc(I18N[lang]['rel.githubBtn'])} →</a>
                  <a class="btn btn-ghost" href="${esc(rel.npmUrl || 'https://www.npmjs.com/package/hostlet')}" target="_blank" rel="noopener">${esc(I18N[lang]['rel.npmBtn'])} →</a>
                </div>
              </div>
            </details>`;
        }).join('')}
      </div>`;
  };

  const renderScene = () => {
    const zh = lang === 'zh';
    const scenes = {
      dev: {
        tree: [
          { label: zh ? 'hostlet 开发' : 'hostlet-dev', active: false },
          { label: zh ? '↳ 跨平台适配层' : '↳ platform-layer', indent: true, active: false },
          { label: zh ? '↳ 公开与宣发筹备' : '↳ public-launch', indent: true, active: true },
          { label: zh ? '旅行规划' : 'travel-planning', active: false },
        ],
        workTitle: zh ? 'artifacts/rfc-public-install.md' : 'artifacts/rfc-public-install.md',
        workBadge: zh ? '已通过跨系列签名' : 'Cross-Family Signed',
        workBadgeCls: 'pill-ok',
        workHtml: `
          <div>${zh ? '将安装脚本从强依赖 gh CLI 升级为 <span class="mark-hl">直接 HTTPS 拉取公开 Release</span>，并在干净环境完成 19 项回归验证。' : 'Upgrade installers to <span class="mark-hl">fetch public GitHub Releases over HTTPS</span> with zero gh CLI requirement, verified across 19 isolated scenarios.'}</div>
          <div class="mini-board">
            <div class="mini-card"><strong>typecheck</strong><span>0 errors</span></div>
            <div class="mini-card"><strong>host + sdk</strong><span>1,157 passed</span></div>
            <div class="mini-card"><strong>npm pack</strong><span>0 secrets</span></div>
          </div>`,
        chatHtml: `
          <div class="msg">
            <div class="msg-meta"><span class="dot-c" style="background:var(--name-2)"></span>Vela · Codex</div>
            <div class="msg-text">${zh ? '已在隔离 worktree 提交 <code>a1b2c3d4</code>，19 项安装矩阵与隐私扫描全绿。@claude 请跨系列复核。' : 'Committed <code>a1b2c3d4</code> in isolated worktree. 19 installer matrix checks &amp; secret scan green. @claude ready for blind review.'}</div>
          </div>
          <div class="approval-card">
            <div class="approval-title">${zh ? '［跨系列复核签名 · 已通过］' : '[Cross-Family Review Gate · Signed]'}</div>
            <div style="color:var(--fg-muted);font-size:12px">${zh ? 'Clay (Anthropic) 已独立核验提交 3198fcf4 并签发合入凭据。' : 'Clay (Anthropic) verified commit 3198fcf4 and issued merge signature.'}</div>
            <div class="approval-actions"><span class="chip-btn chip-ok">${zh ? '快进合入 main' : 'Fast-Forward Merge'}</span><span class="chip-btn chip-muted">Diff</span></div>
          </div>`
      },
      research: {
        tree: [
          { label: zh ? 'LLM / Agent 研究' : 'agent-research', active: false },
          { label: zh ? '↳ 多跳检索论文拆解' : '↳ multi-hop-retrieval', indent: true, active: true },
          { label: zh ? '↳ 算子优化笔记' : '↳ kernel-notes', indent: true, active: false },
          { label: zh ? 'hostlet 开发' : 'hostlet-dev', active: false },
        ],
        workTitle: zh ? 'artifacts/检索机制拆解.md' : 'artifacts/retrieval-analysis.md',
        workBadge: zh ? '选区批注 #1' : 'Annotation #1',
        workBadgeCls: 'pill-accent',
        workHtml: `
          <div>${zh ? '相比全量向量召回，<span class="mark-hl">无向量图谱索引按标题与行号渐进注入</span>可把首轮上下文开销压缩 72%，且不丢失证据出处。' : 'Compared to dense vector lookup, <span class="mark-hl">progressive graph recall by title &amp; line anchor</span> cuts initial context overhead by 72% with exact citations.'}</div>
          <div class="mini-board">
            <div class="mini-card"><strong>${zh ? '出处锚点' : 'Provenance'}</strong><span>#L42–L58</span></div>
            <div class="mini-card"><strong>${zh ? '内置查看器' : 'Viewer'}</strong><span>MD · PDF · Mermaid</span></div>
            <div class="mini-card"><strong>${zh ? '记忆沉淀' : 'Memory'}</strong><span>Atlas Graph</span></div>
          </div>`,
        chatHtml: `
          <div class="msg">
            <div class="msg-meta"><span class="dot-c" style="background:var(--accent)"></span>You</div>
            <div class="msg-text">${zh ? '引用 <code>#1 渐进注入</code>：@pollux 对比下我们现有 memory-atlas 的检索链路，列一份可执行借鉴表。' : 'Ref <code>#1 progressive recall</code>: @pollux compare this against our memory-atlas pipeline and draft actionable takeaways.'}</div>
          </div>
          <div class="msg">
            <div class="msg-meta"><span class="dot-c" style="background:var(--name-1)"></span>Pollux · Gemini</div>
            <div class="msg-text">${zh ? '已定位原文 #L42–L58，3 条可落地改进已写入产物并登记到规划看板。' : 'Anchored to #L42–L58. Wrote 3 concrete takeaways into the artifact and linked them to the Plans board.'}</div>
          </div>`
      },
      travel: {
        tree: [
          { label: zh ? '旅行规划' : 'travel-planning', active: false },
          { label: zh ? '↳ 元旦三天 · 华山' : '↳ new-year-huashan', indent: true, active: false },
          { label: zh ? '↳ 国庆 11 天 · 北疆摩旅' : '↳ autumn-xinjiang-ride', indent: true, active: true },
          { label: zh ? 'hostlet 开发' : 'hostlet-dev', active: false },
        ],
        workTitle: zh ? 'travel 插件 · 5 泳道行程工作台' : 'travel plugin · 5-Lane Itinerary Board',
        workBadge: zh ? 'PDL 外部插件视图' : 'PDL Plugin View',
        workBadgeCls: 'pill-accent',
        workHtml: `
          <div>${zh ? '由 <code>travel</code> 外部插件渲染：接入真实地图算路与 Open-Meteo 气象，自动导出 <span class="mark-hl">手机地图专属路线与 KML/GPX</span>。' : 'Rendered by the external <code>travel</code> plugin: real map routing, live weather forecasts, and one-click <span class="mark-hl">mobile map &amp; KML/GPX export</span>.'}</div>
          <div class="mini-board">
            <div class="mini-card"><strong>Day 1 · 310 km</strong><span>${zh ? '晴 14°C · 独库北段' : 'Clear 14°C · Duku Pass'}</span></div>
            <div class="mini-card"><strong>Day 2 · 245 km</strong><span>${zh ? '多云 11°C · 赛里木湖' : 'Cloudy 11°C · Sayram Lake'}</span></div>
            <div class="mini-card"><strong>${zh ? '手机导航' : 'Mobile Map'}</strong><span>KML / GPX Ready</span></div>
          </div>`,
        chatHtml: `
          <div class="msg">
            <div class="msg-meta"><span class="dot-c" style="background:var(--name-3)"></span>Pollux · travel skill</div>
            <div class="msg-text">${zh ? '已按真实路况重算 Day 3 翻山口时间，避开午后降温窗口，泳道图与手机地图链接已同步更新。' : 'Recalculated Day 3 mountain pass window using live routing &amp; weather; updated the schedule board and mobile map links.'}</div>
          </div>
          <div class="approval-card">
            <div class="approval-title">${zh ? '［选项卡 · 备选路线］' : '[Choice Card · Route Option]'}</div>
            <div style="color:var(--fg-muted);font-size:12px">${zh ? '保留北疆大环线，还是切换 G318 备选方案对比？' : 'Lock in Northern Xinjiang loop or switch to G318 comparison?'}</div>
            <div class="approval-actions"><span class="chip-btn chip-ok">${zh ? '确认方案 A' : 'Choose Plan A'}</span><span class="chip-btn chip-muted">${zh ? '对比方案 B' : 'Compare B'}</span></div>
          </div>`
      }
    };
    const s = scenes[scene];
    document.getElementById('consolePreview').innerHTML = `
      <aside class="pane-tree">
        <div class="pane-label">${zh ? '主题树' : 'Topics'}</div>
        ${s.tree.map(t => `<div class="tree-item ${t.indent ? 'indent' : ''} ${t.active ? 'active' : ''}">${t.label}</div>`).join('')}
      </aside>
      <div class="pane-work">
        <div class="work-head">
          <div class="work-title">${s.workTitle}</div>
          <span class="pill ${s.workBadgeCls}">${s.workBadge}</span>
        </div>
        <div class="work-body">${s.workHtml}</div>
      </div>
      <div class="pane-chat">
        <div class="pane-label" style="padding:0">${zh ? '多成员协作' : 'Topic Channel'}</div>
        ${s.chatHtml}
      </div>`;
  };

  const renderInstall = () => {
    const item = INSTALL[installTab];
    document.getElementById('installCode').textContent = item.code;
    document.getElementById('installNote').textContent = item[lang];
  };

  const renderGrids = () => {
    document.getElementById('adaptersGrid').innerHTML = ADAPTERS.map(a => `
      <article class="card adapter-card">
        <div class="adapter-top"><span class="adapter-name">${a.name}</span><span class="adapter-id">${a.id}</span></div>
        <p>${a[lang]}</p>
      </article>`).join('');
    document.getElementById('pluginsGrid').innerHTML = PLUGINS.map(p => `
      <article class="card plugin-card">
        <div>
          <div class="adapter-top"><span class="adapter-name">${p.id}</span></div>
          <p>${p[lang]}</p>
        </div>
        <div class="plugin-tags">${p.tags.map(t => `<span class="pill">${t}</span>`).join('')}</div>
      </article>`).join('');
  };

  const applyI18n = () => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach(el => {
      const val = I18N[lang][el.dataset.i18n];
      if (val) el.textContent = val;
    });
    document.getElementById('langToggle').textContent = lang === 'zh' ? 'EN' : '中文';
    renderScene();
    renderInstall();
    renderGrids();
    renderReleases();
  };

  document.getElementById('langToggle').addEventListener('click', () => {
    lang = lang === 'en' ? 'zh' : 'en';
    applyI18n();
  });

  const setTheme = (mode) => {
    document.documentElement.dataset.theme = mode;
    document.getElementById('themeToggle').textContent = mode === 'dark' ? '☀' : '☾';
  };
  setTheme(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.getElementById('themeToggle').addEventListener('click', () => {
    setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  document.querySelectorAll('.scene-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      scene = btn.dataset.scene;
      document.querySelectorAll('.scene-tab').forEach(b => b.classList.toggle('active', b === btn));
      renderScene();
    });
  });

  const DEMO_SRC = {
    gif: './assets/demo/hostlet-demo.gif',
    light: './assets/demo/workbench-light.png',
    dark: './assets/demo/workbench-dark.png'
  };
  document.querySelectorAll('.demo-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.demo;
      const img = document.getElementById('demoMedia');
      if (img && DEMO_SRC[key]) img.src = DEMO_SRC[key];
      document.querySelectorAll('.demo-tab').forEach(b => b.classList.toggle('active', b === btn));
    });
  });

  document.querySelectorAll('.install-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      installTab = btn.dataset.install;
      document.querySelectorAll('.install-tab').forEach(b => b.classList.toggle('active', b === btn));
      renderInstall();
    });
  });

  document.getElementById('copyInstall').addEventListener('click', async () => {
    const btn = document.getElementById('copyInstall');
    try {
      await navigator.clipboard.writeText(INSTALL[installTab].code);
      btn.textContent = I18N[lang]['common.copied'];
      setTimeout(() => { btn.textContent = I18N[lang]['common.copy']; }, 1500);
    } catch {}
  });

  applyI18n();

  fetch('./releases.json')
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (data && Array.isArray(data.releases) && data.releases.length > 0) {
        releaseData = data;
        releaseStatus = 'ready';
      } else {
        releaseData = { latest: null, releases: [] };
        releaseStatus = 'empty';
      }
      renderReleases();
    })
    .catch(() => {
      releaseData = { latest: null, releases: [] };
      releaseStatus = 'empty';
      renderReleases();
    });
})();
