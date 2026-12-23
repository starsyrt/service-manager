'use strict';

const STATUS_TEXT = {
  running: '运行中',
  starting: '启动中',
  stopping: '停止中',
  stopped: '已停止',
  error: '异常退出',
  external: '外部运行',
};

/** 不同状态下可用的操作 */
const ACTIONS = {
  stopped: [
    ['start', '启动', 'primary'],
    ['log', '日志', 'ghost'],
  ],
  error: [
    ['start', '启动', 'primary'],
    ['log', '日志', 'ghost'],
  ],
  starting: [
    ['stop', '停止', 'danger'],
    ['log', '日志', 'ghost'],
  ],
  stopping: [['log', '日志', 'ghost']],
  running: [
    ['restart', '重启', 'ghost'],
    ['stop', '停止', 'danger'],
    ['log', '日志', 'ghost'],
    ['debug', '调试', 'ghost'],
    ['open', '打开', 'ghost'],
  ],
  external: [
    ['restart', '重启', 'ghost'],
    ['stop', '停止', 'danger'],
    ['log', '日志', 'ghost'],
    ['debug', '调试', 'ghost'],
    ['open', '打开', 'ghost'],
  ],
};

/** 分组固定顺序：后端在前（启动慢、看的次数多），其他自定义分组排最后 */
const GROUP_ORDER = ['后端服务', '前端应用', '脚本 / 服务', '其他项目'];

const state = {
  services: [],
  infra: [],
  timer: null,
  busy: new Set(),
  query: '',
  filter: 'all',
  collapsed: new Set(loadCollapsed()),
  mountedSig: '',
  fav: new Set(loadArr('sm.fav')),
  recent: loadArr('sm.recent'),
  pick: loadMap('sm.profile'), // 服务 id -> 下次启动用哪个档位
  jdkPick: loadMap('sm.jdk'), // 服务 id -> 下次启动用哪个 JDK 版本（""/"8"/"17"）
  jdks: [], // 本机探测到的 JDK 列表
  globalJava: null, // 全局 JAVA_HOME
  nodePick: loadMap('sm.node'), // 服务 id -> 下次启动用哪个 Node 版本（""=系统默认）
  nodes: [], // nvm 里已装的 Node 版本
  nvmRoot: null,
  springPick: loadMap('sm.spring'), // 服务 id -> 下次启动用哪个 Spring Boot 环境（""=不指定，走项目默认）
  scenes: [], // 工作台场景（来自 scenes.json）
};

/** 哪些服务值得显示 JDK 下拉：Java 技术栈 / mvn、java、gradle 命令 */
function isJavaService(s) {
  const text = `${s.stack || ''} ${s.command || ''} ${(s.profiles || []).map((p) => p.command || '').join(' ')}`.toLowerCase();
  return /java|maven|mvn|gradle|spring|tomcat|\.jar\b/.test(text);
}

/** 前端项目：按分组或技术栈/命令判断（Node 版本下拉只对它们显示） */
function isFrontendService(s) {
  if (s.group === '前端应用') return true;
  const text = `${s.stack || ''} ${s.command || ''}`.toLowerCase();
  return /node|npm|pnpm|yarn|vite|webpack|vue|react|angular|next\.|\bts\b/.test(text);
}

/** 该项目「应该」用哪个 Node：手选 > overrides > 声明/推断推荐 > 空(系统默认) */
function wantNode(s) {
  const picked = state.nodePick.get(s.id);
  if (picked) return picked;
  if (s.node) return String(s.node);
  const decl = s.nodeDecl;
  if (decl && decl.recommend && decl.recommend.version) return decl.recommend.version;
  return '';
}
const cardRefs = new Map();

function loadArr(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function saveArr(key, arr) {
  try {
    localStorage.setItem(key, JSON.stringify(arr));
  } catch {
    /* 隐私模式下写不了，忽略 */
  }
}

function loadMap(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? new Map(Object.entries(v)) : new Map();
  } catch {
    return new Map();
  }
}

function saveMap(key, map) {
  try {
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(map)));
  } catch {
    /* 隐私模式下写不了，忽略 */
  }
}

const isFav = (id) => state.fav.has(id);

/** 收藏 / 最近用过：查找面板空输入时先给这些，等于「常用项目」 */
function touchRecent(id) {
  state.recent = [id, ...state.recent.filter((x) => x !== id)].slice(0, 8);
  saveArr('sm.recent', state.recent);
}

function toggleFav(id) {
  const svc = state.services.find((s) => s.id === id);
  if (state.fav.has(id)) {
    state.fav.delete(id);
    toast(`已取消收藏${svc ? ` ${svc.name}` : ''}`);
  } else {
    state.fav.add(id);
    toast(`已收藏${svc ? ` ${svc.name}` : ''}（查找面板里会排在前面）`, 'ok');
  }
  saveArr('sm.fav', [...state.fav]);
  const ref = cardRefs.get(id);
  if (ref && ref.star) {
    ref.star.classList.toggle('on', isFav(id));
    ref.star.setAttribute('aria-pressed', String(isFav(id)));
  }
}

function loadCollapsed() {
  try {
    const raw = JSON.parse(localStorage.getItem('sm.collapsed') || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveCollapsed() {
  try {
    localStorage.setItem('sm.collapsed', JSON.stringify([...state.collapsed]));
  } catch {
    /* 隐私模式下写不了，忽略 */
  }
}

/** 当前筛选/搜索命中的服务；全部启动、全部打包、渲染都只认这一份 */
function visibleServices() {
  const q = state.query.trim().toLowerCase();
  return state.services.filter((s) => {
    if (state.filter === 'running' && !['running', 'starting', 'stopping', 'external'].includes(s.status)) return false;
    if (state.filter === 'buildable' && !(s.build && s.build.supported)) return false;
    if (state.filter === 'dirty' && !(s.hub && s.hub.dirty > 0)) return false;
    if (!q) return true;
    return [s.name, s.desc, s.stack, s.dir, s.hub && s.hub.branch].filter(Boolean).join(' ').toLowerCase().includes(q);
  });
}

const $ = (sel) => document.querySelector(sel);
const groupsEl = $('#groups');

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function fmtUptime(ms) {
  if (ms == null || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

/** 卡片里那一行打包状态的文案 */
function buildText(s) {
  const b = s.build || {};
  if (!b.supported) return '未配置打包命令';
  switch (b.status) {
    case 'queued':
      return `排队中${b.queueAhead > 0 ? `（前面还有 ${b.queueAhead} 个）` : ''}`;
    case 'running':
      return `打包中 ${fmtUptime(b.durationMs)}`;
    case 'success': {
      const a = (b.artifacts || [])[0];
      if (!a) return `已打包 ${fmtUptime(b.durationMs)}（未匹配到产物）`;
      const extra = b.artifacts.length > 1 ? ` +${b.artifacts.length - 1}` : '';
      // 卡片是概览层：只给结论（耗时 + 体积），完整产物名走 tooltip
      return `已打包 ${fmtUptime(b.durationMs)} · ${fmtSize(a.size)}${extra}`;
    }
    case 'failed':
      return `打包失败${b.exitCode != null ? `（exit ${b.exitCode}）` : ''}`;
    default:
      return '未打包';
  }
}

function buildTitle(s) {
  const b = s.build || {};
  if (!b.supported || !b.command) return '';
  const lines = [`命令：${b.command}`];
  if (b.profile) lines.push(`配置：${b.profile} —— ${b.profileNote || ''}`);
  if (b.template) lines.push(`生产配置模板：${b.template}（部署注入，不随包分发）`);
  if (s.deploy) lines.push(`上线启动：${s.deploy.start}`);
  if (b.status === 'failed' && b.error) lines.push(`失败原因：${b.error}`);
  if (b.artifacts && b.artifacts.length) {
    lines.push('产物：');
    for (const a of b.artifacts) lines.push(`  ${a.path}  (${fmtSize(a.size)})`);
  }
  return lines.join('\n');
}

function toast(message, type) {
  const el = document.createElement('div');
  el.className = `toast${type === 'ok' ? ' ok' : type === 'err' ? ' err' : ''}`;
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .2s';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

async function api(path, method = 'GET', body) {
  const opt = { method };
  if (body !== undefined) {
    opt.headers = { 'content-type': 'application/json' };
    opt.body = JSON.stringify(body);
  }
  const res = await fetch(path, opt);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, message: text || `HTTP ${res.status}` };
  }
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

function cardTemplate(s) {
  return `
    <div class="card-head">
      <div class="card-title">
        <h3>${s.name}</h3>
        <p>${s.desc || ''}</p>
      </div>
      <span class="pill"><i class="dot"></i><em class="pill-text"></em></span>
      <button class="star js-star" type="button" title="收藏（查找面板里排前面）" aria-pressed="false">★</button>
    </div>
    <div class="meta-grid">
      <div class="meta-item"><span>端口</span><b class="js-port">${s.port || '—'}</b></div>
      <div class="meta-item"><span>进程</span><b class="js-pid">—</b></div>
      <div class="meta-item"><span>运行时长</span><b class="js-up">—</b></div>
    </div>
    <div class="diag" hidden>
      <div class="diag-head"><span class="diag-tag">启动失败诊断</span><span class="js-diagwhen"></span></div>
      <b class="diag-title js-diagtitle"></b>
      <p class="diag-detail js-diagdetail"></p>
      <div class="diag-actions">
        <button class="btn tiny primary js-diagfix" data-act="diag-fix" hidden></button>
        <button class="btn tiny ghost" data-act="log">查看日志</button>
      </div>
    </div>
    <div class="profile-row js-prow" hidden>
      <span class="profile-label">启动档位</span>
      <select class="js-profile" aria-label="选择启动档位"></select>
      <span class="profile-tip js-ptip"></span>
    </div>
    <div class="profile-row js-jdkrow" hidden>
      <span class="profile-label js-jdklabel">JDK</span>
      <select class="js-jdk" aria-label="选择 JDK 版本"></select>
      <span class="profile-tip js-jdktip"></span>
    </div>
    <div class="profile-row js-noderow" hidden>
      <span class="profile-label js-nodelabel">Node</span>
      <select class="js-node" aria-label="选择 Node 版本"></select>
      <span class="profile-tip js-nodetip"></span>
    </div>
    <div class="profile-row js-springrow" hidden>
      <span class="profile-label js-springlabel">环境</span>
      <select class="js-spring" aria-label="选择 Spring Boot 环境"></select>
      <span class="profile-tip js-springtip"></span>
    </div>
    <div class="build-row" data-bstate="idle">
      <i class="bdot"></i>
      <span class="build-tag" hidden></span>
      <span class="build-text">未打包</span>
      <button class="btn ghost" data-act="build">打包</button>
    </div>
    <div class="card-foot">
      <span class="stack">${s.stack || ''}</span>
      <span class="git-tag js-git" hidden></span>
      <div class="btns js-btns"></div>
    </div>`;
}

/** 正在跑的服务，运行中 / 启动中的那几套状态都算「活着」 */
const LIVE_STATUS = ['running', 'starting', 'stopping', 'external'];

/** 只有这三类能真的一键修；装依赖、改代码这类只给人话建议 */
const FIXABLE_KINDS = ['switchNode', 'switchJdk', 'killPort'];
function diagFixable(d) {
  return Boolean(d && d.fix && FIXABLE_KINDS.includes(d.fix.kind));
}

/**
 * 卡片下拉该显示哪一套档位：
 *   跑着 → 显示真在跑的那套（不许下拉撒谎）
 *   停着 → 上次手动选的 > 上次跑过的 > 配置里的 defaultProfile > 第一套
 */
function wantProfile(s) {
  const profs = s.profiles || [];
  if (!profs.length) return null;
  const has = (n) => Boolean(n) && profs.some((p) => p.name === n);
  // 手动选过就尊重它 —— 运行中改选另一套，语义是「重启时切过去」
  const picked = state.pick.get(s.id);
  if (has(picked)) return picked;
  if (has(s.activeProfile)) return s.activeProfile;
  if (has(s.defaultProfile)) return s.defaultProfile;
  return profs[0].name;
}

/** 启动 / 重启时真正发给后端的档位名；没有多档位的项目返回 null（走原命令） */
function activePick(s) {
  const profs = s.profiles || [];
  if (!profs.length) return null;
  const picked = state.pick.get(s.id);
  if (picked && profs.some((p) => p.name === picked)) return picked;
  return wantProfile(s);
}

/** 排序权重：运行中最前，其次收藏，然后按名字；数值小的排前面 */
function viewWeight(s) {
  const live = ['running', 'starting', 'external'].includes(s.status) ? 0 : 10;
  return live + (isFav(s.id) ? 0 : 1);
}

function sortForView(list) {
  return list
    .slice()
    .sort((a, b) => viewWeight(a) - viewWeight(b) || String(a.name).localeCompare(String(b.name), 'zh-CN'));
}

function mountCards() {
  const filtered = visibleServices();
  const list = sortForView(filtered);
  state.mountedSig = filtered.map((s) => s.id).join('|');

  const groups = [...new Set(list.map((s) => s.group))].sort((a, b) => {
    const ia = GROUP_ORDER.indexOf(a);
    const ib = GROUP_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b, 'zh-CN');
  });

  const hasStored = localStorage.getItem('sm.collapsed') !== null;
  // 搜索/筛选时全部展开：命中了却藏在折叠组里等于没找到
  const filtering = state.filter !== 'all' || Boolean(state.query.trim());
  groupsEl.innerHTML = '';
  cardRefs.clear();

  for (const g of groups) {
    const items = list.filter((s) => s.group === g);
    const section = document.createElement('section');
    section.className = 'group';
    section.dataset.group = g;
    // 第一次打开（没有本地记忆）时：有运行中服务的组展开；都没运行时展开第一组，
    // 否则 180 多个项目全折叠，页面看着像空的
    const hasLive = items.some((s) => ['running', 'starting', 'external'].includes(s.status));
    const defaultOpen = filtering || hasLive || g === groups[0];
    if (hasStored && !filtering ? state.collapsed.has(g) : !defaultOpen) section.classList.add('collapsed');
    section.innerHTML =
      `<div class="group-head"><button class="group-toggle" type="button" aria-label="展开/折叠">` +
      `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3l5 5-5 5" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
      `</button><h2>${g}</h2><span class="js-count"></span></div><div class="cards"></div>`;
    const cardsEl = section.querySelector('.cards');

    for (const s of items) {
      const card = document.createElement('article');
      card.className = 'card';
      card.dataset.id = s.id;
      card.innerHTML = cardTemplate(s);
      cardsEl.appendChild(card);
      cardRefs.set(s.id, {
        root: card,
        pill: card.querySelector('.pill'),
        pillText: card.querySelector('.pill-text'),
        port: card.querySelector('.js-port'),
        pid: card.querySelector('.js-pid'),
        up: card.querySelector('.js-up'),
        diag: card.querySelector('.diag'),
        diagTitle: card.querySelector('.js-diagtitle'),
        diagDetail: card.querySelector('.js-diagdetail'),
        diagWhen: card.querySelector('.js-diagwhen'),
        diagFix: card.querySelector('.js-diagfix'),
        btns: card.querySelector('.js-btns'),
        buildRow: card.querySelector('.build-row'),
        buildText: card.querySelector('.build-text'),
        buildTag: card.querySelector('.build-tag'),
        buildBtn: card.querySelector('button[data-act="build"]'),
        git: card.querySelector('.js-git'),
        star: card.querySelector('.js-star'),
        prow: card.querySelector('.js-prow'),
        plabel: card.querySelector('.profile-label'),
        profile: card.querySelector('.js-profile'),
        ptip: card.querySelector('.js-ptip'),
        jdkrow: card.querySelector('.js-jdkrow'),
        jdklabel: card.querySelector('.js-jdklabel'),
        jdk: card.querySelector('.js-jdk'),
        jdktip: card.querySelector('.js-jdktip'),
        noderow: card.querySelector('.js-noderow'),
        nodelabel: card.querySelector('.js-nodelabel'),
        node: card.querySelector('.js-node'),
        nodetip: card.querySelector('.js-nodetip'),
        springrow: card.querySelector('.js-springrow'),
        springlabel: card.querySelector('.js-springlabel'),
        spring: card.querySelector('.js-spring'),
        springtip: card.querySelector('.js-springtip'),
        profileSig: '',
        jdkSig: '',
        nodeSig: '',
        springSig: '',
        actionKey: '',
      });
    }
    groupsEl.appendChild(section);
  }

  // 折叠按钮文案跟着实际状态走
  const anyOpen = [...groupsEl.querySelectorAll('.group')].some((s) => !s.classList.contains('collapsed'));
  $('#btnToggleGroups').textContent = anyOpen ? '折叠全部' : '展开全部';
}

function updateCard(s, ref) {
  ref.root.dataset.status = s.status;
  ref.pill.className = `pill ${s.status}`;
  ref.pillText.textContent = STATUS_TEXT[s.status] || s.status;

  // 台账项目的端口是启动后从日志里认出来的，卡片要跟着变
  if (ref.port) {
    ref.port.textContent = s.port ? String(s.port) : '—';
    ref.port.classList.toggle('dim', !s.port);
    ref.port.title = s.port
      ? s.portFrom === 'log'
        ? '端口从启动日志识别'
        : s.portFrom === 'cache'
          ? '上次识别到的端口（已缓存）'
          : s.portFrom === 'override'
            ? 'services.json 里指定的端口'
            : '端口来自台账'
      : '端口未识别：启动一次后管理器会从日志里认出来';
  }

  // 启动档位：配置里写了多套命令才显示下拉，启动/重启按选中的那套走
  if (ref.prow) {
    const profs = s.profiles || [];
    const multi = profs.length > 1;
    ref.prow.hidden = !multi;
    if (multi) {
      const sig = profs.map((p) => `${p.name}|${p.command}|${p.port || ''}`).join('\u0001');
      if (ref.profileSig !== sig) {
        ref.profileSig = sig;
        ref.profile.innerHTML = profs
          .map((p) => `<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}</option>`)
          .join('');
      }
      const want = wantProfile(s);
      // 用户正在下拉里选的时候别抢他的值（每 2.5 秒刷一次，抢一下就没法选了）
      if (document.activeElement !== ref.profile && ref.profile.value !== want) ref.profile.value = want;
      const cur = profs.find((p) => p.name === ref.profile.value) || profs[0];
      ref.ptip.textContent = cur && cur.port ? `:${cur.port}` : '';
      ref.profile.title = cur
        ? [cur.name, cur.command || '（无命令，沿用项目原命令）', cur.port ? `端口 ${cur.port}` : ''].filter(Boolean).join('\n')
        : '';
      // 跑着但下拉选了另一套 → 说清楚「重启才切」，不然以为已经换了
      const live = LIVE_STATUS.includes(s.status) && Boolean(s.activeProfile);
      const diff = live && ref.profile.value !== s.activeProfile;
      if (diff) ref.profile.title += `\n当前运行的是：${s.activeProfile}（重启后切到 ${ref.profile.value}）`;
      ref.prow.classList.toggle('is-active', live && !diff);
      ref.prow.classList.toggle('will-switch', diff);
      if (ref.plabel) ref.plabel.textContent = diff ? '重启切换' : '启动档位';
    }
  }

  // JDK 下拉：只对 Java 项目显示；版本列表来自后端探测 + 项目自身钉的版本
  if (ref.jdkrow) {
    const show = isJavaService(s) && (state.jdks || []).length > 0;
    ref.jdkrow.hidden = !show;
    if (show) {
      const versions = state.jdks.map((j) => j.version);
      const pinned = s.jdk ? String(s.jdk) : null;
      if (pinned && !versions.includes(pinned)) versions.unshift(pinned);
      const sig = versions.join('|');
      if (ref.jdkSig !== sig) {
        ref.jdkSig = sig;
        ref.jdk.innerHTML =
          '<option value="">全局默认</option>' +
          versions.map((v) => `<option value="${escapeHtml(v)}">JDK ${escapeHtml(v)}</option>`).join('');
      }
      const wantJdk = state.jdkPick.get(s.id) || pinned || '';
      if (document.activeElement !== ref.jdk && ref.jdk.value !== wantJdk) ref.jdk.value = wantJdk;
      const live = LIVE_STATUS.includes(s.status) && s.activeJdk;
      const diff = live && ref.jdk.value && ref.jdk.value !== s.activeJdk;
      ref.jdktip.textContent = ref.jdk.value ? `JDK ${ref.jdk.value}` : '全局';
      ref.jdk.title = [
        '下次启动用的 JDK（改了要重启服务才生效）',
        live ? `当前运行：JDK ${s.activeJdk}` : '',
        diff ? `下拉已改，重启后切到 JDK ${ref.jdk.value}` : '',
      ].filter(Boolean).join('\n');
      ref.jdkrow.classList.toggle('will-switch', Boolean(diff));
      if (ref.jdklabel) ref.jdklabel.textContent = diff ? 'JDK 切换' : 'JDK';
    }
  }

  // Node 下拉：只对前端项目显示；推荐版本在选项里直接标「★ 推荐」，并默认选中
  if (ref.noderow) {
    const show = isFrontendService(s) && (state.nodes || []).length > 0;
    ref.noderow.hidden = !show;
    if (show) {
      const versions = state.nodes.map((n) => n.version);
      const pinned = s.node ? String(s.node) : null;
      const decl = s.nodeDecl;
      const rec = decl && decl.recommend ? decl.recommend.version : null;
      if (pinned && !versions.includes(pinned)) versions.unshift(pinned);
      if (rec && !versions.includes(rec)) versions.unshift(rec);
      const sig = `${versions.join('|')}|rec=${rec || ''}`;
      if (ref.nodeSig !== sig) {
        ref.nodeSig = sig;
        ref.node.innerHTML =
          '<option value="">系统默认</option>' +
          versions.map((v) => `<option value="${escapeHtml(v)}">Node ${escapeHtml(v)}${v === rec ? '  ★推荐' : ''}</option>`).join('');
      }
      const want = wantNode(s);
      if (document.activeElement !== ref.node && ref.node.value !== want) ref.node.value = want;
      const live = LIVE_STATUS.includes(s.status) && s.activeNode;
      const diff = live && ref.node.value && ref.node.value !== s.activeNode;
      const recNote = decl && decl.recommend ? decl.recommend.note : '';
      ref.nodetip.textContent = rec ? `★${rec}` : (ref.node.value ? `v${ref.node.value}` : '');
      ref.nodetip.classList.toggle('rec', Boolean(rec));
      ref.node.title = [
        '下次启动用的 Node 版本（改了要重启服务才生效）',
        recNote || '该项目没有明确声明，可在 nvm 装的版本里选',
        live ? `当前运行：Node ${s.activeNode}` : '',
        diff ? `下拉已改，重启后切到 Node ${ref.node.value}` : '',
      ].filter(Boolean).join('\n');
      ref.noderow.classList.toggle('will-switch', Boolean(diff));
      if (ref.nodelabel) ref.nodelabel.textContent = diff ? 'Node 切换' : 'Node';
    }
  }

  // Spring 环境下拉：只对扫到 application-*.yml 的后端项目显示；启动/重启时拼 -Dspring-boot.run.profiles
  if (ref.springrow) {
    const envs = s.springProfiles || [];
    const show = envs.length > 1;
    ref.springrow.hidden = !show;
    if (show) {
      const sig = envs.join('|');
      if (ref.springSig !== sig) {
        ref.springSig = sig;
        ref.spring.innerHTML =
          '<option value="">项目默认</option>' +
          envs.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
      }
      const want = state.springPick.get(s.id) || '';
      if (document.activeElement !== ref.spring && ref.spring.value !== want) ref.spring.value = want;
      const live = LIVE_STATUS.includes(s.status) && s.activeSpringProfile;
      const diff = live && ref.spring.value && ref.spring.value !== s.activeSpringProfile;
      ref.springtip.textContent = ref.spring.value || '默认';
      ref.spring.title = [
        '下次启动用的 Spring 环境（改了要重启服务才生效）',
        `自动识别到 ${envs.length} 个：${envs.join(' / ')}`,
        live ? `当前运行：${s.activeSpringProfile}` : '',
        diff ? `下拉已改，重启后切到 ${ref.spring.value}` : '',
      ].filter(Boolean).join('\n');
      ref.springrow.classList.toggle('will-switch', Boolean(diff));
      if (ref.springlabel) ref.springlabel.textContent = diff ? '环境切换' : '环境';
    }
  }

  // 台账带来的 git 信息：分支 + 未提交改动，决定「敢不敢动这个项目」用得上
  if (ref.git) {
    const hub = s.hub;
    const show = Boolean(hub && (hub.branch || hub.dirty));
    ref.git.hidden = !show;
    if (show) {
      ref.git.textContent = `${hub.branch || '—'}${hub.dirty ? ` · ${hub.dirty} 处改动` : ''}`;
      ref.git.className = `git-tag js-git${hub.dirty ? ' dirty' : ''}`;
      ref.git.title = [hub.root, hub.rel, hub.ahead ? `领先上游 ${hub.ahead}` : '', hub.behind ? `落后上游 ${hub.behind}` : '']
        .filter(Boolean)
        .join('\n');
    }
  }

  ref.root.title = [s.dir, s.hub && s.hub.branch ? `分支：${s.hub.branch}` : '', s.build && s.build.command ? `打包：${s.build.command}` : '']
    .filter(Boolean)
    .join('\n');

  if (ref.star) {
    ref.star.classList.toggle('on', isFav(s.id));
    ref.star.setAttribute('aria-pressed', String(isFav(s.id)));
  }

  ref.pid.textContent = s.pid ? String(s.pid) : '—';
  ref.pid.classList.toggle('dim', !s.pid);
  ref.up.textContent = fmtUptime(s.uptimeMs);
  ref.up.classList.toggle('dim', s.uptimeMs == null);

  // 启动失败诊断：只在 error 状态显示，人话原因 + 能自动修的那个按钮
  if (ref.diag) {
    const d = s.status === 'error' ? s.diagnosis : null;
    ref.diag.hidden = !d;
    if (d) {
      ref.diagTitle.textContent = d.title || '启动失败';
      ref.diagDetail.textContent = d.detail || '';
      ref.diagWhen.textContent = d.at ? `命中于 ${new Date(d.at).toLocaleTimeString('zh-CN', { hour12: false })}` : '';
      ref.diagFix.hidden = !diagFixable(d);
      if (diagFixable(d)) ref.diagFix.textContent = d.fix.label || '一键修复';
      ref.diagFix.dataset.id = s.id;
    }
  }

  // 端口没识别时「打开」「调试」没有意义，先藏掉，避免点了必然失败
  const actions = (ACTIONS[s.status] || ACTIONS.stopped).filter((a) => (a[0] === 'open' || a[0] === 'debug' ? Boolean(s.url) : true));
  // 「文件夹」跟服务是否在跑无关，所有状态都能打开项目目录，统一追加到末尾
  actions.push(['folder', '文件夹', 'ghost']);
  const key = actions.map((a) => a[0]).join(',') + (state.busy.has(s.id) ? '|busy' : '');
  if (key !== ref.actionKey) {
    ref.actionKey = key;
    ref.btns.innerHTML = actions
      .map(([act, label, cls]) => `<button class="btn ${cls}" data-act="${act}">${label}</button>`)
      .join('');
  }
  for (const b of ref.btns.querySelectorAll('button')) {
    // 打开文件夹跟启停无关，忙碌时也允许点
    b.disabled = state.busy.has(s.id) && b.dataset.act !== 'folder';
  }

  // 打包状态
  const build = s.build || { status: 'idle' };
  ref.buildRow.dataset.bstate = build.supported ? build.status : 'idle';
  ref.buildRow.title = buildTitle(s);
  ref.buildText.textContent = buildText(s);
  const profile = build.profile || '';
  ref.buildTag.hidden = !profile;
  if (profile) {
    const kind = profile === 'prod' ? 'prod' : profile === 'production' ? 'production' : 'runtime';
    ref.buildTag.textContent = profile;
    ref.buildTag.className = `build-tag t-${kind}`;
  }
  const building = build.status === 'running' || build.status === 'queued';
  ref.buildBtn.disabled = !build.supported || building || state.busy.has(s.id);
  ref.buildBtn.title = build.command || '';
}

function updateInfra() {
  const list = state.infra || [];
  const upCount = list.filter((i) => i.up).length;
  $('#infraList').innerHTML = list
    .map(
      (i) =>
        `<span class="infra-chip${i.up ? ' up' : ''}" title="${i.note || ''}"><i class="dot"></i>${i.name}<code>${i.port}</code></span>`
    )
    .join('');
  return { upCount, total: list.length };
}

function updateMetrics() {
  const all = state.services;
  const running = all.filter((s) => s.status === 'running' || s.status === 'external').length;
  const error = all.filter((s) => s.status === 'error').length;
  $('#mRunning').textContent = running;
  $('#mStopped').textContent = all.filter((s) => s.status === 'stopped').length;
  $('#mError').textContent = error;

  const shown = visibleServices().length;
  $('#svcCount').textContent = `显示 ${shown} / ${all.length} 个`;

  // 分组计数
  const sections = groupsEl.querySelectorAll('.group');
  sections.forEach((sec) => {
    const countEl = sec.querySelector('.js-count');
    const cards = sec.querySelectorAll('.card');
    let on = 0;
    cards.forEach((c) => {
      if (c.dataset.status === 'running' || c.dataset.status === 'external') on += 1;
    });
    if (countEl) countEl.textContent = `${on}/${cards.length} 运行中`;
  });
}

function render() {
  if (!state.services.length) {
    // 台账没连上、或台账里没有可启停的项目：给一条能照着做的提示，别留白屏
    if (state.mountedSig !== '__empty__') {
      state.mountedSig = '__empty__';
      cardRefs.clear();
      groupsEl.innerHTML =
        '<div class="empty-state">' +
        '<b>还没有可管理的项目</b>' +
        '<span>台账（4400）没连上，或台账里没有识别到启动 / 打包命令的项目。</span>' +
        '<span>先确认 project-hub 在运行，再点上面的「同步台账」。</span>' +
        '</div>';
    }
    updateMetrics();
    return;
  }

  const list = visibleServices();
  const sig = list.map((s) => s.id).join('|');
  if (sig !== state.mountedSig) mountCards();
  for (const s of list) {
    const ref = cardRefs.get(s.id);
    if (ref) updateCard(s, ref);
  }
  // 有服务跑到运行中了，就把它的分组自动展开（用户手动折叠过的不动），
  // 否则「运行中 1」却看不到是哪一张卡
  for (const sec of groupsEl.querySelectorAll('.group')) {
    const live = [...sec.querySelectorAll('.card')].some((c) =>
      ['running', 'starting', 'external'].includes(c.dataset.status)
    );
    if (live && sec.classList.contains('collapsed') && !state.collapsed.has(sec.dataset.group)) {
      sec.classList.remove('collapsed');
    }
  }
  updateMetrics();
}

function renderInfraNote() {
  const { upCount, total } = updateInfra();
  if (total === 0) {
    $('#footNote').textContent = '';
    return;
  }
  $('#footNote').textContent =
    upCount === total
      ? `依赖组件 ${total}/${total} 正常。停止服务仅结束进程，不影响数据库与缓存。`
      : `依赖组件 ${upCount}/${total} 在线，缺失的组件会导致相关接口报错。`;
}

/** 展示局域网可访问地址，方便手机/其他电脑直接打开 */
function renderNet(net) {
  const el = $('#lanNote');
  const lan = (net && net.lan) || [];
  if (!lan.length) {
    el.hidden = true;
    return;
  }
  const urls = lan.map((l) => `http://${l.address}:${net.port}`);
  el.hidden = false;
  el.innerHTML =
    '局域网访问：' +
    urls.map((u) => `<code class="lan-addr" data-url="${u}">${u}</code>`).join('') +
    '<span class="lan-tip">点击复制</span>';
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 通过 http://<内网IP> 访问时不是安全上下文，clipboard API 不可用，退回旧方案
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

document.addEventListener('click', async (e) => {
  const code = e.target.closest('.lan-addr');
  if (!code) return;
  const ok = await copyText(code.dataset.url);
  toast(ok ? `已复制 ${code.dataset.url}` : '复制失败，请手动选中地址', ok ? 'ok' : 'err');
});

function fmtAgo(ms) {
  if (ms == null || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 10) return '刚刚';
  if (s < 60) return `${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  return `${Math.floor(m / 60)} 小时前`;
}

/** 顶部「这份数据是哪来的」状态条：台账断线时必须说清楚，不然会以为是本机项目变了 */
function renderSource(src) {
  const bar = $('#sourceBar');
  const dot = $('#sourceDot');
  const text = $('#sourceText');
  if (!src) return;

  if (src.type !== 'hub') {
    bar.className = 'source-bar';
    dot.className = 'source-dot ok';
    text.textContent = '数据来源：services.json 手写清单';
    return;
  }

  if (src.ok) {
    bar.className = 'source-bar';
    dot.className = 'source-dot ok';
    text.textContent =
      `数据来源：project-hub 台账（4400）· 共 ${src.total} 个项目，收入 ${src.kept} 个可启动/可打包 · ` +
      `${fmtAgo(Date.now() - (src.at || Date.now()))}同步`;
    text.title = src.ms ? `上次同步耗时 ${src.ms}ms` : '';
  } else {
    bar.className = 'source-bar offline';
    dot.className = 'source-dot bad';
    const when = src.lastOkAt ? fmtAgo(Date.now() - src.lastOkAt) : null;
    text.textContent =
      `台账 4400 连不上（${src.error || '未知原因'}）· ` +
      (src.kept && when
        ? `显示的是 ${when}的清单，服务仍可正常启停`
        : '当前没有可用清单 —— 先把 project-hub（4400）起起来，面板会自动填充');
  }
}

/* ------------------------------------------------------------------ *
 * 状态轮询
 * ------------------------------------------------------------------ */

async function refresh() {
  try {
    const data = await api('/api/services');
    if (data && data.services) {
      state.services = data.services;
      state.infra = data.infra || [];
      render();
      // 抽屉开着时诊断可能刚命中（进程刚退出），条也要跟着刷
      if (logState.id) renderDiagBanner(state.services.find((s) => s.id === logState.id));
      renderInfraNote();
      renderNet(data.net);
      renderSource(data.source);
    }
  } catch {
    $('#footNote').textContent = '无法连接到本地管理器进程，请确认服务管理器仍在运行。';
    $('#sourceBar').className = 'source-bar offline';
    $('#sourceDot').className = 'source-dot bad';
    $('#sourceText').textContent = '面板进程本身不可达';
  }
}

function startPolling() {
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (!document.hidden) refresh();
  }, 2500);
}

/* ------------------------------------------------------------------ *
 * 操作
 * ------------------------------------------------------------------ */

async function act(id, action, btn) {
  const svc = state.services.find((s) => s.id === id);
  if (!svc) return;
  touchRecent(id); // 操作过的项目进「最近用过」，下次 Ctrl+K 空输入时直接在前排

  if (action === 'open') {
    const r = await api(`/api/services/${id}/open`, 'POST');
    toast(r.message, r.ok === false ? 'err' : 'ok');
    return;
  }

  if (action === 'folder') {
    const r = await api(`/api/services/${id}/open-folder`, 'POST');
    toast(r.message, r.ok === false ? 'err' : 'ok');
    return;
  }

  if (action === 'stop' || action === 'restart') {
    const verb = action === 'stop' ? '停止' : '重启';
    const extra = svc.status === 'external' ? '（该实例由外部启动，将被强制结束）' : '';
    // 重启时若下拉里换了别的档位，说清楚会换成哪套，别让人以为是原样重启
    const prof = action === 'restart' ? activePick(svc) : null;
    const profNote = prof && !LIVE_STATUS.includes(svc.status) ? `\n将使用档位：${prof}` : prof ? `\n重启后使用档位：${prof}` : '';
    if (!confirm(`确认${verb}「${svc.name}」？${extra}${profNote}`)) return;
  }

  state.busy.add(id);
  const ref = cardRefs.get(id);
  if (ref) updateCard(svc, ref);
  if (btn) btn.disabled = true;

  try {
    const body = action === 'start' || action === 'restart'
      ? {
          profile: activePick(svc),
          springProfile: state.springPick.get(id) || '',
          jdk: state.jdkPick.get(id) || '',
          node: state.nodePick.get(id) || '',
        }
      : undefined;
    const r = await api(`/api/services/${id}/${action}`, 'POST', body);
    toast(r.message || '操作已提交', r.ok === false ? 'err' : 'ok');
  } catch (err) {
    toast(`操作失败：${err.message}`, 'err');
  } finally {
    state.busy.delete(id);
    await refresh();
    setTimeout(refresh, 1600);
  }
}

/** 一键修复：只按诊断自带的方案执行，确认框把「杀端口进程」这种副作用说清楚 */
async function fixFromCard(id) {
  const svc = state.services.find((s) => s.id === id);
  if (!svc || !svc.diagnosis || !diagFixable(svc.diagnosis)) return;
  const fix = svc.diagnosis.fix;
  if (fix.kind === 'killPort') {
    if (!confirm(`将结束占用端口 ${svc.port || '（未识别）'} 的进程并重启「${svc.name}」。\n确认继续？`)) return;
  } else if (!confirm(`按诊断建议「${fix.label || '一键修复'}」重启「${svc.name}」？`)) return;

  state.busy.add(id);
  const ref = cardRefs.get(id);
  if (ref) updateCard(svc, ref);
  try {
    const r = await api(`/api/services/${encodeURIComponent(id)}/fix`, 'POST');
    toast(r.message || '修复已提交', r.ok === false ? 'err' : 'ok');
    // 后端确实切了版本，就把前端下拉一起改过来，不然下次手动重启又用回旧版
    if (r.applied && r.applied.node) {
      state.nodePick.set(id, r.applied.node);
      saveMap('sm.node', state.nodePick);
    }
    if (r.applied && r.applied.jdk) {
      state.jdkPick.set(id, r.applied.jdk);
      saveMap('sm.jdk', state.jdkPick);
    }
    if (r.manual) openDrawer(id, 'console');
  } catch (err) {
    toast(`修复失败：${err.message}`, 'err');
  } finally {
    state.busy.delete(id);
    await refresh();
    setTimeout(refresh, 1600);
  }
}

groupsEl.addEventListener('change', (e) => {
  // Node 下拉：存 localStorage，下次启动/重启才生效
  const nodeSel = e.target.closest('.js-node');
  if (nodeSel) {
    const card = nodeSel.closest('.card');
    if (!card) return;
    const id = card.dataset.id;
    const svc = state.services.find((x) => x.id === id);
    if (nodeSel.value) state.nodePick.set(id, nodeSel.value);
    else state.nodePick.delete(id);
    saveMap('sm.node', state.nodePick);
    const ref = cardRefs.get(id);
    if (svc && ref) updateCard(svc, ref);
    const live = svc && LIVE_STATUS.includes(svc.status);
    toast(
      nodeSel.value
        ? `「${svc ? svc.name : id}」下次启动用 Node ${nodeSel.value}${live ? '（点「重启」才切换）' : ''}`
        : `「${svc ? svc.name : id}」恢复用系统默认 Node`
    );
    return;
  }
  // JDK 下拉：存 localStorage，下次启动/重启才生效
  const jdkSel = e.target.closest('.js-jdk');
  if (jdkSel) {
    const card = jdkSel.closest('.card');
    if (!card) return;
    const id = card.dataset.id;
    const svc = state.services.find((x) => x.id === id);
    if (jdkSel.value) state.jdkPick.set(id, jdkSel.value);
    else state.jdkPick.delete(id);
    saveMap('sm.jdk', state.jdkPick);
    const ref = cardRefs.get(id);
    if (svc && ref) updateCard(svc, ref);
    const live = svc && LIVE_STATUS.includes(svc.status);
    toast(
      jdkSel.value
        ? `「${svc ? svc.name : id}」下次启动用 JDK ${jdkSel.value}${live ? '（点「重启」才切换）' : ''}`
        : `「${svc ? svc.name : id}」恢复用全局 JDK`
    );
    return;
  }
  // Spring 环境下拉：存 localStorage，下次启动/重启才生效
  const springSel = e.target.closest('.js-spring');
  if (springSel) {
    const card = springSel.closest('.card');
    if (!card) return;
    const id = card.dataset.id;
    const svc = state.services.find((x) => x.id === id);
    if (springSel.value) state.springPick.set(id, springSel.value);
    else state.springPick.delete(id);
    saveMap('sm.spring', state.springPick);
    const ref = cardRefs.get(id);
    if (svc && ref) updateCard(svc, ref);
    const live = svc && LIVE_STATUS.includes(svc.status);
    toast(
      springSel.value
        ? `「${svc ? svc.name : id}」下次启动用环境 ${springSel.value}${live ? '（点「重启」才切换）' : ''}`
        : `「${svc ? svc.name : id}」恢复用项目默认环境`
    );
    return;
  }
  const sel = e.target.closest('.js-profile');
  if (!sel) return;
  const card = sel.closest('.card');
  if (!card) return;
  const id = card.dataset.id;
  state.pick.set(id, sel.value);
  saveMap('sm.profile', state.pick);
  const svc = state.services.find((x) => x.id === id);
  const ref = cardRefs.get(id);
  if (svc && ref) updateCard(svc, ref);
  const live = svc && LIVE_STATUS.includes(svc.status);
  toast(
    live
      ? `「${svc.name}」已选档位 ${sel.value}，点「重启」换到这套`
      : `「${svc.name}」启动时用档位 ${sel.value}`
  );
});

groupsEl.addEventListener('click', (e) => {
  // 星标：收藏，不触发卡片上的其他动作
  const star = e.target.closest('.js-star');
  if (star) {
    const card = star.closest('.card');
    if (card) toggleFav(card.dataset.id);
    return;
  }
  const btn = e.target.closest('button[data-act]');
  if (btn) {
    const card = btn.closest('.card');
    if (!card) return;
    const action = btn.dataset.act;
    if (action === 'log') return openDrawer(card.dataset.id, 'console');
    if (action === 'diag-fix') return fixFromCard(card.dataset.id);
    if (action === 'build') return runBuild(card.dataset.id);
    if (action === 'debug') return openDebug(card.dataset.id);
    return act(card.dataset.id, action, btn);
  }
  // 点击打包状态行 → 查看打包输出
  const row = e.target.closest('.build-row');
  if (row) {
    const card = row.closest('.card');
    if (card) openDrawer(card.dataset.id, 'build');
  }
});

async function runBuild(id) {
  const svc = state.services.find((s) => s.id === id);
  if (!svc) return;
  if (!svc.build || !svc.build.supported) return toast('该服务未配置打包命令', 'err');

  const running = svc.status === 'running' || svc.status === 'external';
  if (running) {
    const warn =
      `「${svc.name}」正在运行。打包会执行 clean 并删除 target 目录，\n` +
      'Windows 下目标文件可能被运行中的进程占用而导致打包失败。\n\n' +
      '建议先停止服务再打包。仍要继续吗？';
    if (!confirm(warn)) return;
  }

  const r = await api(`/api/services/${id}/build`, 'POST');
  toast(r.message, r.ok === false ? 'err' : 'ok');
  openDrawer(id, 'build');
  refresh();
}

$('#btnRefresh').addEventListener('click', refresh);

/* 搜索与筛选：台账里有 180+ 个项目，不筛一下找不到东西 */
let searchTimer = null;
$('#svcSearch').addEventListener('input', (e) => {
  const v = e.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = v;
    render();
  }, 120);
});

$('#statusChips').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  state.filter = chip.dataset.filter;
  document.querySelectorAll('#statusChips .chip').forEach((c) => c.classList.toggle('active', c === chip));
  render();
});

$('#btnReloadSource').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const r = await api('/api/source/reload', 'POST');
    toast(r.message || (r.ok ? '台账已同步' : '台账同步失败'), r.ok ? 'ok' : 'err');
  } finally {
    btn.disabled = false;
    await refresh();
  }
});

function syncToggleLabel() {
  const anyOpen = [...groupsEl.querySelectorAll('.group')].some((s) => !s.classList.contains('collapsed'));
  $('#btnToggleGroups').textContent = anyOpen ? '折叠全部' : '展开全部';
}

$('#btnToggleGroups').addEventListener('click', () => {
  const sections = [...groupsEl.querySelectorAll('.group')];
  const anyOpen = sections.some((s) => !s.classList.contains('collapsed'));
  sections.forEach((s) => {
    s.classList.toggle('collapsed', anyOpen);
    const g = s.dataset.group;
    if (anyOpen) state.collapsed.add(g);
    else state.collapsed.delete(g);
  });
  saveCollapsed();
  syncToggleLabel();
});

groupsEl.addEventListener('click', (e) => {
  const head = e.target.closest('.group-head');
  if (!head) return;
  const section = head.closest('.group');
  const g = section.dataset.group;
  if (section.classList.toggle('collapsed')) state.collapsed.add(g);
  else state.collapsed.delete(g);
  saveCollapsed();
  syncToggleLabel();
});

$('#btnStartAll').addEventListener('click', async () => {
  // 只对当前筛选/搜索命中的服务生效：台账有 180 多个项目，一键全启是不可撤销的灾难
  const targets = visibleServices().filter((s) => s.status === 'stopped' || s.status === 'error');
  if (!targets.length) return toast('当前筛选下没有需要启动的服务');
  if (targets.length > 20) {
    if (!confirm(`当前筛选下有 ${targets.length} 个服务待启动，数量偏多。\n建议先用搜索或筛选缩小范围，仍要继续吗？`)) return;
  }
  if (!confirm(`启动当前筛选下 ${targets.length} 个未运行服务？后端首次编译约需 30~60 秒。`)) return;
  for (const s of targets) {
    state.busy.add(s.id);
  }
  render();
  for (const s of targets) {
    const r = await api(`/api/services/${s.id}/start`, 'POST');
    toast(`${s.name}：${r.message}`, r.ok === false ? 'err' : 'ok');
  }
  for (const s of targets) state.busy.delete(s.id);
  await refresh();
});

$('#btnStopAll').addEventListener('click', async () => {
  const targets = visibleServices().filter((s) => ['running', 'starting', 'external'].includes(s.status));
  if (!targets.length) return toast('当前筛选下没有正在运行的服务');
  if (!confirm(`确认停止当前筛选下 ${targets.length} 个运行中服务？`)) return;
  for (const s of targets) {
    state.busy.add(s.id);
  }
  render();
  for (const s of targets.reverse()) {
    const r = await api(`/api/services/${s.id}/stop`, 'POST');
    toast(`${s.name}：${r.message}`, r.ok === false ? 'err' : 'ok');
  }
  for (const s of targets) state.busy.delete(s.id);
  await refresh();
});

$('#btnBuildAll').addEventListener('click', async () => {
  const targets = visibleServices().filter((s) => s.build && s.build.supported);
  if (!targets.length) return toast('当前筛选下没有可打包的服务');
  const running = targets.filter((s) => ['running', 'external'].includes(s.status));
  if (targets.length > 10) {
    if (!confirm(`当前筛选下有 ${targets.length} 个可打包项目，串行打包可能要跑很久。\n建议先用搜索缩小范围，仍要继续吗？`)) return;
  }
  const warn =
    `按顺序打包当前筛选下 ${targets.length} 个服务（后端逐个执行 Maven，整体可能需要数分钟）。\n` +
    (running.length ? `\n注意：其中 ${running.length} 个正在运行，可能因文件占用失败，建议先全部停止。\n` : '');
  if (!confirm(warn)) return;
  const r = await api('/api/builds/all', 'POST', { ids: targets.map((s) => s.id) });
  toast(r.message, r.ok === false ? 'err' : 'ok');
  await refresh();
});

/* ------------------------------------------------------------------ *
 * 日志抽屉
 * ------------------------------------------------------------------ */
const logState = { id: null, tab: 'console', es: null, pending: '', lines: [], filter: '', received: 0 };

const logBody = $('#logBody');

function lineClass(text) {
  if (/^\[manager\]/.test(text)) return 'muted';
  if (/\bERROR\b|\bFAILURE\b|Exception|Caused by|error TS/i.test(text)) return 'error';
  if (/\bWARN\b|deprecated/i.test(text)) return 'warn';
  if (/BUILD SUCCESS|Started .+Application|ready in|Local:\s+http/i.test(text)) return 'ok';
  return '';
}

function makeLine(text) {
  const div = document.createElement('div');
  div.className = `log-line ${lineClass(text)}`.trim();
  div.textContent = text;
  return div;
}

function matchesFilter(text) {
  if (!logState.filter) return true;
  return text.toLowerCase().includes(logState.filter.toLowerCase());
}

function showPlaceholder(text) {
  logBody.innerHTML = '';
  const div = document.createElement('div');
  div.className = 'log-empty';
  div.textContent = text;
  logBody.appendChild(div);
  updateLogStatus();
}

function clearPlaceholder() {
  const first = logBody.firstElementChild;
  if (first && first.classList.contains('log-empty')) logBody.innerHTML = '';
}

function appendLines(texts, { reset = false } = {}) {
  if (reset) {
    logBody.innerHTML = '';
    logState.lines = [];
  } else {
    clearPlaceholder();
  }
  const visible = [];
  for (const t of texts) {
    logState.lines.push(t);
    if (matchesFilter(t)) visible.push(t);
  }
  if (logState.lines.length > 4000) {
    logState.lines.splice(0, logState.lines.length - 4000);
    rerenderLog();
    return;
  }
  if (visible.length) {
    const frag = document.createDocumentFragment();
    for (const t of visible) frag.appendChild(makeLine(t));
    logBody.appendChild(frag);
    while (logBody.childElementCount > 4000) logBody.firstElementChild.remove();
    if ($('#autoScroll').checked) logBody.scrollTop = logBody.scrollHeight;
  }
  updateLogStatus();
}

function rerenderLog() {
  logBody.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const t of logState.lines) {
    if (matchesFilter(t)) frag.appendChild(makeLine(t));
  }
  logBody.appendChild(frag);
  if ($('#autoScroll').checked) logBody.scrollTop = logBody.scrollHeight;
  updateLogStatus();
}

function updateLogStatus() {
  const live = logState.tab !== 'file';
  const label = !live ? '文件快照（手动读取）' : logState.tab === 'build' ? '打包日志已连接' : '实时流已连接';
  const shown = logBody.querySelectorAll('.log-line').length;
  $('#logStatus').innerHTML = `<i class="live-dot${live ? '' : ' off'}"></i><span>${label}</span><span>显示 ${shown} 行 / 共 ${logState.lines.length} 行</span>${
    logState.filter ? `<span>过滤：${logState.filter}</span>` : ''
  }`;
}

function closeStream() {
  if (logState.es) {
    logState.es.close();
    logState.es = null;
  }
}

function connectStream(id, kind = 'console') {
  closeStream();
  logState.pending = '';
  const isBuild = kind === 'build';
  showPlaceholder(isBuild ? '正在连接打包日志…' : '正在连接日志流…');
  const es = new EventSource(
    `/api/services/${encodeURIComponent(id)}/${isBuild ? 'build/stream' : 'logs/stream'}?tail=${isBuild ? 300 : 400}`
  );
  logState.es = es;
  es.onmessage = (ev) => {
    let text;
    try {
      text = JSON.parse(ev.data);
    } catch {
      return;
    }
    const buf = logState.pending + text;
    const parts = buf.split(/\r?\n/);
    logState.pending = parts.pop() ?? '';
    if (parts.length) appendLines(parts);
    logState.received += 1;
  };
  es.onerror = () => {
    updateLogStatus();
  };
  // 1.8 秒仍无输出：给出针对性的解释，而不是一片空白
  setTimeout(() => {
    if (logState.id === id && logBody.childElementCount === 1 && logBody.firstElementChild.classList.contains('log-empty')) {
      showPlaceholder(
        isBuild
          ? '该服务还没有执行过打包。点击卡片上的「打包」按钮开始，输出会在这里实时滚动。'
          : '当前没有可显示的控制台输出。若该服务由外部进程启动（不是在本面板点的「启动」），管理器不持有它的 stdout —— 请切换到「应用日志文件」查看，或在此处点「重启」接管它。'
      );
    }
  }, 1800);
}

async function loadFileList(id) {
  const data = await api(`/api/services/${encodeURIComponent(id)}/filelogs`);
  const files = data.files || [];
  const sel = $('#fileSelect');
  if (!files.length) {
    sel.innerHTML = '<option value="">（该项目没有 logs/*.log 文件）</option>';
    $('#logBody').textContent = `日志目录：${data.dir || '—'}\n未找到 .log 文件。Spring Boot 服务启动后才会生成文件日志。`;
    return;
  }
  sel.innerHTML = files
    .map((f) => `<option value="${f.name}">${f.name} · ${(f.size / 1024).toFixed(0)} KB</option>`)
    .join('');
  await loadFileContent(id, files[0].name);
}

async function loadFileContent(id, name) {
  if (!name) return;
  const data = await api(`/api/services/${encodeURIComponent(id)}/filelogs/read?name=${encodeURIComponent(name)}&tail=800`);
  const text = data.text || '';
  const lines = text.split(/\r?\n/);
  appendLines(lines, { reset: true });
}

/** 日志抽屉顶部的诊断条：位置比几百行 ERROR 更靠前，一眼能看到根因 */
function renderDiagBanner(svc) {
  const el = $('#diagBanner');
  const d = svc && svc.status === 'error' ? svc.diagnosis : null;
  el.hidden = !d;
  if (!d) return;
  el.querySelector('.js-ddtitle').textContent = d.title || '启动失败';
  el.querySelector('.js-dddetail').textContent = d.detail || '';
  const btn = el.querySelector('.js-ddfix');
  btn.hidden = !diagFixable(d);
  if (diagFixable(d)) btn.textContent = d.fix.label || '一键修复';
  btn.dataset.id = svc.id;
}

async function openDrawer(id, tab) {
  const svc = state.services.find((s) => s.id === id);
  if (!svc) return;
  logState.id = id;
  logState.received = 0;
  logState.filter = '';
  logState.lines = [];
  $('#logFilter').value = '';
  $('#drawerName').textContent = svc.name;
  $('#drawerMeta').textContent = `端口 ${svc.port || '未识别'} · ${svc.dir}`;
  renderDiagBanner(svc);
  $('#downloadLog').href = `/api/services/${encodeURIComponent(id)}/logs/download`;
  $('#drawer').classList.add('open');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#drawerMask').hidden = false;
  logBody.innerHTML = '';
  switchTab(tab || 'console');
}

function switchTab(tab) {
  logState.tab = tab;
  document.querySelectorAll('#logTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  const isFile = tab === 'file';
  const isBuild = tab === 'build';
  $('#fileBar').hidden = !isFile;
  // 清空与下载只对控制台日志有意义
  $('#clearLog').hidden = isBuild || isFile;
  $('#downloadLog').hidden = isBuild || isFile;
  closeStream();
  logState.lines = [];
  logBody.innerHTML = '';
  logState.received = 0;
  if (isFile) {
    loadFileList(logState.id);
  } else {
    connectStream(logState.id, tab);
  }
  updateLogStatus();
}

function closeDrawer() {
  closeStream();
  $('#drawer').classList.remove('open');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#drawerMask').hidden = true;
  logState.id = null;
}

$('#drawerClose').addEventListener('click', closeDrawer);
$('#drawerMask').addEventListener('click', closeDrawer);
$('#diagBanner').addEventListener('click', (e) => {
  const btn = e.target.closest('.js-ddfix');
  if (btn) fixFromCard(btn.dataset.id);
});
$('#logTabs').addEventListener('click', (e) => {
  const t = e.target.closest('.tab');
  if (t) switchTab(t.dataset.tab);
});
$('#logFilter').addEventListener('input', (e) => {
  logState.filter = e.target.value.trim();
  rerenderLog();
});
$('#autoScroll').addEventListener('change', (e) => {
  if (e.target.checked) logBody.scrollTop = logBody.scrollHeight;
});
$('#clearLog').addEventListener('click', async () => {
  if (!logState.id) return;
  if (!confirm('清空该服务的控制台日志文件？')) return;
  await api(`/api/services/${logState.id}/logs/clear`, 'POST');
  logState.lines = [];
  logBody.innerHTML = '';
  updateLogStatus();
  toast('控制台日志已清空', 'ok');
});
$('#fileRefresh').addEventListener('click', () => {
  if (logState.id) loadFileContent(logState.id, $('#fileSelect').value);
});
$('#fileSelect').addEventListener('change', (e) => {
  if (logState.id) loadFileContent(logState.id, e.target.value);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (palette.open) return; // 查找面板自己处理 Esc，别顺手把日志抽屉也关了
    if (cfg.open) return closeConfig();
    if (logState.id) closeDrawer();
    else if (debugState.id) closeDebug();
  }
});

/* ------------------------------------------------------------------ *
 * 调试面板：健康探测 / 接口调试 / 运行配置
 * ------------------------------------------------------------------ */

const debugState = { id: null, tab: 'health' };

function openDebug(id) {
  const svc = state.services.find((s) => s.id === id);
  if (!svc) return;
  debugState.id = id;
  $('#debugMeta').textContent = `${svc.name} · ${svc.url || '端口未识别'}`;
  fillDebugServiceSelects(id);
  $('#debugDrawer').classList.add('open');
  $('#debugDrawer').setAttribute('aria-hidden', 'false');
  $('#debugMask').hidden = false;
  switchDebugTab('health');
  runHealth(id);
}

function closeDebug() {
  $('#debugDrawer').classList.remove('open');
  $('#debugDrawer').setAttribute('aria-hidden', 'true');
  $('#debugMask').hidden = true;
  debugState.id = null;
}

function fillDebugServiceSelects(currentId) {
  const opts = state.services.map((s) => `<option value="${s.id}">${s.name}（${s.port || '端口未知'}）</option>`).join('');
  for (const sel of ['#debugServiceSel', '#proxyService', '#debugEnvSel']) {
    const el = $(sel);
    if (el) {
      el.innerHTML = opts;
      if (currentId) el.value = currentId;
    }
  }
}

function switchDebugTab(tab) {
  debugState.tab = tab;
  document.querySelectorAll('#debugTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  document.querySelectorAll('.debug-pane').forEach((p) => {
    p.hidden = p.dataset.pane !== tab;
  });
  // 切到各页签时自动触发一次读取，避免出现空占位
  if (tab === 'health') runHealth(debugState.id);
  else if (tab === 'env') runEnv(debugState.id);
}

function svcUrlById(id) {
  const s = state.services.find((x) => x.id === id);
  if (!s) return null;
  return s.url || (s.port ? `http://localhost:${s.port}` : null);
}

function renderHealth(results) {
  const body = $('#debugHealthBody');
  if (!results || !results.length) {
    body.innerHTML = '<div class="debug-empty">无结果</div>';
    return;
  }
  body.innerHTML = results
    .map((r) => {
      const ok = r.status >= 200 && r.status < 400;
      const badge = r.status === 0 ? '不可达' : `HTTP ${r.status}`;
      const cls = r.status === 0 ? 'bad' : ok ? 'good' : 'warn';
      const detail = r.body ? `<pre class="debug-json">${escapeHtml(JSON.stringify(r.body, null, 2))}</pre>` : r.rawSnippet ? `<pre class="debug-json">${escapeHtml(r.rawSnippet)}</pre>` : '';
      return `<div class="debug-item">
        <div class="debug-item-head">
          <span class="dbadge ${cls}">${badge}</span>
          <span class="debug-label">${r.label}</span>
          <span class="debug-meta">${r.ms}ms</span>
          <span class="debug-url">${escapeHtml(r.url)}</span>
        </div>
        ${r.error ? `<div class="debug-err">${escapeHtml(r.error)}</div>` : ''}
        ${detail}
      </div>`;
    })
    .join('');
}

async function runHealth(id) {
  const target = id || debugState.id;
  if (!target) return;
  const body = $('#debugHealthBody');
  body.innerHTML = '<div class="debug-empty">探测中…</div>';
  const data = await api(`/api/debug/health?id=${encodeURIComponent(target)}`);
  if (data && data.results && data.results.length) renderHealth(data.results);
  else body.innerHTML = `<div class="debug-empty">${escapeHtml((data && data.message) || '探测失败')}</div>`;
}

async function sendProxy() {
  const id = $('#proxyService').value;
  const base = svcUrlById(id);
  if (!base) return toast('请选择服务', 'err');
  let path = $('#proxyPath').value.trim();
  if (!path) return toast('请输入接口路径', 'err');
  if (!path.startsWith('/')) path = '/' + path;

  const method = $('#proxyMethod').value;
  const bodyText = $('#proxyBody').value.trim();
  let reqBody = null;
  let headers = { accept: 'application/json' };
  if (bodyText && method !== 'GET') {
    reqBody = bodyText;
    try {
      JSON.parse(bodyText);
      headers['content-type'] = 'application/json';
    } catch {
      /* 非 JSON 也原样发送 */
    }
  }

  const resultEl = $('#proxyResult');
  resultEl.innerHTML = '<div class="debug-empty">请求中…</div>';
  const target = base + path;
  const r = await api('/api/debug/proxy', 'POST', { target, method, headers, body: reqBody });

  const badge = r.status === 0 ? `<span class="dbadge bad">网络错误</span>` : `<span class="dbadge ${r.status < 400 ? 'good' : 'warn'}">HTTP ${r.status}</span>`;
  const err = r.error ? `<div class="debug-err">${escapeHtml(r.error)}</div>` : '';
  const pretty = tryPretty(r.body);
  resultEl.innerHTML = `<div class="debug-item">
    <div class="debug-item-head">${badge}<span class="debug-label">${escapeHtml(method)} ${escapeHtml(path)}</span><span class="debug-meta">${r.ms}ms · ${r.bytes} B</span></div>
    ${err}
    <div class="debug-ctype">${escapeHtml((r.headers && r.headers['content-type']) || '')}</div>
    <pre class="debug-json">${pretty}</pre>
  </div>`;
}

function tryPretty(body) {
  if (!body) return '<span class="debug-muted">（空响应）</span>';
  try {
    const j = JSON.parse(body);
    return escapeHtml(JSON.stringify(j, null, 2));
  } catch {
    return escapeHtml(body);
  }
}

const envState = { id: null, file: '', saved: '', busy: false };

async function runEnv(id) {
  const target = id || debugState.id;
  if (!target) return;
  const sel = $('#debugEnvFile');
  const text = $('#envText');
  text.value = '';
  envHint('');
  setEnvNote('读取中…');
  const data = await api(`/api/debug/env?id=${encodeURIComponent(target)}`);
  if (!data || !data.files) {
    setEnvNote((data && data.message) || '读取失败');
    return;
  }
  if (!data.files.length) {
    sel.innerHTML = '';
    envState.id = target;
    envState.file = '';
    envState.saved = '';
    setEnvNote('该服务目录下没有 .env / .env.local / .env.example 文件。');
    return;
  }
  const prev = envState.id === target ? envState.file : '';
  sel.innerHTML = data.files.map((f) => `<option value="${escapeHtml(f.name)}">${escapeHtml(f.name)}</option>`).join('');
  envState.id = target;
  envState.files = data.files;
  // 优先保留上次选的文件，否则 .env.local 优先（前端连后台就配这个）
  let pick = prev && data.files.some((f) => f.name === prev) ? prev : '';
  if (!pick) pick = data.files.some((f) => f.name === '.env.local') ? '.env.local' : data.files[0].name;
  sel.value = pick;
  showEnvFile(pick);
}

/** 把某个文件的内容放进编辑器，并记下「已保存」基准值 */
function showEnvFile(name) {
  const f = (envState.files || []).find((x) => x.name === name);
  if (!f) return;
  envState.file = name;
  envState.saved = f.lines;
  $('#envText').value = f.lines;
  setEnvNote(`${name} · ${f.lines.split('\n').length} 行 · 敏感项已脱敏，保存时原值自动保留`);
  updateEnvHint();
}

function envHint(msg, kind) {
  const el = $('#envHint');
  el.textContent = msg || '';
  el.className = `env-hint${kind ? ` ${kind}` : ''}`;
}

function setEnvNote(msg) {
  $('#envNote').textContent = msg || '';
}

function updateEnvHint() {
  const dirty = $('#envText').value !== envState.saved;
  envHint(dirty ? '有未保存的修改' : '', dirty ? 'dirty' : '');
  return dirty;
}

async function saveEnv() {
  if (envState.busy) return;
  if (!envState.id || !envState.file) return toast('先选一个服务并读取文件', 'err');
  const text = $('#envText').value;
  if (text === envState.saved) return envHint('没有改动');
  envState.busy = true;
  envHint('保存中…');
  try {
    const r = await api('/api/debug/env', 'PUT', { id: envState.id, file: envState.file, text });
    if (!r || r.ok === false) {
      envHint((r && r.message) || '保存失败', 'bad');
      return toast((r && r.message) || '保存失败', 'err');
    }
    envState.saved = r.text;
    $('#envText').value = r.text;
    envHint('已保存', 'ok');
    setEnvNote(`${envState.file} 已写入 · 敏感项原值已保留 · 路径 ${r.path}`);
    toast(r.message || '已保存', 'ok');
  } catch (err) {
    envHint(`保存失败：${err.message}`, 'bad');
  } finally {
    envState.busy = false;
    updateEnvHint();
  }
}

async function loadEnvBackup() {
  if (!envState.id || !envState.file) return toast('先选一个服务并读取文件', 'err');
  if ($('#envText').value !== envState.saved && !confirm('当前有未保存的修改，载入备份会覆盖编辑器内容。继续？')) return;
  const r = await api(`/api/debug/env/backup?id=${encodeURIComponent(envState.id)}&file=${encodeURIComponent(envState.file)}`);
  if (!r || r.ok === false) return toast((r && r.message) || '没有可用备份', 'err');
  $('#envText').value = r.text || '';
  setEnvNote(`已载入备份 ${r.path} · 确认无误后点「保存」写回`);
  updateEnvHint();
  toast('已载入备份，确认后点「保存」');
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

$('#debugClose').addEventListener('click', closeDebug);
$('#debugMask').addEventListener('click', closeDebug);
$('#debugTabs').addEventListener('click', (e) => {
  const t = e.target.closest('.tab');
  if (t) switchDebugTab(t.dataset.tab);
});
$('#debugHealthRun').addEventListener('click', () => runHealth($('#debugServiceSel').value));
$('#debugServiceSel').addEventListener('change', (e) => runHealth(e.target.value));
$('#debugEnvRun').addEventListener('click', () => runEnv($('#debugEnvSel').value));
$('#debugEnvSel').addEventListener('change', (e) => runEnv(e.target.value));
$('#debugEnvFile').addEventListener('change', (e) => showEnvFile(e.target.value));
$('#envText').addEventListener('input', updateEnvHint);
$('#envSave').addEventListener('click', saveEnv);
$('#envReload').addEventListener('click', () => runEnv(envState.id));
$('#envBackup').addEventListener('click', loadEnvBackup);
$('#proxySend').addEventListener('click', sendProxy);
$('#proxyPath').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendProxy();
});

/* ------------------------------------------------------------------ *
 * 快速查找（Ctrl+K）
 *
 * 台账 180+ 个项目，靠滚动找太慢。这里做的是命令面板：
 *   输入 → 模糊匹配（名称 / 路径 / 分支 / 端口，空格分词）→ ↑↓ 选 → Enter 定位到卡片
 *   Shift+Enter 直接打开服务页；空输入时先给收藏和最近用过的
 * ------------------------------------------------------------------ */

const palette = { open: false, items: [], index: 0 };

function paletteCandidates(q) {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);

  // 没输入时：收藏 → 最近用过 → 正在运行
  if (!terms.length) {
    const seen = new Set();
    const out = [];
    const push = (id) => {
      if (seen.has(id)) return;
      const s = state.services.find((x) => x.id === id);
      if (!s) return;
      seen.add(id);
      out.push(s);
    };
    state.fav.forEach(push);
    state.recent.forEach(push);
    state.services.filter((s) => ['running', 'starting', 'external'].includes(s.status)).forEach((s) => push(s.id));
    return out.slice(0, 12);
  }

  const scored = [];
  for (const s of state.services) {
    const name = String(s.name || '').toLowerCase();
    const hay = [s.name, s.desc, s.stack, s.dir, s.hub && s.hub.branch, s.port ? String(s.port) : '']
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    let score = 0;
    let ok = true;
    for (const t of terms) {
      if (!hay.includes(t)) {
        ok = false;
        break;
      }
      if (name.startsWith(t)) score += 6;
      else if (name.includes(t)) score += 4;
      else if (String(s.desc || '').toLowerCase().includes(t)) score += 2;
      else score += 1;
    }
    if (!ok) continue;
    if (['running', 'starting', 'external'].includes(s.status)) score += 3;
    if (isFav(s.id)) score += 2;
    scored.push([score, s]);
  }
  scored.sort((a, b) => b[0] - a[0] || String(a[1].name).localeCompare(String(b[1].name), 'zh-CN'));
  return scored.slice(0, 40).map((x) => x[1]);
}

/** 命中词高亮：先按关键词切分再逐段转义，避免把 <mark> 自己再次转义 */
function hlTerms(text, terms) {
  const t = String(text == null ? '' : text);
  if (!terms || !terms.length) return escapeHtml(t);
  const re = new RegExp('(' + terms.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'gi');
  return t
    .split(re)
    .map((part, i) => (i % 2 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part)))
    .join('');
}

function renderPalette() {
  const listEl = $('#paletteList');
  const footEl = $('#paletteFoot');
  const q = $('#paletteInput').value;
  const items = paletteCandidates(q);
  palette.items = items;
  if (palette.index > items.length - 1) palette.index = Math.max(0, items.length - 1);

  if (!items.length) {
    listEl.innerHTML = q.trim()
      ? '<div class="palette-empty">没有匹配的项目。试试项目名的片段、路径里的目录名，或端口号（如 9529）。</div>'
      : '<div class="palette-empty">输入项目名 / 路径片段 / 端口号开始查找。<br />收藏过的、最近操作过的项目会优先出现在这里。</div>';
    footEl.textContent = q.trim() ? `关键词：${q.trim()}` : '按项目名、路径、分支、端口都能搜';
    return;
  }

  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  listEl.innerHTML = items
    .map((s, i) => {
      const branch = s.hub && s.hub.branch ? s.hub.branch : '';
      const meta = [s.port ? `:${s.port}` : '端口未知', STATUS_TEXT[s.status] || s.status, branch].filter(Boolean).join(' · ');
      return `<div class="palette-row${i === palette.index ? ' active' : ''}" data-id="${s.id}" data-i="${i}">
        <span class="p-dot ${s.status}"></span>
        <div class="p-main"><b>${hlTerms(s.name, terms)}</b><span>${hlTerms(s.desc || '', terms)}</span></div>
        <span class="p-meta">${hlTerms(meta, terms)}</span>
        ${s.url ? `<span class="p-open" data-open="${s.id}" title="直接打开 ${escapeHtml(s.url)}">↗</span>` : ''}
      </div>`;
    })
    .join('');
  footEl.textContent = `${items.length} 个结果 · ↑↓ 选择 · Enter 定位到卡片 · Shift+Enter 打开服务页`;
  const active = listEl.querySelector('.palette-row.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function openPalette(initial) {
  palette.open = true;
  palette.index = 0;
  $('#palette').hidden = false;
  $('#paletteMask').hidden = false;
  const input = $('#paletteInput');
  input.value = initial || '';
  renderPalette();
  input.focus();
  input.select();
}

function closePalette() {
  palette.open = false;
  $('#palette').hidden = true;
  $('#paletteMask').hidden = true;
}

function movePalette(delta) {
  if (!palette.items.length) return;
  palette.index = (palette.index + delta + palette.items.length) % palette.items.length;
  renderPalette();
}

function paletteActivate(svc, openInstead) {
  if (!svc) return;
  closePalette();
  touchRecent(svc.id);
  if (openInstead) {
    api(`/api/services/${encodeURIComponent(svc.id)}/open`, 'POST').then((r) => toast(r.message, r.ok === false ? 'err' : 'ok'));
    return;
  }
  focusCard(svc.id);
}

/** 定位到卡片：必要时清掉筛选项、展开分组、滚动并高亮 */
function focusCard(id) {
  let ref = cardRefs.get(id);
  if (!ref) {
    state.query = '';
    state.filter = 'all';
    $('#svcSearch').value = '';
    document.querySelectorAll('#statusChips .chip').forEach((c) => c.classList.toggle('active', c.dataset.filter === 'all'));
    render();
    ref = cardRefs.get(id);
  }
  if (!ref) return toast('卡片没找到，可能刚被台账同步掉了；点「同步台账」再试', 'err');
  const section = ref.root.closest('.group');
  if (section && section.classList.contains('collapsed')) {
    section.classList.remove('collapsed');
    state.collapsed.delete(section.dataset.group);
    saveCollapsed();
    syncToggleLabel();
  }
  ref.root.scrollIntoView({ block: 'center', behavior: 'smooth' });
  ref.root.classList.add('flash');
  setTimeout(() => ref.root.classList.remove('flash'), 1800);
}

$('#btnFind').addEventListener('click', () => openPalette());
$('#paletteClose').addEventListener('click', closePalette);
$('#paletteMask').addEventListener('click', closePalette);
$('#paletteInput').addEventListener('input', () => {
  palette.index = 0;
  renderPalette();
});
$('#paletteInput').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    movePalette(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    movePalette(-1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    paletteActivate(palette.items[palette.index], e.shiftKey);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closePalette();
  }
});
$('#paletteList').addEventListener('click', (e) => {
  const openBtn = e.target.closest('[data-open]');
  if (openBtn) {
    const svc = state.services.find((s) => s.id === openBtn.dataset.open);
    return paletteActivate(svc, true);
  }
  const row = e.target.closest('.palette-row');
  if (!row) return;
  const svc = state.services.find((s) => s.id === row.dataset.id);
  paletteActivate(svc, false);
});
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  // Ctrl+K 是约定俗成的命令面板快捷键；Ctrl+F 留给浏览器自己的页内查找
  if (mod && k === 'k') {
    e.preventDefault();
    if (palette.open) closePalette();
    else openPalette();
  }
  // 配置抽屉开着时 Ctrl+S 就是「保存并热重载」，别让浏览器弹「保存网页」
  if (mod && k === 's' && cfg.open) {
    e.preventDefault();
    saveConfig();
  }
});

/* ------------------------------------------------------------------ *
 * 配置抽屉：直接改 services.json，保存后热重载
 *
 * 后端 PUT /api/config 会校验 + 备份 + 原子写 + 重算 env/node/source/override，
 * 所以「保存并热重载」等于改完立刻生效，不用重启面板（端口/监听地址/日志目录除外）。
 * 前端自己先 parse 一遍不是为了替代后端校验，而是为了在编辑器里直接定位到出错行列。
 * ------------------------------------------------------------------ */

const cfg = { open: false, saved: '', snap: null, busy: false };
const cfgText = $('#cfgText');

const cfgDirty = () => cfgText.value !== cfg.saved;

function cfgHint(text, kind) {
  const el = $('#cfgHint');
  el.textContent = text;
  el.className = `cfg-hint${kind ? ` ${kind}` : ''}`;
}

function updateCfgHint() {
  if (cfg.busy) return cfgHint('保存中…');
  if (cfgDirty()) return cfgHint('有未保存的修改 · Ctrl+S 保存', 'dirty');
  return cfgHint('与磁盘一致');
}

/** JSON 报错只说 “position 1234”，换算成行列并把光标挪过去，才知道该改哪 */
function cfgJsonError(err) {
  const msg = String((err && err.message) || err);
  const m = /position (\d+)/.exec(msg);
  let where = '';
  if (m) {
    const p = Number(m[1]);
    const before = cfgText.value.slice(0, p);
    const line = before.split('\n').length;
    const col = p - before.lastIndexOf('\n');
    where = `第 ${line} 行第 ${col} 列：`;
    cfgText.focus();
    cfgText.setSelectionRange(p, Math.min(p + 1, cfgText.value.length));
  }
  cfgText.classList.add('bad');
  cfgHint(`${where}JSON 语法错误 —— ${msg}`, 'bad');
  toast(`JSON 写错了：${where || ''}检查逗号和引号`, 'err');
}

function renderCfgEffective(r) {
  const e = (r && r.effective) || {};
  const node = e.node || {};
  const rows = [
    ['面板监听', `${e.bindHost || '—'}:${e.runningPort || '—'}`, ''],
    ['服务数量', `${e.serviceCount ?? 0} 个${e.overrideCount ? ` · ${e.overrideCount} 条 override` : ''}`, ''],
    ['日志目录', e.logDir || '.logs', ''],
    ['JAVA', e.javaHome || '未设置', e.javaHome ? '' : 'miss'],
    ['可用 JDK', (e.jdks || []).length ? e.jdks.map((j) => j.version).join(' / ') : '未探测到', (e.jdks || []).length ? 'ok' : 'miss'],
    ['已装 Node', (node.installed || []).length ? node.installed.join(' / ') : '未探测到 nvm', (node.installed || []).length ? 'ok' : 'miss'],
    ['MAVEN', e.mavenHome || '未设置', e.mavenHome ? '' : 'miss'],
    ['降级 Node', node.available ? String(node.legacyVersion || '已就绪') : `不可用（${node.legacyVersion || '未配置'}）`, node.available ? 'ok' : 'miss'],
  ];
  $('#cfgEffective').innerHTML = rows
    .map(([k, v, cls]) => `<div class="cfg-kv-row"><span>${k}</span><b class="${cls}">${escapeHtml(String(v))}</b></div>`)
    .join('');

  const src = (r && r.effective && r.effective.source) || {};
  const notes = [];
  notes.push('保存后 env / node / source / overrides 立刻重算；正在跑的服务不受影响，下次启动才用新值。');
  notes.push('managerPort / managerHost / logDir 烧在进程里，改了要重启面板。');
  if (src.type === 'hub') {
    notes.push(`数据源：project-hub 台账 ${src.url || ''}${src.kept ? `（当前 ${src.kept} 个项目）` : ''}`);
  } else {
    notes.push('数据源：本地 services 数组（source.type = local）');
  }
  if (r && r.backupAt) notes.push(`上次保存前的备份：${new Date(r.backupAt).toLocaleString()}`);
  else notes.push('还没保存过，暂无备份（第一次保存会自动生成 services.json.bak）');
  $('#cfgNotes').innerHTML = notes.map((t) => `<li>${escapeHtml(t)}</li>`).join('');
}

async function loadConfig() {
  const r = await api('/api/config');
  if (!r || r.ok === false) return toast((r && r.message) || '读取配置失败', 'err');
  cfg.snap = r;
  cfg.saved = r.text || '';
  cfgText.value = cfg.saved;
  cfgText.scrollTop = 0;
  cfgText.classList.remove('bad');
  $('#configPath').textContent = r.path || 'services.json';
  renderCfgEffective(r);
  updateCfgHint();
}

function fillCfgGenSelect() {
  const el = $('#cfgGenSvc');
  if (!el) return;
  const prev = el.value;
  const list = state.services.filter((s) => s.command || s.hubId);
  el.innerHTML = list.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join('');
  if (prev && list.some((s) => s.id === prev)) el.value = prev;
}

/** 按选中项目生成一段能直接粘进 overrides 的 JSON（键用台账 id，最稳） */
function cfgSnippet() {
  const id = $('#cfgGenSvc').value;
  const s = state.services.find((x) => x.id === id);
  if (!s) return { text: '先选一个项目，再点「生成片段」', hint: '' };
  const key = s.hubId || s.id;
  const port = Number(s.port) || 0;
  const cmd = s.command || '';
  const first = { name: '本地', command: cmd };
  const alt = { name: '另一套', command: cmd };
  if (port) {
    first.port = port;
    alt.port = port + 1;
  }
  const java = isJavaService(s);
  if (java) {
    first.jdk = '17';
    alt.jdk = '8';
  }
  const fe = isFrontendService(s);
  if (fe && state.nodes.length) {
    first.node = state.nodes[state.nodes.length - 1].version; // 最新装的
    alt.node = state.nodes[0].version; // 最旧的
  }
  const body = { overrides: { [key]: { profiles: [first, alt], defaultProfile: first.name } } };
  return {
    text: JSON.stringify(body, null, 2),
    hint: (java ? '两个档位都带了 jdk，改成你本机的版本（见上方「可用 JDK」）。' : '') +
      (fe ? '两个档位都带了 node，改成 nvm 里装的版本（见上方「已装 Node」）。' : '') +
      '把「另一套」的命令/端口改成你要的；只要一套就把第二项删掉。defaultProfile 决定点「启动」时用哪套。',
  };
}

async function restoreConfigBackup() {
  const r = await api('/api/config?backup=1');
  if (!r || r.ok === false) return toast((r && r.message) || '没有可用备份', 'err');
  const when = r.mtime ? new Date(r.mtime).toLocaleString() : '';
  if (!confirm(`把编辑器内容换成上次保存前的备份${when ? `（${when}）` : ''}？\n\n替换后还要点「保存并热重载」才会真正生效。`)) return;
  cfgText.value = r.text || '';
  cfgText.scrollTop = 0;
  cfgText.classList.remove('bad');
  updateCfgHint();
  toast('已载入备份，确认无误后点「保存并热重载」');
}

function formatConfig() {
  try {
    cfgText.value = `${JSON.stringify(JSON.parse(cfgText.value), null, 2)}\n`;
    cfgText.classList.remove('bad');
    updateCfgHint();
  } catch (err) {
    cfgJsonError(err);
  }
}

async function saveConfig() {
  if (cfg.busy) return;
  const text = cfgText.value;
  if (!text.trim()) return cfgHint('编辑器是空的，先用「重新读取」拉回磁盘内容', 'bad');
  try {
    JSON.parse(text);
  } catch (err) {
    return cfgJsonError(err);
  }
  cfg.busy = true;
  cfgText.classList.remove('bad');
  updateCfgHint();
  try {
    const r = await api('/api/config', 'PUT', { text });
    if (!r || r.ok === false) {
      cfgHint((r && r.message) || '保存失败', 'bad');
      if (r && r.errors && r.errors.length > 1) toast(r.errors.slice(1, 3).join('；'), 'err');
      return;
    }
    cfg.snap = r;
    cfg.saved = text;
    renderCfgEffective(r);
    toast(r.message || '已保存并热重载', r.warnings && r.warnings.length ? undefined : 'ok');
    await refresh();
  } catch (err) {
    cfgHint(`保存失败：${err.message}`, 'bad');
  } finally {
    cfg.busy = false;
    updateCfgHint();
  }
}

async function openConfig() {
  $('#configDrawer').classList.add('open');
  $('#configDrawer').setAttribute('aria-hidden', 'false');
  $('#configMask').hidden = false;
  cfg.open = true;
  fillCfgGenSelect();
  await loadConfig();
  cfgText.focus();
  // focus() 会把光标挪到末尾并自动滚到底，这里拉回开头，否则一打开就是文件尾巴
  cfgText.setSelectionRange(0, 0);
  cfgText.scrollTop = 0;
}

function closeConfig() {
  if (cfgDirty() && !confirm('配置里还有没保存的修改，确认关闭？')) return;
  cfg.open = false;
  $('#configDrawer').classList.remove('open');
  $('#configDrawer').setAttribute('aria-hidden', 'true');
  $('#configMask').hidden = true;
}

$('#btnConfig').addEventListener('click', openConfig);
$('#configClose').addEventListener('click', closeConfig);
$('#configMask').addEventListener('click', closeConfig);
$('#cfgSave').addEventListener('click', saveConfig);
$('#cfgReload').addEventListener('click', async () => {
  if (cfgDirty() && !confirm('丢弃编辑，重新从磁盘读取？')) return;
  await loadConfig();
  toast('已重新读取磁盘上的配置');
});
$('#cfgBackup').addEventListener('click', restoreConfigBackup);
$('#cfgFormat').addEventListener('click', formatConfig);
$('#cfgGenMake').addEventListener('click', () => {
  const { text, hint } = cfgSnippet();
  $('#cfgSample').textContent = text;
  if (hint) toast(hint);
});
$('#cfgGenCopy').addEventListener('click', async () => {
  const text = $('#cfgSample').textContent;
  if (!text || text.startsWith('选一个项目') || text.startsWith('先选一个项目')) return toast('先生成片段', 'err');
  const ok = await copyText(text);
  toast(ok ? '片段已复制，粘进 overrides 里' : '复制失败，手动选中复制吧', ok ? 'ok' : 'err');
});
cfgText.addEventListener('input', () => {
  cfgText.classList.remove('bad');
  updateCfgHint();
});

/* ------------------------------------------------------------------ *
 * 工作台 / 场景：把常用服务按依赖顺序编成一组，一键启停
 *
 * 顺序 = 依赖顺序：启动按正序（DB/后端在前，前端在后），停止按逆序。
 * 每项可钉一个启动档位。数据在后端 scenes.json，改完立即生效。
 * 一键启停是异步任务，提交后轮询进度，不阻塞页面。
 * ------------------------------------------------------------------ */

const sceneState = {
  open: false,
  editId: null, // 当前在编辑的场景 id；null 表示左侧没选中
  draft: null, // 编辑中的副本，避免边改边污染 state.scenes
  dirty: false,
  job: null, // 正在跟踪的任务进度
  pollTimer: null,
};

function sceneById(id) {
  return state.scenes.find((s) => s.id === id) || null;
}

const SCENE_STATUS_TEXT = {
  running: '运行中',
  starting: '启动中',
  stopping: '停止中',
  stopped: '已停止',
  error: '异常',
  external: '外部',
  missing: '已从台账消失',
};

function sceneDotClass(status) {
  if (status === 'running' || status === 'external') return 'run';
  if (status === 'starting' || status === 'stopping') return 'mid';
  if (status === 'error' || status === 'missing') return 'err';
  return '';
}

/** 顶栏下方那一条：每个场景一张卡，显示成员状态 + 启动/停止 */
function renderSceneBar() {
  const bar = $('#sceneBar');
  const scenes = state.scenes || [];
  if (!scenes.length) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const list = $('#sceneList');
  list.innerHTML = scenes
    .map((sc) => {
      const items = sc.items || [];
      const live = items.filter((i) => ['running', 'starting', 'external'].includes(i.status)).length;
      const ready = live === items.length && items.length > 0;
      const members = items
        .map(
          (i) =>
            `<span class="scene-member" title="${escapeHtml(i.name || i.id)}">` +
            `<i class="dot ${sceneDotClass(i.status)}"></i><span>${escapeHtml(i.name || i.id)}</span>` +
            (i.profile ? `<small>${escapeHtml(i.profile)}</small>` : '') +
            (i.jdk ? `<small>JDK${escapeHtml(i.jdk)}</small>` : '') +
            (i.node ? `<small>v${escapeHtml(i.node)}</small>` : '') +
            `</span>`
        )
        .join('');
      const job = sceneState.job && sceneState.job.sceneId === sc.id ? sceneState.job : null;
      let extra = '';
      if (job) {
        const busy = job.status === 'running';
        const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
        const res = job.results
          .map((r) => `<div><b class="${r.ok ? 'ok' : 'no'}">${r.ok ? '✓' : '✗'}</b> ${escapeHtml(r.name)}：${escapeHtml(r.message || '')}${r.note ? `（${escapeHtml(r.note)}）` : ''}</div>`)
          .join('');
        extra =
          `<div class="scene-progress${busy ? '' : ' done'}"><i style="width:${pct}%"></i></div>` +
          (res ? `<div class="scene-result">${res}</div>` : '');
      }
      return `<div class="scene-card${ready ? ' running' : ''}" data-scene="${escapeHtml(sc.id)}">
        <div class="scene-card-top">
          <span class="scene-name">${escapeHtml(sc.name)}</span>
          <span class="scene-state${ready ? ' ready' : ''}">${live}/${items.length} 就绪</span>
        </div>
        ${items.length ? `<div class="scene-members">${members}</div>` : '<div class="scene-hint">还没有服务，点「管理场景」添加</div>'}
        <div class="scene-card-acts">
          <button class="btn primary tiny js-scene-start" data-id="${escapeHtml(sc.id)}" ${!items.length || job?.status === 'running' ? 'disabled' : ''}>启动整组</button>
          <button class="btn tiny ghost js-scene-stop" data-id="${escapeHtml(sc.id)}" ${!items.length || job?.status === 'running' ? 'disabled' : ''}>停止整组</button>
        </div>
        ${extra}
      </div>`;
    })
    .join('');
}

/** 本机 JDK 列表：卡片下拉 / 场景编辑共用；启动时拉一次即可 */
async function loadJdks() {
  try {
    const r = await api('/api/jdks');
    if (r && r.jdks) {
      state.jdks = r.jdks;
      state.globalJava = r.global || null;
      render(); // 让已挂载的卡片补上 JDK 下拉
    }
  } catch {
    /* JDK 列表拿不到就不显示下拉，不影响启停 */
  }
}

/** nvm 已装的 Node 版本：前端项目下拉用；启动时拉一次 */
async function loadNodes() {
  try {
    const r = await api('/api/nodes');
    if (r && r.nodes) {
      state.nodes = r.nodes;
      state.nvmRoot = r.root || null;
      render(); // 让已挂载的卡片补上 Node 下拉
    }
  } catch {
    /* 拿不到就不显示下拉，不影响启停 */
  }
}

async function loadScenes() {
  try {
    const r = await api('/api/scenes');
    if (r && r.scenes) {
      state.scenes = r.scenes;
      renderSceneBar();
      if (sceneState.open) renderSceneEdit();
    }
  } catch {
    /* 场景读不到不影响主面板 */
  }
}

async function applyScene(id, action) {
  const sc = sceneById(id);
  if (!sc) return;
  const skipRunning = action === 'start';
  const verb = action === 'start' ? '启动' : '停止';
  if (!confirm(`${verb}场景「${sc.name}」（${sc.items.length} 个服务）？\n\n` +
    (action === 'start'
      ? '按列表正序启动，已在运行的会跳过；后端首次编译可能要几分钟。'
      : '按列表逆序停止，前端先停、后端后停。'))) return;
  const r = await api('/api/scenes/apply', 'POST', { id, action, skipRunning });
  if (!r || r.ok === false) return toast((r && r.message) || '提交失败', 'err');
  sceneState.job = { id: r.jobId, sceneId: id, status: 'running', done: 0, total: sc.items.length, results: [] };
  renderSceneBar();
  toast(r.message, 'ok');
  pollSceneJob(r.jobId);
}

function pollSceneJob(jobId) {
  if (sceneState.pollTimer) clearInterval(sceneState.pollTimer);
  const tick = async () => {
    const r = await api(`/api/scenes/job?id=${encodeURIComponent(jobId)}`);
    if (!r || r.ok === false) {
      clearInterval(sceneState.pollTimer);
      sceneState.pollTimer = null;
      return;
    }
    sceneState.job = r.job;
    renderSceneBar();
    refresh(); // 顺带刷新卡片上的运行状态
    if (r.job.status !== 'running') {
      clearInterval(sceneState.pollTimer);
      sceneState.pollTimer = null;
      toast(`场景${r.job.action === 'start' ? '启动' : '停止'}完成：${r.job.results.filter((x) => x.ok).length}/${r.job.results.length} 成功`, r.job.ok ? 'ok' : 'err');
      sceneState.job = null;
      renderSceneBar();
      loadScenes();
    }
  };
  sceneState.pollTimer = setInterval(tick, 1000);
  tick();
}

$('#sceneList').addEventListener('click', (e) => {
  const start = e.target.closest('.js-scene-start');
  if (start) return applyScene(start.dataset.id, 'start');
  const stop = e.target.closest('.js-scene-stop');
  if (stop) return applyScene(stop.dataset.id, 'stop');
});

function sceneHint(text, kind) {
  const el = $('#sceneHintText');
  el.textContent = text || '';
  el.className = `cfg-hint${kind ? ` ${kind}` : ''}`;
}

/** 场景抽屉左侧列表 */
function renderSceneList() {
  const el = $('#sceneEditList');
  if (!state.scenes.length) {
    el.innerHTML = '<div class="scene-empty" style="padding:16px 4px">还没有场景，点上方「新建场景」。</div>';
    return;
  }
  el.innerHTML = state.scenes
    .map(
      (s) => `<div class="scene-list-item${s.id === sceneState.editId ? ' active' : ''}" data-id="${escapeHtml(s.id)}">
        <span>${escapeHtml(s.name)}</span><span class="sli-count">${(s.items || []).length} 项</span>
      </div>`
    )
    .join('');
}

/** 构建「添加服务」下拉里还没进场景的服务 */
function sceneAddOptions() {
  const inScene = new Set((sceneState.draft?.items || []).map((i) => i.id));
  return state.services.filter((s) => !inScene.has(s.id));
}

/** 场景抽屉右侧：名称/描述 + 有序成员行 + 添加入口 */
function renderSceneDetail() {
  const el = $('#sceneDetail');
  const d = sceneState.draft;
  if (!d) {
    el.innerHTML = '<div class="scene-empty">左侧选一个场景，或点「新建场景」。</div>';
    return;
  }
  const svcById = new Map(state.services.map((s) => [s.id, s]));
  const rows = d.items
    .map((it, idx) => {
      const svc = svcById.get(it.id);
      const name = svc ? svc.name : it.id;
      const status = svc ? svc.status : 'missing';
      const profiles = (svc && svc.profiles) || [];
      const profOpts = profiles.length
        ? `<select class="input profile-sel" data-i="${idx}"><option value="">（默认）</option>` +
          profiles.map((p) => `<option value="${escapeHtml(p.name)}"${it.profile === p.name ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('') +
          `</select>`
        : '<input class="input profile-sel" type="text" placeholder="档位名" value="' + escapeHtml(it.profile || '') + '" data-i="' + idx + '" />';
      const java = svc && isJavaService(svc);
      const jdkVersions = (state.jdks || []).map((j) => j.version);
      if (it.jdk && !jdkVersions.includes(String(it.jdk))) jdkVersions.unshift(String(it.jdk));
      const jdkOpts = java && jdkVersions.length
        ? `<select class="input jdk-sel" data-i="${idx}" title="这一项启动用的 JDK"><option value="">全局</option>` +
          jdkVersions.map((v) => `<option value="${escapeHtml(v)}"${String(it.jdk || '') === v ? ' selected' : ''}>JDK ${escapeHtml(v)}</option>`).join('') +
          `</select>`
        : '<span class="mstatus" title="非 Java 项目">—</span>';
      const fe = svc && isFrontendService(svc);
      const nodeVersions = (state.nodes || []).map((n) => n.version);
      if (it.node && !nodeVersions.includes(String(it.node))) nodeVersions.unshift(String(it.node));
      const sRec = svc && svc.nodeDecl && svc.nodeDecl.recommend ? svc.nodeDecl.recommend.version : null;
      const nodeOpts = fe && nodeVersions.length
        ? `<select class="input node-sel" data-i="${idx}" title="这一项启动用的 Node${sRec ? `；推荐 ${sRec}` : ''}"><option value="">默认</option>` +
          nodeVersions.map((v) => `<option value="${escapeHtml(v)}"${String(it.node || '') === v ? ' selected' : ''}>v${escapeHtml(v)}${v === sRec ? ' ★' : ''}</option>`).join('') +
          `</select>`
        : '<span class="mstatus" title="非前端项目">—</span>';
      return `<div class="scene-member-row" data-i="${idx}">
        <span class="ord">${idx + 1}</span>
        <span class="mname" title="${escapeHtml(svc ? svc.dir : '')}">${escapeHtml(name)}${svc && svc.port ? `<small>:${svc.port}</small>` : ''}</span>
        ${profOpts}
        ${jdkOpts}
        ${nodeOpts}
        <span class="mstatus ${status === 'running' || status === 'external' ? 'run' : ''}" title="${escapeHtml(SCENE_STATUS_TEXT[status] || status)}">${escapeHtml(SCENE_STATUS_TEXT[status] || status)}</span>
        <span>
          <button class="icon-btn js-member-up" data-i="${idx}" title="上移（更早启动）" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button class="icon-btn js-member-down" data-i="${idx}" title="下移" ${idx === d.items.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="icon-btn js-member-del" data-i="${idx}" title="移除">×</button>
        </span>
      </div>`;
    })
    .join('');

  const addable = sceneAddOptions();
  el.innerHTML = `
    <div class="scene-field">
      <label>场景名称</label>
      <input class="input" id="sceneNameInput" value="${escapeHtml(d.name)}" placeholder="例如：联调环境" />
    </div>
    <div class="scene-field">
      <label>说明（可选）</label>
      <input class="input" id="sceneDescInput" value="${escapeHtml(d.desc || '')}" placeholder="这个场景用来做什么" />
    </div>
    <div class="scene-section-title">服务顺序 <span class="scene-tip">启动从上到下，停止从下到上；拖动用 ↑↓</span></div>
    <div class="scene-member-rows">${rows || '<div class="scene-empty" style="padding:14px">还没有服务，在下面添加。</div>'}</div>
    <div class="scene-add-row">
      <input class="input" id="sceneAddInput" placeholder="添加服务：输入名称 / 路径 / 端口，回车加入" autocomplete="off" />
    </div>
    <div class="scene-add-menu" id="sceneAddMenu" hidden></div>
    <div class="scene-detail-foot">
      <button class="btn primary tiny" id="sceneSaveOne">保存这个场景</button>
      <button class="btn tiny ghost" id="sceneRevert">撤销改动</button>
      <button class="btn tiny ghost danger-text js-scene-del-one" data-id="${escapeHtml(d.id)}">删除场景</button>
    </div>`;
  sceneHint(sceneState.dirty ? '有未保存的修改' : '与磁盘一致', sceneState.dirty ? 'dirty' : '');
}

function selectScene(id) {
  const sc = sceneById(id);
  if (!sc) return;
  sceneState.editId = id;
  sceneState.draft = JSON.parse(JSON.stringify(sc));
  sceneState.dirty = false;
  renderSceneList();
  renderSceneDetail();
}

function markSceneDirty() {
  sceneState.dirty = true;
  sceneHint('有未保存的修改 · Ctrl+S 保存', 'dirty');
}

function newScene() {
  const id = `sc-${Date.now().toString(36)}`;
  sceneState.draft = { id, name: '新场景', desc: '', items: [] };
  sceneState.editId = id;
  sceneState.dirty = true;
  renderSceneList();
  renderSceneDetail();
  const input = $('#sceneNameInput');
  if (input) {
    input.focus();
    input.select();
  }
}

/** 按 kind 快速建三个场景：后端 / 前端 / 有打包命令的。老手一键就有起点。 */
async function quickScenes() {
  if (!confirm('快速创建 3 个场景：后端服务、前端应用、可打包项目？\n（已存在的同名场景会被跳过，不会覆盖）')) return;
  const groups = [
    { name: '后端服务', desc: '后端优先启动，端口就绪后再起前端', match: (s) => s.group === '后端服务' },
    { name: '前端应用', desc: '开发服务器联调', match: (s) => s.group === '前端应用' },
    { name: '可打包项目', desc: '一键逐个打包（打包本身不按场景跑，这里仅作分组）', match: (s) => s.build && s.build.supported },
  ];
  const existing = new Set(state.scenes.map((s) => s.name));
  let added = 0;
  for (const g of groups) {
    if (existing.has(g.name)) continue;
    const items = state.services.filter(g.match).slice(0, 60).map((s) => ({ id: s.id, profile: null, jdk: null, node: null }));
    state.scenes.push({ id: `sc-${Date.now().toString(36)}-${added}`, name: g.name, desc: g.desc, items });
    added += 1;
  }
  if (!added) return toast('这 3 个场景都已存在，没有新增', 'err');
  await saveAllScenes();
  toast(`已创建 ${added} 个场景`, 'ok');
}

/** 把 state.scenes 整体写回后端 */
async function saveAllScenes() {
  const r = await api('/api/scenes', 'PUT', { scenes: state.scenes });
  if (!r || r.ok === false) {
    toast((r && r.message) || '保存失败', 'err');
    return false;
  }
  state.scenes = r.scenes || state.scenes;
  renderSceneBar();
  return true;
}

async function saveSceneOne() {
  if (!sceneState.draft) return;
  const name = ($('#sceneNameInput')?.value || '').trim();
  if (!name) return toast('场景名称不能为空', 'err');
  sceneState.draft.name = name;
  sceneState.draft.desc = ($('#sceneDescInput')?.value || '').trim();
  const idx = state.scenes.findIndex((s) => s.id === sceneState.draft.id);
  if (idx >= 0) state.scenes[idx] = JSON.parse(JSON.stringify(sceneState.draft));
  else state.scenes.push(JSON.parse(JSON.stringify(sceneState.draft)));
  const ok = await saveAllScenes();
  if (ok) {
    sceneState.dirty = false;
    selectScene(sceneState.draft.id);
    toast('场景已保存', 'ok');
  }
}

async function deleteSceneOne(id) {
  const sc = sceneById(id);
  if (!sc) return;
  if (!confirm(`删除场景「${sc.name}」？只删场景定义，不影响服务本身。`)) return;
  state.scenes = state.scenes.filter((s) => s.id !== id);
  await saveAllScenes();
  sceneState.editId = null;
  sceneState.draft = null;
  sceneState.dirty = false;
  renderSceneList();
  renderSceneDetail();
  toast('场景已删除', 'ok');
}

function openSceneDrawer() {
  $('#sceneDrawer').classList.add('open');
  $('#sceneDrawer').setAttribute('aria-hidden', 'false');
  $('#sceneMask').hidden = false;
  sceneState.open = true;
  loadScenes().then(() => {
    if (state.scenes.length) selectScene(state.scenes[0].id);
  });
}

function closeSceneDrawer() {
  if (sceneState.dirty && !confirm('场景有未保存的修改，确认关闭？')) return;
  sceneState.open = false;
  $('#sceneDrawer').classList.remove('open');
  $('#sceneDrawer').setAttribute('aria-hidden', 'true');
  $('#sceneMask').hidden = true;
}

$('#btnSceneEdit').addEventListener('click', openSceneDrawer);
$('#sceneClose').addEventListener('click', closeSceneDrawer);
$('#sceneMask').addEventListener('click', closeSceneDrawer);
$('#sceneNew').addEventListener('click', newScene);
$('#sceneQuick').addEventListener('click', quickScenes);
$('#sceneReload').addEventListener('click', async () => {
  if (sceneState.dirty && !confirm('丢弃未保存的修改，重新从磁盘读取？')) return;
  await loadScenes();
  sceneState.editId = null;
  sceneState.draft = null;
  sceneState.dirty = false;
  renderSceneList();
  renderSceneDetail();
  toast('已重新读取 scenes.json');
});
$('#sceneBackup').addEventListener('click', async () => {
  const r = await api('/api/scenes/backup');
  if (!r || r.ok === false) return toast((r && r.message) || '没有备份', 'err');
  if (!confirm('把场景替换成上次保存前的备份 scenes.json.bak？\n替换后还要点「保存这个场景」才会生效。')) return;
  try {
    const parsed = JSON.parse(r.text);
    state.scenes = Array.isArray(parsed.scenes) ? parsed.scenes : [];
    sceneState.editId = null;
    sceneState.draft = null;
    sceneState.dirty = true;
    renderSceneBar();
    renderSceneList();
    renderSceneDetail();
    sceneHint('已载入备份，确认后保存', 'dirty');
  } catch {
    toast('备份文件不是合法 JSON', 'err');
  }
});

$('#sceneEditList').addEventListener('click', (e) => {
  const item = e.target.closest('.scene-list-item');
  if (!item) return;
  if (sceneState.dirty && !confirm('当前场景有未保存的修改，切换会丢弃它。继续？')) return;
  selectScene(item.dataset.id);
});

/** 成员行内的交互：档位、上移、下移、删除 */
function syncDraftFromInputs() {
  if (!sceneState.draft) return;
  const name = $('#sceneNameInput');
  const desc = $('#sceneDescInput');
  if (name) sceneState.draft.name = name.value;
  if (desc) sceneState.draft.desc = desc.value;
  $('#sceneDetail').querySelectorAll('.profile-sel').forEach((sel) => {
    const i = Number(sel.dataset.i);
    if (sceneState.draft.items[i]) sceneState.draft.items[i].profile = sel.value || null;
  });
  $('#sceneDetail').querySelectorAll('.jdk-sel').forEach((sel) => {
    const i = Number(sel.dataset.i);
    if (sceneState.draft.items[i]) sceneState.draft.items[i].jdk = sel.value || null;
  });
  $('#sceneDetail').querySelectorAll('.node-sel').forEach((sel) => {
    const i = Number(sel.dataset.i);
    if (sceneState.draft.items[i]) sceneState.draft.items[i].node = sel.value || null;
  });
}

$('#sceneDetail').addEventListener('change', (e) => {
  if (e.target.closest('.profile-sel') || e.target.closest('.jdk-sel') || e.target.closest('.node-sel') || e.target.id === 'sceneNameInput' || e.target.id === 'sceneDescInput') {
    syncDraftFromInputs();
    markSceneDirty();
  }
});
$('#sceneDetail').addEventListener('click', (e) => {
  const up = e.target.closest('.js-member-up');
  const down = e.target.closest('.js-member-down');
  const del = e.target.closest('.js-member-del');
  const delOne = e.target.closest('.js-scene-del-one');
  if (delOne) return deleteSceneOne(delOne.dataset.id);
  if (!up && !down && !del) return;
  syncDraftFromInputs();
  const i = Number((up || down || del).dataset.i);
  const items = sceneState.draft.items;
  if (del) items.splice(i, 1);
  else if (up && i > 0) [items[i - 1], items[i]] = [items[i], items[i - 1]];
  else if (down && i < items.length - 1) [items[i + 1], items[i]] = [items[i], items[i + 1]];
  sceneState.dirty = true;
  renderSceneDetail();
});

/** 添加服务搜索框：模糊匹配，回车加入第一个 */
$('#sceneDetail').addEventListener('input', (e) => {
  if (e.target.id !== 'sceneAddInput') return;
  const q = e.target.value.trim().toLowerCase();
  const menu = $('#sceneAddMenu');
  if (!q) {
    menu.hidden = true;
    return;
  }
  const list = sceneAddOptions()
    .filter((s) => [s.name, s.desc, s.dir, s.stack, s.hub && s.hub.branch].filter(Boolean).join(' ').toLowerCase().includes(q))
    .slice(0, 12);
  menu.innerHTML = list.length
    ? list.map((s) => `<div class="scene-add-opt" data-id="${escapeHtml(s.id)}">${escapeHtml(s.name)}<small>${escapeHtml(s.desc || '')}</small></div>`).join('')
    : '<div class="scene-add-opt">没有匹配的服务</div>';
  menu.hidden = false;
});
function addSceneMember(id) {
  syncDraftFromInputs();
  if (!sceneState.draft) return;
  if (!sceneState.draft.items.some((i) => i.id === id)) {
    sceneState.draft.items.push({ id, profile: null, jdk: null, node: null });
    sceneState.dirty = true;
    renderSceneDetail();
    const input = $('#sceneAddInput');
    if (input) {
      input.value = '';
      input.focus();
    }
  }
}
$('#sceneDetail').addEventListener('click', (e) => {
  const opt = e.target.closest('.scene-add-opt');
  if (opt && opt.dataset.id) addSceneMember(opt.dataset.id);
});
$('#sceneDetail').addEventListener('keydown', (e) => {
  if (e.target.id !== 'sceneAddInput') return;
  if (e.key === 'Enter') {
    e.preventDefault();
    const first = $('#sceneAddMenu')?.querySelector('.scene-add-opt[data-id]');
    if (first) addSceneMember(first.dataset.id);
  } else if (e.key === 'Escape') {
    $('#sceneAddMenu').hidden = true;
  }
});

// 这两个按钮是 renderSceneDetail 动态生成的，用事件委托接，不能在初始化时直接绑
$('#sceneDetail').addEventListener('click', (e) => {
  if (e.target.closest('#sceneSaveOne')) {
    syncDraftFromInputs();
    saveSceneOne();
  } else if (e.target.closest('#sceneRevert')) {
    if (sceneState.editId) selectScene(sceneState.editId);
  }
});

document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 's' && sceneState.open && sceneState.draft) {
    e.preventDefault();
    syncDraftFromInputs();
    saveSceneOne();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sceneState.open && !palette.open) closeSceneDrawer();
});

/* ------------------------------------------------------------------ *
 * 启动
 * ------------------------------------------------------------------ */

// 支持 ?find=关键词 直接带着查询打开查找面板（也方便把某个项目的位置直接发给别人）
const initialFind = new URLSearchParams(location.search).get('find');

refresh().then(() => {
  startPolling();
  loadJdks();
  loadNodes();
  loadScenes();
  if (initialFind) openPalette(initialFind);
});
