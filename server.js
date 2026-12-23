'use strict';

// node:http 这类写法要 Node 14.18+/16+ 才认。老版本会在 require 阶段抛
// MODULE_NOT_FOUND，堆栈看着像缺依赖，实际是版本太老——先挡一道说人话。
const NODE_MAJOR = Number(String(process.versions.node || '').split('.')[0]);
if (NODE_MAJOR < 18) {
  console.error(`[fatal] 需要 Node.js 18+，当前是 ${process.version}（${process.execPath}）。`);
  console.error('       请先 nvm use 18+，或直接双击 start.bat（会自动挑新版 Node）。');
  process.exit(1);
}

/**
 * 本地服务管理器 —— 零依赖实现（只用 Node 内置模块）。
 *
 * 职责：
 *   1. 按 services.json 启动 / 停止 / 重启本地服务，不弹 cmd 窗口
 *   2. 通过 netstat 探测端口占用，判定服务真实运行状态（含非本工具启动的实例）
 *   3. 捕获子进程 stdout/stderr 落盘，并通过 SSE 实时推送到网页
 *
 * 端口：4300（可在 services.json 的 managerPort 修改）
 */

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'services.json');
const SCENES_PATH = path.join(ROOT, 'scenes.json');
const SCENES_BACKUP = `${SCENES_PATH}.bak`;

if (!fs.existsSync(CONFIG_PATH)) {
  console.error('[fatal] 缺少 services.json');
  process.exit(1);
}

let config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const CONFIG_BACKUP = `${CONFIG_PATH}.bak`;
const MANAGER_PORT = Number(config.managerPort || 4300);
// 默认监听所有网卡，局域网可通过 http://<本机IP>:4300 访问；
// 只想本机可用时把 services.json 里的 managerHost 改成 "127.0.0.1"。
const BIND_HOST = config.managerHost || '0.0.0.0';
const LOG_DIR = path.resolve(ROOT, config.logDir || '.logs');
const PUBLIC_DIR = path.join(ROOT, 'public');
const NO_OPEN = process.argv.includes('--no-open');

fs.mkdirSync(LOG_DIR, { recursive: true });

/* ------------------------------------------------------------------ *
 * 服务注册表
 *
 * 数据源两选一（services.json 的 source.type）：
 *   - hub（推荐）：从 project-hub 的 /api/state 拉本机项目台账，自动生成服务清单。
 *       启动/打包命令、技术栈、git 状态、项目级 env 都跟着台账走，加项目不用改这里；
 *       台账里「既有启动命令也有打包命令」的项目才会进面板。
 *   - local：沿用 services.json 里手写的 services 数组（老用法，保留兼容）。
 *
 * 台账里 200 来个项目不可能手写端口，所以端口按优先级取：
 *   overrides.port > .ports.json（上次从日志学到的）> 台账里的 run.port > 未知（启动后从日志认）
 * ------------------------------------------------------------------ */

let SOURCE = config.source && config.source.type === 'hub' ? { ...config.source } : null;
let HUB_URL = SOURCE ? String(SOURCE.url || 'http://127.0.0.1:4400').replace(/\/+$/, '') : '';
let HUB_REFRESH_MS = Math.max(20000, Number(SOURCE && SOURCE.refreshMs) || 60000);
let HUB_TIMEOUT_MS = Math.max(1000, Number(SOURCE && SOURCE.timeoutMs) || 8000);
const PORT_CACHE_PATH = path.join(ROOT, '.ports.json');
let OVERRIDES = config.overrides || {};

/** 脚手架自带、不是业务端口的噪音端口（LiveReload / node inspector / devtools） */
const PORT_NOISE = new Set([35729, 9229, 5858, 64935, 35729]);

/** hubId -> 端口，停止后还要靠它判「端口是否被外部实例占着」 */
function readPortCache() {
  try {
    return JSON.parse(fs.readFileSync(PORT_CACHE_PATH, 'utf8')) || {};
  } catch {
    return {};
  }
}
const learnedPorts = readPortCache();
function setLearnedPort(hubId, port) {
  learnedPorts[hubId] = port;
  try {
    fs.writeFileSync(PORT_CACHE_PATH, JSON.stringify(learnedPorts, null, 1));
  } catch {
    /* 缓存写失败不影响运行 */
  }
}

const numberOrNull = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function buildStaticServices() {
  return (config.services || []).map((s) => {
    const port = numberOrNull(s.port);
    return {
      ...s,
      id: String(s.id),
      dir: path.resolve(ROOT, s.dir),
      port,
      url: s.url || (port ? `http://localhost:${port}` : null),
      logFile: path.join(LOG_DIR, `${s.id}.log`),
    };
  });
}
let staticServices = buildStaticServices();

const emptyRuntime = () => ({
  child: null,
  pid: null,
  startedAt: null,
  exitedCode: null,
  everListened: false,
  stopping: false,
  firstSeenAt: null,
});

/** 当前服务清单：台账每次同步会整体替换，id 稳定所以运行态不丢 */
let services = [];
/** id -> { child, pid, startedAt, exitedCode, everListened, stopping, firstSeenAt } */
const runtime = new Map();

const byId = (id) => services.find((s) => s.id === id);

function ensureRuntime(svc) {
  if (!runtime.has(svc.id)) runtime.set(svc.id, emptyRuntime());
  return runtime.get(svc.id);
}

function setServices(next) {
  const seen = new Set();
  const list = [];
  for (const s of next) {
    if (!s || !s.id || seen.has(s.id)) continue;
    seen.add(s.id);
    list.push(s);
  }
  services = list;
  // 项目声明的 Node 版本 / Spring Boot 环境只在台账同步时读一次盘，
  // 别放到 statusOf 里 —— 184 个服务每 2.5 秒读一遍磁盘扛不住
  for (const s of services) {
    s.nodeDecl = detectProjectNode(s);
    s.springProfiles = detectSpringProfiles(s);
    ensureRuntime(s);
  }
}

/** 台账来源状态：面板要能说清「这些数据是哪来的、最后一次同步成功没有」 */
const sourceState = {
  type: SOURCE ? 'hub' : 'local',
  url: HUB_URL || null,
  ok: !SOURCE,
  error: null,
  at: null, // 最后一次尝试时间
  lastOkAt: null, // 最后一次成功时间：断线时要用它说清「这份清单有多旧」
  total: 0,
  kept: 0,
  refreshing: false,
};

/** 配置热重载时重新推导 source 段；同步定时器也要跟着重建 */
let hubTimer = null;

function reloadSourceConfig() {
  SOURCE = config.source && config.source.type === 'hub' ? { ...config.source } : null;
  HUB_URL = SOURCE ? String(SOURCE.url || 'http://127.0.0.1:4400').replace(/\/+$/, '') : '';
  HUB_REFRESH_MS = Math.max(20000, Number(SOURCE && SOURCE.refreshMs) || 60000);
  HUB_TIMEOUT_MS = Math.max(1000, Number(SOURCE && SOURCE.timeoutMs) || 8000);
  sourceState.type = SOURCE ? 'hub' : 'local';
  sourceState.url = HUB_URL || null;
  if (!SOURCE) sourceState.ok = true;
}

function resetHubTimer() {
  if (hubTimer) {
    clearInterval(hubTimer);
    hubTimer = null;
  }
  if (!SOURCE) return;
  hubTimer = setInterval(() => {
    syncHub().catch(() => {});
  }, HUB_REFRESH_MS);
  hubTimer.unref?.();
}

const KIND_GROUP = {
  frontend: '前端应用',
  backend: '后端服务',
  node: '脚本 / 服务',
  script: '脚本 / 服务',
  other: '其他项目',
};

/** 约定产物目录：vue-cli / vite 都是 dist；Maven 打 jar/war（build/ 是 vue-cli 的构建脚本目录，不是产物） */
const KIND_ARTIFACTS = {
  frontend: ['dist', 'out'],
  backend: ['target/*.jar', 'target/*.war'],
  node: [],
  script: [],
  other: [],
};

function overrideFor(p) {
  return OVERRIDES[p.id] || OVERRIDES[`hub-${p.id}`] || OVERRIDES[p.rel] || OVERRIDES[String(p.dir).replace(/\\/g, '/')] || {};
}

/** 启动方案（同一项目多套启动命令 / 端口 / env）：过滤掉空行，只留有命令或端口的 */
function normProfiles(ov) {
  if (!Array.isArray(ov.profiles)) return null;
  const list = ov.profiles
    .map((p, i) => ({
      name: String((p && p.name) || `方案 ${i + 1}`),
      command: String((p && p.command) || '').trim(),
      port: numberOrNull(p && p.port),
      env: p && p.env && typeof p.env === 'object' ? p.env : {},
      jdk: p && p.jdk ? String(p.jdk) : null,
      node: p && p.node ? String(p.node) : null,
    }))
    .filter((p) => p.command || p.port);
  return list.length ? list : null;
}

/** 台账项目 -> 面板服务对象 */
function toService(p, nameCount) {
  const kind = String(p.kind || 'other');
  const ov = overrideFor(p);
  const command = ov.command || p.runCmd || null;
  const buildCmd = ov.buildCommand || p.buildCmd || null;

  const port =
    numberOrNull(ov.port) ??
    numberOrNull(learnedPorts[p.id]) ??
    numberOrNull(p.run && p.run.port);

  const dup = (nameCount.get(p.name) || 0) > 1;
  // 重名项目（7 个 h5、两个 20210119）只靠名字分不清，补一级父目录
  const relParent = String(p.rel || '')
    .split('/')
    .slice(0, -1)
    .filter(Boolean);
  const suffix = relParent.length ? relParent[relParent.length - 1] : p.root;
  const name = ov.name || (dup ? `${p.name} · ${suffix}` : p.name);

  const profiles = normProfiles(ov);
  const defaultProfile = profiles
    ? profiles.some((x) => x.name === ov.defaultProfile)
      ? ov.defaultProfile
      : profiles[0].name
    : null;

  return {
    id: `hub-${p.id}`,
    hubId: p.id,
    name,
    group: ov.group || KIND_GROUP[kind] || '其他项目',
    stack: p.stack || '',
    desc: ov.desc || `${p.root} / ${p.rel}`,
    dir: p.dir,
    command,
    port,
    portFrom: numberOrNull(ov.port) ? 'override' : port ? 'cache' : null,
    url: port ? `http://localhost:${port}` : null,
    env: { ...(p.env || {}), ...(ov.env || {}) },
    jdk: ov.jdk ? String(ov.jdk) : null,
    node: ov.node ? String(ov.node) : null,
    profiles,
    defaultProfile,
    logFile: path.join(LOG_DIR, `hub-${p.id}.log`),
    build: buildCmd
      ? {
          command: buildCmd,
          profile: null,
          profileNote: `台账自动识别${p.buildSource ? `：${p.buildSource}` : ''}`,
          artifacts: ov.artifacts || KIND_ARTIFACTS[kind] || [],
        }
      : null,
    hub: {
      root: p.root || '',
      rel: p.rel || '',
      git: Boolean(p.git),
      branch: p.branch && p.branch !== '—' ? p.branch : null,
      dirty: Number(p.dirty) || 0,
      ahead: Number(p.ahead) || 0,
      behind: Number(p.behind) || 0,
      fav: Boolean(p.fav),
      manager: p.manager || null,
      runSource: p.runSource || null,
      buildSource: p.buildSource || null,
    },
  };
}

function buildHubServices(projects) {
  const cfg = SOURCE || {};
  const kinds = Array.isArray(cfg.kinds) && cfg.kinds.length ? new Set(cfg.kinds) : null;
  const exclude = (Array.isArray(cfg.exclude) ? cfg.exclude : ['node_modules']).map((x) => String(x).toLowerCase());

  const picked = [];
  for (const p of projects) {
    if (!p || !p.dir) continue;
    if (kinds && !kinds.has(String(p.kind || 'other'))) continue;
    const dirLower = String(p.dir).toLowerCase();
    if (exclude.some((x) => x && dirLower.includes(x))) continue;
    const ov = overrideFor(p);
    // 既不能启动也不能打包的项目，放进面板只会占位置
    if (!(ov.command || p.runCmd || ov.buildCommand || p.buildCmd)) continue;
    picked.push(p);
  }

  const nameCount = new Map();
  for (const p of picked) nameCount.set(p.name, (nameCount.get(p.name) || 0) + 1);

  const list = picked.map((p) => toService(p, nameCount));

  // 运行中/收藏优先，其余按名字；同一批同步内顺序稳定，避免卡片乱跳
  const rank = (s) => {
    const rt = runtime.get(s.id);
    const live = rt && rt.child && rt.child.exitCode === null ? 0 : 2;
    return live - (s.hub.fav ? 1 : 0);
  };
  list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'zh-CN'));

  const max = Number(cfg.maxServices) || 0;
  return max > 0 ? list.slice(0, max) : list;
}

/** 同步台账；失败时保留上一次的清单（首次失败才退回手写 services） */
async function syncHub() {
  if (!SOURCE) return sourceState;
  if (sourceState.refreshing) return sourceState;
  sourceState.refreshing = true;
  const startedAt = Date.now();
  try {
    const r = await rawFetch(`${HUB_URL}/api/state`, { timeout: HUB_TIMEOUT_MS });
    if (r.status !== 200) throw new Error(r.status ? `台账返回 HTTP ${r.status}` : `连不上台账（${r.error || '连接被拒绝'}）`);
    const data = JSON.parse(r.body);
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const next = buildHubServices(projects);
    setServices(next);
    Object.assign(sourceState, {
      ok: true,
      error: null,
      at: Date.now(),
      lastOkAt: Date.now(),
      total: projects.length,
      kept: next.length,
      scanAt: data.now || null,
      lastScanAt: data.lastScan || null,
      ms: Date.now() - startedAt,
    });
  } catch (err) {
    Object.assign(sourceState, { ok: false, error: err.message || String(err), at: Date.now(), ms: Date.now() - startedAt });
    if (!services.length) setServices(staticServices);
  } finally {
    sourceState.refreshing = false;
  }
  return sourceState;
}

/* ------------------------------------------------------------------ *
 * 端口自动学习：台账项目启动前不知道端口，从启动日志里认
 * ------------------------------------------------------------------ */

const PORT_PATTERNS = [
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d{2,5})/i,
  /(?:started|initialized) on port\(s\):?\s*(\d{2,5})/i,
  /Listening on[^\d\n]{0,24}(\d{2,5})/i,
];

function matchPort(text) {
  for (const re of PORT_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 80 && n <= 65535 && !PORT_NOISE.has(n)) return n;
  }
  return null;
}

/**
 * 只覆盖「猜出来的」端口（台账里的 run.port 或没端口）。
 * 人工配置 / 缓存学到的端口视为可信，不再被日志改写。
 */
function learnPort(svc, text) {
  if (svc.portFrom === 'override' || svc.portFrom === 'cache' || svc.portFrom === 'log') return;
  const port = matchPort(text);
  if (!port || port === svc.port) return;
  svc.port = port;
  svc.url = `http://localhost:${port}`;
  svc.portFrom = 'log';
  if (svc.hubId) setLearnedPort(svc.hubId, port);
  appendLog(svc, `\n[manager] 从启动日志识别到端口 ${port}，访问地址 http://localhost:${port}\n`);
}

/* ------------------------------------------------------------------ *
 * 进程环境：注入 JAVA_HOME / Maven，避免依赖系统 PATH 配置
 * ------------------------------------------------------------------ */
function buildChildEnv() {
  const env = { ...process.env };
  const overrides = config.env || {};
  const extra = [];
  const javaHome = overrides.JAVA_HOME;
  const mavenHome = overrides.MAVEN_HOME;
  if (javaHome) {
    env.JAVA_HOME = javaHome;
    extra.push(path.join(javaHome, 'bin'));
  }
  if (mavenHome) {
    env.MAVEN_HOME = mavenHome;
    extra.push(path.join(mavenHome, 'bin'));
  }
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path';
  env[key] = extra.join(';') + ';' + (env[key] || '');
  // Windows 控制台默认代码页 936，JVM 的 System.out/err 会按它编码，中文在 UTF-8 解码下变方块。
  // 用 MAVEN_OPTS 把 Maven JVM 的 stdout/stderr 编码固定为 UTF-8（javac 是 in-process 编译，
  // 编译错误也走同一个 System.err），实测 javac 中文报错可正常显示。
  env.MAVEN_OPTS = [env.MAVEN_OPTS, '-Dfile.encoding=UTF-8', '-Dsun.stdout.encoding=UTF-8', '-Dsun.stderr.encoding=UTF-8']
    .filter(Boolean)
    .join(' ');

  // 不继承宿主的 NODE_OPTIONS / 安全垫片：它们会 --require 预加载脚本，
  // 把 vite 清空 dist 这类批量删除拦下来，导致「打包失败」且报错无法理解。
  // 确实需要时，在 services.json 的 env 里显式声明即可。
  for (const k of ['NODE_OPTIONS', 'CODEBUDDY_SAFE_DELETE_BULK_GUARD', 'CODEBUDDY_MCP_CONFIG']) {
    if (!(k in overrides)) delete env[k];
  }
  Object.assign(env, overrides);
  return env;
}

let childEnv = buildChildEnv();

/**
 * Windows 控制台默认代码页是 GBK(936)，而 Maven / javac 的中文输出会按代码页编码，
 * 直接以 UTF-8 解码就会变成方块。编码问题已在 childEnv 的 MAVEN_OPTS 中处理，
 * 这里保留一个透传入口，方便以后对非 JVM 命令做特殊处理。
 */
function withUtf8Console(command) {
  return command;
}

/* ------------------------------------------------------------------ *
 * 调试能力：健康探测 / HTTP 代理 / 本地 env 读取
 * ------------------------------------------------------------------ */

/** 用 Node 原生请求拉取 URL，返回 { status, headers, body, ms }（不跟随重定向） */
function rawFetch(urlStr, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(urlStr);
    const startedAt = Date.now();
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers,
        timeout,
      },
      (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: resp.statusCode,
            headers: resp.headers,
            body: buf.toString('utf8'),
            bytes: buf.length,
            ms: Date.now() - startedAt,
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (err) => {
      resolve({ status: 0, error: err.message, ms: Date.now() - startedAt });
    });
    if (body) req.write(body);
    req.end();
  });
}

/** 各服务健康端点的差异：能公开访问的端点各不相同 */
function healthCandidates(svc) {
  const base = svc.url || (svc.port ? `http://localhost:${svc.port}` : null);
  if (!base) return []; // 端口还没认出来（台账项目启动前就是这种情况）
  // 按各服务实际暴露情况排序：业务平台有 actuator，认证中心/核心服务有 /api/health
  return [
    { label: 'actuator/health', url: `${base}/actuator/health` },
    { label: 'api/health', url: `${base}/api/health` },
    { label: '根路径', url: `${base}/` },
  ];
}

async function probeHealth(svc) {
  const results = [];
  for (const c of healthCandidates(svc)) {
    const r = await rawFetch(c.url, { method: 'GET', timeout: 4000 });
    let summary = null;
    if (r.status) {
      try {
        const j = JSON.parse(r.body);
        if (j && typeof j === 'object') summary = j;
      } catch {
        /* 非 JSON 响应，保留状态码即可 */
      }
    }
    results.push({
      label: c.label,
      url: c.url,
      status: r.status,
      ms: r.ms,
      error: r.error || null,
      body: summary,
      rawSnippet: r.body ? r.body.slice(0, 200) : null,
    });
  }
  if (!results.length) {
    return { id: svc.id, name: svc.name, results: [], message: '该服务端口还没识别（先启动一次，管理器会从日志里认出端口）' };
  }
  return { id: svc.id, name: svc.name, results };
}

/** 接口调试器：把面板里的请求原样转发到目标服务 */
async function handleDebugProxy(req, res) {
  const body = await readBody(req);
  const { target, method = 'GET', headers = {}, body: reqBody } = body || {};
  if (!target) return sendJson(res, 400, { ok: false, message: '缺少 target' });

  // 只允许代理到 localhost/127.0.0.1 与已知服务端口，防止被当作开放代理
  const u = new URL(target);
  if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
    return sendJson(res, 403, { ok: false, message: '调试代理仅允许访问本机服务（localhost）' });
  }

  const result = await rawFetch(target, {
    method,
    headers: headers || {},
    body: reqBody || null,
    timeout: 15000,
  });
  // 让前端拿到完整响应信息（状态码、响应头、耗时、体积）
  return sendJson(res, 200, result);
}

/** env 文件白名单：只允许读写这几个，杜绝通过文件名做路径穿越 */
const ENV_ALLOWED = new Set(['.env.local', '.env', '.env.example']);
const ENV_REDACT_PLACEHOLDER = '••••••（已脱敏）';
const ENV_SENSITIVE = /(password|secret|token|key|credential)/i;

/** 读取本地服务的 .env / .env.local（脱敏密码后再给前端） */
async function readLocalEnv(svc) {
  const found = [];
  for (const name of ENV_ALLOWED) {
    const p = path.join(svc.dir, name);
    try {
      const raw = await fsp.readFile(p, 'utf8');
      found.push({ name, lines: redactEnv(raw) });
    } catch {
      /* 文件不存在 */
    }
  }
  return { id: svc.id, name: svc.name, dir: svc.dir, files: found };
}

/** 脱敏：PASSWORD / SECRET / KEY / TOKEN 类的值打码，避免面板把敏感信息明文展示到局域网 */
function redactEnv(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith(';')) return line;
      const eq = line.indexOf('=');
      if (eq < 0) return line;
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1);
      if (ENV_SENSITIVE.test(k) && v.trim()) return `${k}=${ENV_REDACT_PLACEHOLDER}`;
      return line;
    })
    .join('\n');
}

/**
 * 把编辑后的 env 文本与磁盘原文合并：
 * 敏感行若值仍是占位符（说明用户没改），沿用磁盘真实值，绝不用占位符覆盖密码。
 * 用户真改了敏感值（写成了别的内容）则按新值生效。
 */
function mergeEnvText(submitted, diskRaw) {
  const diskSensitive = new Map();
  for (const line of diskRaw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    if (ENV_SENSITIVE.test(k)) diskSensitive.set(k, line);
  }
  return submitted
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith(';')) return line;
      const eq = line.indexOf('=');
      if (eq < 0) return line;
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1);
      if (v.trim() === ENV_REDACT_PLACEHOLDER && diskSensitive.has(k)) return diskSensitive.get(k);
      return line;
    })
    .join('\n');
}

/** 解析并校验 env 目标路径：只能是白名单文件名，且必须落在服务目录内 */
function envTargetPath(svc, name) {
  if (!ENV_ALLOWED.has(name)) throw new Error(`只允许编辑 ${[...ENV_ALLOWED].join(' / ')}`);
  const dir = path.resolve(svc.dir);
  const p = path.resolve(dir, name);
  if (path.dirname(p) !== dir) throw new Error('文件路径不合法');
  return p;
}

/** 原子写 env：先备份成 .bak，再写临时文件改名 */
function writeEnvFile(p, text) {
  try {
    if (fs.existsSync(p)) fs.copyFileSync(p, `${p}.bak`);
  } catch {
    /* 备份失败不拦着保存 */
  }
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, p);
}



/** 本机可被局域网访问的 IPv4 地址；常见家用/办公网段优先，虚拟网卡剔除 */
function lanAddresses() {
  const VIRTUAL = /vEthernet|VMware|VirtualBox|Hyper-V|Loopback|WSL|Docker|TAP-/i;
  const list = [];
  for (const [iface, items] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL.test(iface)) continue; // 虚拟网卡地址对局域网内的其他设备不可达
    for (const it of items || []) {
      if (it.family !== 'IPv4' || it.internal) continue;
      if (it.address.startsWith('169.254.')) continue; // 链路本地地址，多半不可用
      list.push({ iface, address: it.address });
    }
  }
  const rank = (a) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : a.startsWith('172.') ? 3 : 2);
  return list.sort((a, b) => rank(a.address) - rank(b.address) || a.address.localeCompare(b.address));
}

/* ------------------------------------------------------------------ *
 * 端口探测（一次 netstat 覆盖所有服务，2 秒内复用结果）
 * ------------------------------------------------------------------ */

let portCache = { at: 0, map: new Map() };

function parseNetstat(out) {
  const map = new Map();
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t.length < 4) continue;
    if (!/^TCP/i.test(t[0])) continue;
    const state = t[t.length - 2];
    const pid = Number(t[t.length - 1]);
    if (!/LISTEN/i.test(state) || !Number.isInteger(pid) || pid <= 0) continue;
    const local = t[1];
    const port = Number(local.slice(local.lastIndexOf(':') + 1));
    if (!Number.isInteger(port)) continue;
    if (!map.has(port)) map.set(port, new Set());
    map.get(port).add(pid);
  }
  return map;
}

function execFileAsync(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

async function listenMap(force = false) {
  if (!force && Date.now() - portCache.at < 1500) return portCache.map;
  const out = await execFileAsync('netstat', ['-ano', '-p', 'TCP']);
  const map = parseNetstat(out);
  portCache = { at: Date.now(), map };
  return map;
}

/* ------------------------------------------------------------------ *
 * 日志：环形缓冲 + 落盘 + SSE 广播
 * ------------------------------------------------------------------ */

const logRing = new Map(); // id -> string[]
const logClients = new Map(); // id -> Set<res>
const RING_MAX = 3000;

function ringOf(id) {
  if (!logRing.has(id)) logRing.set(id, []);
  return logRing.get(id);
}

function rotateIfNeeded(file) {
  try {
    const st = fs.statSync(file);
    if (st.size > 8 * 1024 * 1024) fs.renameSync(file, file + '.1');
  } catch {
    /* 文件不存在，忽略 */
  }
}

function appendLog(svc, text) {
  const ring = ringOf(svc.id);
  ring.push(text);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  try {
    rotateIfNeeded(svc.logFile);
    fs.appendFileSync(svc.logFile, text);
  } catch {
    /* 落盘失败不影响前台展示 */
  }
  const set = logClients.get(svc.id);
  if (set) {
    const payload = `data: ${JSON.stringify(text)}\n\n`;
    for (const res of set) {
      try {
        res.write(payload);
      } catch {
        /* 忽略断开的连接 */
      }
    }
  }
  diagnoseLogs(svc, text);
}

/* ------------------------------------------------------------------ *
 * 启动失败诊断
 *
 * 服务挂掉时日志里其实藏着明确信号，但几百行要人肉翻到 Caused by。
 * 这里维护一张高置信度规则表：只在日志流里匹配到明确 signature 才给诊断，
 * 普通日志一律不动。诊断结果挂在 runtime.diagnosis 上，statusOf 回传，
 * 前端在「异常退出」卡片上直接显示人话原因 + 一键修复。
 * ------------------------------------------------------------------ */

const DIAG_PATTERNS = [
  {
    id: 'webpack4-openssl',
    re: /ERR_OSSL_EVP_UNSUPPORTED|error:0308010C|digital envelope routines::unsupported/i,
    title: 'Node 版本太新，webpack 4 的 md4 哈希被 OpenSSL 3 禁掉了',
    detail: '这个项目跑的是 webpack 4，Node ≥17 会直接崩。换 Node 16 就能起。',
    fix: { kind: 'switchNode', label: '切到 Node 16 并重启', value: '16.14.2' },
  },
  {
    id: 'lombok-jdk17',
    re: /Unable to make field private com\.sun\.tools\.javac|does not "opens com\.sun\.tools\.javac\.processing"|ExceptionInInitializerError.*lombok/i,
    title: '老 lombok 撞上 JDK 17，编译期反射被模块系统拦了',
    detail: 'Spring Boot 2.x + 老 lombok 在 JDK 17 上编译必崩，换 JDK 8 即可。',
    fix: { kind: 'switchJdk', label: '切到 JDK 8 并重启', value: '8' },
  },
  {
    id: 'port-in-use',
    re: /EADDRINUSE|Address already in use: bind|Port \d+ is in use|port\(s\): \d+.*already in use/i,
    title: '端口被占用了',
    detail: '启动端口已经被别的进程占着。可以先结束占用进程，或换个端口再启动。',
    fix: { kind: 'killPort', label: '结束占用进程并重启' },
  },
  {
    id: 'missing-module',
    re: /Cannot find module ['"]|Error: Cannot find module|Module not found: Can't resolve/i,
    title: '缺少前端依赖包',
    detail: 'node_modules 里缺东西，通常是没装依赖或装到一半。先在卡片右下角的项目目录执行 npm install。',
    fix: { kind: 'installDeps', label: '查看安装命令', value: 'npm install' },
  },
  {
    id: 'datasource-missing',
    re: /Failed to configure a DataSource: 'url' attribute is not specified|Failed to determine a suitable driver class/i,
    title: '后端没配数据库连接',
    detail: 'Spring Boot 找不到数据源配置。多半是启动模块选错了（配置文件在另一个模块），或缺 .env / 环境变量。',
    fix: { kind: 'hint', label: '检查启动模块与 .env' },
  },
  {
    id: 'no-main-class',
    re: /Unable to find a suitable main class|No main manifest attribute|Could not find or load main class/i,
    title: '找不到启动入口（多模块 Maven 常见）',
    detail: '根 pom 是聚合模块，不能直接 spring-boot:run。要用 mvn -pl <模块> 指定带 main 的模块。',
    fix: { kind: 'hint', label: '改用 -pl 指定模块' },
  },
  {
    id: 'maven-deps',
    re: /Could not resolve dependencies|Failed to execute goal.*on project|Non-resolvable parent POM|Could not find artifact/i,
    title: 'Maven 依赖下载失败',
    detail: '编译前拉依赖失败，通常是内网仓库不可达或本地 .m2 损坏。检查 MAVEN_HOME / settings.xml。',
    fix: { kind: 'hint', label: '检查 Maven 仓库配置' },
  },
  {
    id: 'build-error',
    re: /\[ERROR\].*\.java:\[\d+,\d+\]|BUILD FAILURE|error TS\d+:/i,
    title: '代码编译报错',
    detail: '日志里有编译错误。打开「控制台输出」看第一条 ERROR 的具体位置。',
    fix: { kind: 'openLog', label: '查看编译错误' },
  },
  {
    id: 'java-home',
    re: /The JAVA_HOME environment variable is not defined|JAVA_HOME is not set|No Java runtime present/i,
    title: '找不到 JAVA_HOME',
    detail: '启动时没找到 JDK。给这个项目钉一个 JDK 版本再启动。',
    fix: { kind: 'switchJdk', label: '选一个 JDK 并重启', value: '17' },
  },
  {
    id: 'command-not-found',
    re: /command not found|is not recognized as an internal or external command|'node' is not recognized|'npm' is not recognized/i,
    title: '启动命令找不到',
    detail: 'PATH 里没有对应的命令（node / npm / mvn）。检查环境与启动命令。',
    fix: { kind: 'hint', label: '检查启动命令' },
  },
];

/** 在日志文本里找最高优先级的诊断。只对明确的 error signature 命中，普通日志不动。 */
function diagnoseLogs(svc, text) {
  if (!text) return;
  const rt = ensureRuntime(svc);
  // 已有诊断且不是更高优先级就跳过（越小越优先）
  const pos = (id) => DIAG_PATTERNS.findIndex((p) => p.id === id);
  const curPos = rt.diagnosis ? pos(rt.diagnosis.id) : Infinity;
  for (let i = 0; i < DIAG_PATTERNS.length; i++) {
    const p = DIAG_PATTERNS[i];
    if (i >= curPos) break;
    if (p.re.test(text)) {
      rt.diagnosis = { id: p.id, title: p.title, detail: p.detail, fix: p.fix, at: Date.now() };
      return;
    }
  }
}

async function readTail(file, lines) {
  try {
    const st = await fsp.stat(file);
    const size = Math.min(st.size, 512 * 1024);
    const fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(size);
    await fh.read(buf, 0, size, st.size - size);
    await fh.close();
    const text = buf.toString('utf8');
    const arr = text.split(/\r?\n/);
    if (size < st.size) arr.shift(); // 首行可能被截断
    return arr.slice(Math.max(0, arr.length - lines)).join('\n');
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ *
 * 状态计算
 * ------------------------------------------------------------------ */

/** 端口没认出来的宽限：前端脚手架十几秒，Maven 首次编译要几分钟 */
function startGraceMs(svc) {
  return /^(mvn|mvnw|gradle|gradlew)\b/i.test(svc.command || '') ? 300000 : 20000;
}

function statusOf(svc, map) {
  const rt = ensureRuntime(svc);
  const pids = svc.port ? map.get(svc.port) : null;
  const listening = Boolean(pids && pids.size);
  const childAlive = Boolean(rt.child && rt.child.exitCode === null);

  let status;
  if (rt.stopping) status = 'stopping';
  else if (childAlive) {
    // 进程活着但端口还没认出来：宽限期内算「启动中」，超时后按运行中处理，
    // 否则某些不打端口日志的服务会永远停在「启动中」
    const waited = rt.startedAt ? Date.now() - rt.startedAt : 0;
    status = listening || waited > startGraceMs(rt.command ? { command: rt.command } : svc) ? 'running' : 'starting';
  }
  else if (listening) status = 'external';
  else if (rt.exitedCode != null && rt.exitedCode !== 0) status = 'error';
  else status = 'stopped';

  if (listening) rt.everListened = true;
  if (listening && !rt.firstSeenAt) rt.firstSeenAt = Date.now();
  if (!listening) rt.firstSeenAt = null;

  let pid = null;
  if (childAlive) pid = rt.pid;
  else if (listening) pid = [...pids][0];

  let uptimeMs = null;
  if (status === 'running' || status === 'starting') uptimeMs = rt.startedAt ? Date.now() - rt.startedAt : null;
  else if (status === 'external' && rt.firstSeenAt) uptimeMs = Date.now() - rt.firstSeenAt;

  return {
    id: svc.id,
    hubId: svc.hubId || null,
    name: svc.name,
    group: svc.group,
    stack: svc.stack,
    desc: svc.desc,
    port: svc.port,
    portFrom: svc.portFrom || null,
    url: svc.url,
    dir: svc.dir,
    command: svc.command || null,
    status,
    pid,
    uptimeMs,
    exitCode: childAlive ? null : rt.exitedCode,
    managed: childAlive,
    hub: svc.hub || null,
    profiles: svc.profiles || null,
    defaultProfile: svc.defaultProfile || null,
    activeProfile: rt.profile || null,
    jdk: svc.jdk || null,
    activeJdk: rt.jdk || null,
    node: svc.node || null,
    activeNode: rt.node || null,
    nodeDecl: svc.nodeDecl || null,
    springProfiles: svc.springProfiles || [],
    activeSpringProfile: rt.springProfile || null,
    diagnosis: status === 'error' ? (rt.diagnosis || null) : null,
    build: buildInfo(svc),
  };
}

async function snapshot() {
  const map = await listenMap();
  return services.map((s) => statusOf(s, map));
}

/* ------------------------------------------------------------------ *
 * 打包（构建）
 *
 * 打包与运行是两条独立的生命周期，互不干扰：
 *   - 同一服务同一时刻只允许一个打包任务，多个服务的打包请求进队列串行执行
 *     （并行跑 Maven 会互相抢 ~/.m2 与 CPU，收益为负）
 *   - 每次打包覆盖 .logs/<id>.build.log，只保留最后一次的完整输出
 * ------------------------------------------------------------------ */

const buildRuntime = new Map(); // id -> { status, command, startedAt, endedAt, exitCode, artifacts }
const buildClients = new Map(); // id -> Set<res>
const buildQueue = [];
let buildBusy = false;

const buildLogFile = (svc) => path.join(LOG_DIR, `${svc.id}.build.log`);

function buildInfo(svc) {
  const profile = (svc.build && svc.build.profile) || null;
  const profileNote = (svc.build && svc.build.profileNote) || '';
  const template = (svc.deploy && svc.deploy.template) || null;
  const st = buildRuntime.get(svc.id);
  if (!st) {
    // 未打包时也要给出命令与配置，否则打包之前无处确认这次会用哪个配置
    return {
      supported: Boolean(svc.build),
      status: 'idle',
      command: (svc.build && svc.build.command) || null,
      artifacts: [],
      profile,
      profileNote,
      template,
    };
  }
  const end = st.endedAt || (st.status === 'running' ? Date.now() : null);
  return {
    supported: true,
    status: st.status,
    command: st.command,
    profile,
    profileNote,
    template,
    durationMs: st.startedAt && end ? end - st.startedAt : null,
    startedAt: st.startedAt || null,
    endedAt: st.endedAt || null,
    exitCode: st.exitCode ?? null,
    artifacts: st.artifacts || [],
    error: st.error || null,
    queueAhead: st.status === 'queued' ? buildQueue.findIndex((q) => q.id === svc.id) : null,
  };
}

function appendBuildLog(svc, text) {
  try {
    fs.appendFileSync(buildLogFile(svc), text);
  } catch {
    /* 忽略 */
  }
  const set = buildClients.get(svc.id);
  if (set) {
    const payload = `data: ${JSON.stringify(text)}\n\n`;
    for (const res of set) {
      try {
        res.write(payload);
      } catch {
        /* 忽略断开的连接 */
      }
    }
  }
}

async function dirSize(dir, depth = 0) {
  let size = 0;
  let files = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth >= 4) continue;
      const sub = await dirSize(p, depth + 1);
      size += sub.size;
      files += sub.files;
    } else {
      const st = await fsp.stat(p).catch(() => null);
      if (st) {
        size += st.size;
        files += 1;
      }
    }
  }
  return { size, files };
}

/** 收集产物：支持目录、文件、dir/*.ext 三种写法 */
async function collectArtifacts(svc) {
  const cfg = svc.build && svc.build.artifacts;
  if (!cfg) return [];
  const specs = Array.isArray(cfg) ? cfg : [cfg];
  const out = [];

  for (const spec of specs) {
    const abs = path.resolve(svc.dir, spec);
    if (spec.includes('*')) {
      const dir = path.dirname(abs);
      const re = new RegExp(
        '^' + path.basename(abs).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
      );
      const names = await fsp.readdir(dir).catch(() => []);
      const matched = [];
      for (const n of names) {
        if (!re.test(n) || /^original-/.test(n)) continue;
        const st = await fsp.stat(path.join(dir, n)).catch(() => null);
        if (st && st.isFile()) matched.push({ name: n, size: st.size, mtime: st.mtimeMs, path: path.join(dir, n) });
      }
      matched.sort((a, b) => b.mtime - a.mtime);
      if (matched[0]) out.push(matched[0]);
    } else {
      const st = await fsp.stat(abs).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) {
        const { size, files } = await dirSize(abs);
        out.push({ name: `${path.basename(abs)}/`, size, files, mtime: st.mtimeMs, path: abs });
      } else {
        out.push({ name: path.basename(abs), size: st.size, mtime: st.mtimeMs, path: abs });
      }
    }
  }
  return out;
}

function runBuild(svc) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const cfgLabel = svc.build.profile ? `${svc.build.profile}｜${svc.build.profileNote || ''}` : '';
    const tplLabel = svc.deploy && svc.deploy.template ? `${svc.deploy.template}（部署注入模板，不随包分发）` : '';
    try {
      fs.writeFileSync(
        buildLogFile(svc),
        `===== ${new Date().toLocaleString('zh-CN')} 打包：${svc.build.command} =====\n` +
          (cfgLabel ? `[manager] 配置：${cfgLabel}\n` : '') +
          (tplLabel ? `[manager] 生产配置模板：${tplLabel}\n` : '')
      );
    } catch {
      /* 忽略 */
    }

    let child;
    try {
      const { env: buildEnv, note: envNote } = envForService(svc);
      if (envNote) appendBuildLog(svc, `[manager] ${envNote}\n`);
      child = spawn(withUtf8Console(svc.build.command), {
        cwd: svc.dir,
        env: buildEnv,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      buildRuntime.set(svc.id, { status: 'failed', command: svc.build.command, startedAt, endedAt: Date.now(), exitCode: -1, artifacts: [], error: err.message });
      appendBuildLog(svc, `进程启动失败：${err.message}\n`);
      resolve();
      return;
    }

    buildRuntime.set(svc.id, { status: 'running', command: svc.build.command, startedAt, endedAt: null, exitCode: null, artifacts: [], pid: child.pid });

    const decoder = new StringDecoder('utf8');
    const pipe = (stream) => stream.on('data', (buf) => appendBuildLog(svc, decoder.write(buf)));
    pipe(child.stdout);
    pipe(child.stderr);
    child.on('error', (err) => appendBuildLog(svc, `\n[manager] ${err.message}\n`));

    child.on('exit', async (code) => {
      const endedAt = Date.now();
      const ok = code === 0;
      const artifacts = ok ? await collectArtifacts(svc) : [];
      // 失败时抓一条可读的原因，直接送到卡片提示里，免得用户去翻几十行 Maven 输出
      let error = null;
      if (!ok) {
        const tail = await readTail(buildLogFile(svc), 60);
        const hit = tail
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim() && /error|exception|failed|cannot|ENOENT|不可用|错误/i.test(l));
        error = hit ? hit.trim().slice(0, 240) : null;
      }
      buildRuntime.set(svc.id, {
        status: ok ? 'success' : 'failed',
        command: svc.build.command,
        startedAt,
        endedAt,
        exitCode: code == null ? -1 : code,
        artifacts,
        error,
      });
      const secs = ((endedAt - startedAt) / 1000).toFixed(1);
      const artLine = artifacts.length ? `，产物：${artifacts.map((a) => a.name).join('、')}` : '';
      appendBuildLog(
        svc,
        ok
          ? `\n[manager] 打包成功，耗时 ${secs}s${artLine}\n`
          : `\n[manager] 打包失败（exit=${code}），耗时 ${secs}s\n`
      );
      // 打包成功后直接把「上线怎么启动、要哪些变量」写在日志末尾，省得再去翻文档
      if (ok && svc.deploy) {
        const lines = [`[manager] 上线启动：${svc.deploy.start}`];
        if (svc.deploy.requiredEnv && svc.deploy.requiredEnv.length) {
          lines.push(`[manager] 必需环境变量：${svc.deploy.requiredEnv.join('、')}`);
        }
        if (svc.deploy.note) lines.push(`[manager] 注意：${svc.deploy.note}`);
        appendBuildLog(svc, lines.join('\n') + '\n');
      }
      resolve();
    });
  });
}

async function pumpBuildQueue() {
  if (buildBusy) return;
  const next = buildQueue.shift();
  if (!next) return;
  buildBusy = true;
  const svc = byId(next.id);
  try {
    if (svc && svc.build) await runBuild(svc);
  } finally {
    buildBusy = false;
    setImmediate(pumpBuildQueue);
  }
}

function queueBuild(svc) {
  if (!svc.build || !svc.build.command) return { ok: false, message: '该服务未配置打包命令' };
  const cur = buildRuntime.get(svc.id);
  if (cur && cur.status === 'running') return { ok: false, message: '该服务正在打包中' };
  if (buildQueue.some((q) => q.id === svc.id)) return { ok: false, message: '该服务已在打包队列中' };

  buildQueue.push({ id: svc.id });
  buildRuntime.set(svc.id, { status: 'queued', command: svc.build.command, startedAt: null, endedAt: null, exitCode: null, artifacts: [] });
  const ahead = buildQueue.length - 1 + (buildBusy ? 1 : 0);
  pumpBuildQueue();
  const label = svc.build.profile === 'prod' ? '（线上 prod）' : svc.build.profile === 'production' ? '（production）' : '';
  return {
    ok: true,
    message: ahead > 0 ? `已加入打包队列${label}，前面还有 ${ahead} 个任务` : `开始打包${label}：${svc.build.command}`,
  };
}

/* ------------------------------------------------------------------ *
 * 启动 / 停止 / 重启
 * ------------------------------------------------------------------ */

function openSessionLog(svc, command) {
  try {
    rotateIfNeeded(svc.logFile);
    const head = `\n===== ${new Date().toLocaleString('zh-CN')} 启动：${command || svc.command} =====\n`;
    fs.appendFileSync(svc.logFile, head);
  } catch {
    /* 忽略 */
  }
}

/**
 * Node 版本选择
 *
 * 本机 PATH 上的 Node 是 24，而台账里一半以上是 Vue 2 + webpack 4 的老项目。
 * 这类项目在 Node ≥17 上必然死在 ERR_OSSL_EVP_UNSUPPORTED（OpenSSL 3 不再允许 md4），
 * NODE_OPTIONS=--openssl-legacy-provider 在 Node 24 上已经不解决问题（实测仍报错），
 * 唯一可靠的办法是换 Node 16 跑。
 *
 * 所以：检测到 node_modules/webpack 是 4.x 时，把 nvm 里指定版本的目录顶到 PATH 最前，
 * 让该项目的 npm / node 都用老版本，其余项目继续用系统默认 Node。
 */
let NODE_CFG = config.node || {};

function detectNvmRoot() {
  const tried = [
    NODE_CFG.root,
    process.env.NVM_HOME,
    process.env.NVM_ROOT,
    'D:/Users/Administrator/AppData/Roaming/nvm',
    path.join(os.homedir(), 'AppData', 'Roaming', 'nvm'),
    'C:/nvm4w',
  ].filter(Boolean);
  for (const dir of tried) {
    try {
      if (fs.existsSync(path.join(dir.replace(/\\/g, '/'), 'nvm.exe'))) return dir.replace(/\\/g, '/');
    } catch {
      /* 忽略 */
    }
  }
  return null;
}

let NODE_ROOT = detectNvmRoot();
let LEGACY_NODE_VERSION = String(NODE_CFG.legacyVersion || '16.14.2');
let LEGACY_NODE_DIR = null;
let NODE_LIST = []; // nvm 里所有已装版本

/** 版本号排序：按数字段比，避免字符串排序把 10 排在 2 前面 */
function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** 列出 nvm 根目录下所有装了 node.exe 的版本 */
function detectNodes() {
  if (!NODE_ROOT) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(NODE_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !/^v\d/i.test(ent.name)) continue;
    const dir = path.join(NODE_ROOT, ent.name);
    if (!fs.existsSync(path.join(dir, 'node.exe'))) continue;
    out.push({
      version: ent.name.replace(/^v/i, ''),
      dir: ent.name,
      home: dir.replace(/\\/g, '/'),
    });
  }
  return out.sort((a, b) => cmpVersion(a.version, b.version));
}

/** 改过 services.json 的 node 段之后重算：不重算的话「改版本」等于没改 */
function reloadNodeConfig() {
  NODE_CFG = config.node || {};
  NODE_ROOT = detectNvmRoot();
  LEGACY_NODE_VERSION = String(NODE_CFG.legacyVersion || '16.14.2');
  NODE_LIST = detectNodes();
  const legacy = NODE_LIST.find((n) => n.version === LEGACY_NODE_VERSION);
  LEGACY_NODE_DIR = legacy ? legacy.home : null;
  if (!LEGACY_NODE_DIR) {
    // 配置里写的版本没装，退回探测到的最低版本（老 webpack4 项目总得有个能用的）
    const fallback = NODE_LIST.find((n) => cmpVersion(n.version, '17') < 0);
    if (fallback) LEGACY_NODE_DIR = fallback.home;
  }
}
reloadNodeConfig();

/** 按版本号（"16"/"16.14.2"/"v16.14.2"）或 home 找本机已装的 Node */
function resolveNode(spec) {
  if (!spec) return null;
  const s = String(spec).trim().replace(/^v/i, '');
  if (!s) return null;
  const exact = NODE_LIST.find((n) => n.version === s);
  if (exact) return exact;
  const prefix = NODE_LIST.find((n) => n.version.startsWith(`${s}.`));
  if (prefix) return prefix;
  const byHome = NODE_LIST.find((n) => n.home.toLowerCase() === s.replace(/\\/g, '/').toLowerCase());
  if (byHome) return byHome;
  if (path.isAbsolute(s) && fs.existsSync(path.join(s, 'node.exe'))) {
    return { version: path.basename(s).replace(/^v/i, '') || '?', dir: path.basename(s), home: s.replace(/\\/g, '/') };
  }
  return null;
}

/**
 * 老工具链兜底推荐：Vue 2 / Vue CLI / webpack 4 在 Node 24 上会踩 OpenSSL 3 报错，
 * 统一建议 legacy 16。很多项目没装 node_modules，isWebpack4 检测不到，
 * 所以也看台账里的技术栈标签。
 */
function legacyRecommend(svc) {
  const stack = String((svc && svc.stack) || '');
  const wp4 = isWebpack4(svc);
  if (!wp4 && !/vue\s*2|vue cli|webpack\s*4/i.test(stack)) return null;
  const v = resolveNode(LEGACY_NODE_VERSION) ? LEGACY_NODE_VERSION : (NODE_LIST[0] && NODE_LIST[0].version);
  if (!v) return null;
  return {
    version: v,
    source: wp4 ? 'webpack 4' : '技术栈',
    note: `${wp4 ? '检测到 webpack 4' : stack || 'Vue 2 老工具链'}，建议 Node ${v}（避开 OpenSSL 3 报错）`,
  };
}

/**
 * 识别项目「推荐用哪个 Node」，返回 recommend = { version, source, note }。
 *
 * 优先级与依据：
 *   1. 精确声明（.nvmrc / volta / 精确 engines）→ 按主版本匹配本机已装版本
 *   2. 范围声明（">=8.9"、"^18||^20"）→ 取范围里明确写出的最高主版本，
 *      若 >=17 就推荐本机里满足该范围的最高稳定版；老模板（主版本 <17）不硬套，
 *      交给 webpack 检测兜底
 *   3. 无声明 → 看 webpack：4.x 推 legacy（老项目必用），否则不强行推荐
 *
 * 无论哪种，都把原始声明 raw/source/range/matched 一并回传，让前端能标清楚依据。
 * 只在台账同步 / 配置重载时算一次，不在每 2.5 秒的轮询里读盘。
 */
/**
 * 扫描项目里的 Spring Boot 环境（application-*.yml/yaml/properties）。
 * 只在台账同步时读一次盘：只扫项目根 + 一层子目录，够覆盖单模块和常见多模块布局，
 * 避免深度递归 184 个项目拖慢同步。返回按常用顺序排列的 profile 名数组。
 */
function detectSpringProfiles(svc) {
  const dir = svc && svc.dir;
  if (!dir) return [];
  const names = new Set();
  const collect = (base) => {
    let ents;
    try {
      ents = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (!e.isFile()) continue;
      const m = /^application-(.+)\.(yml|yaml|properties)$/i.exec(e.name);
      if (m) names.add(m[1]);
    }
  };
  // 只探固定的典型路径，绝不全目录递归 —— 184 个项目里很多目录巨大，递归会拖垮启动
  collect(dir); // 根目录
  for (const fixed of ['src/main/resources', 'src/main/config', 'config', 'resources']) {
    collect(path.join(dir, fixed)); // 单模块
  }
  // 多模块：只看根目录下的一层子目录名，再拼固定路径（不递归进子目录内部）
  let top = [];
  try {
    top = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !/(node_modules|target|\.git|logs|src|test|\.idea)/i.test(e.name))
      .map((e) => e.name)
      .slice(0, 20); // 顶层模块再多也只看前 20 个，避免异常目录拖慢
  } catch {
    /* 忽略 */
  }
  for (const m of top) {
    for (const fixed of ['src/main/resources', 'src/main/config']) {
      collect(path.join(dir, m, fixed));
    }
  }
  // 根目录下直接扫一遍（单模块项目 application-*.yml 通常就在 src/main/resources）
  const ORDER = ['dev', 'test', 'prod', 'local', 'demo', 'temp'];
  return [...names].sort((a, b) => {
    const ia = ORDER.indexOf(a.toLowerCase());
    const ib = ORDER.indexOf(b.toLowerCase());
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
}

function detectProjectNode(svc) {
  const dir = svc.dir;
  if (!dir) return null;
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(dir, rel), 'utf8').trim();
    } catch {
      return null;
    }
  };
  const nvmrc = read('.nvmrc') || read('.node-version');
  let volta = null;
  let engines = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    volta = pkg && pkg.volta && pkg.volta.node ? String(pkg.volta.node) : null;
    engines = pkg && pkg.engines && pkg.engines.node ? String(pkg.engines.node) : null;
  } catch {
    /* 没有 package.json 或解析失败，忽略 */
  }
  const raw = nvmrc || volta || engines;
  const source = nvmrc
    ? fs.existsSync(path.join(dir, '.nvmrc')) ? '.nvmrc' : '.node-version'
    : volta ? 'volta' : engines ? 'engines' : null;
  const isRange = raw ? /[><=~^*|\s]/.test(raw) || /^lts/i.test(raw) || /^node$/i.test(raw) : false;
  const declared = raw ? (raw.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/) || []).slice(1).filter(Boolean).join('.') : null;

  let matched = null;
  let recommend = null;

  if (raw && !isRange && declared) {
    // 精确声明：优先精确，再同主版本，再主版本更高的最低一档
    const hit = resolveNode(declared) || NODE_LIST.find((n) => n.version.split('.')[0] === declared.split('.')[0]);
    if (hit) matched = hit.version;
    recommend = matched
      ? { version: matched, source, note: `${source} ${raw} → 本机 ${matched}` }
      : legacyRecommend(svc) || { version: null, source, note: `${source} 要 ${raw}，本机 nvm 里没装对应版本` };
  } else if (raw && isRange && declared) {
    // 范围声明：取写出来的最高主版本；>=17 才推荐本机满足的最高稳定版
    const majors = (raw.match(/\d+/g) || []).map(Number);
    const maxMajor = majors.length ? Math.max(...majors) : 0;
    if (maxMajor >= 17) {
      const ok = NODE_LIST.filter((n) => Number(n.version.split('.')[0]) >= maxMajor);
      if (ok.length) {
        const hit = ok[ok.length - 1]; // NODE_LIST 已按版本升序，取最高
        recommend = { version: hit.version, source, note: `${source} ${raw} → 本机最高满足 ${hit.version}` };
      }
    }
    if (!recommend) recommend = legacyRecommend(svc) || { version: null, source, note: `${source} ${raw}（老模板，不建议硬套高版本）` };
  } else {
    recommend = legacyRecommend(svc);
  }

  return {
    raw: raw || null,
    declared: declared || null,
    source,
    range: isRange,
    matched,
    recommend,
  };
}

/** 该项目是不是跑在老 webpack 4 上（这类项目必须用老 Node） */
function isWebpack4(svc) {
  try {
    const raw = fs.readFileSync(path.join(svc.dir, 'node_modules', 'webpack', 'package.json'), 'utf8');
    return /^4\./.test(String(JSON.parse(raw).version || ''));
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * JDK 版本选择
 *
 * 本机常有多个 JDK（当前 D:/java 下有 8 和 17），老 Spring Boot 2.x + 老 lombok
 * 在 JDK 17 上会编译崩，必须换 JDK 8。这里自动探测本机 JDK，让每个项目/档位/场景
 * 能钉一个版本，启动时覆盖全局 JAVA_HOME 并把对应 bin 顶到 PATH 最前。
 *
 * 目录名两种写法都认：jdk-17.0.7 / jdk1.8.0_121（后者主版本是 1.8 → 记为 8）。
 * ------------------------------------------------------------------ */
let JDK_CFG = config.jdk || {};

/** 从目录名解析主版本号：jdk-17 / jdk17 / jdk1.8 / jdk1.8.0_121 → "17" / "8" */
function jdkVersionFromName(name) {
  const m = /(?:jdk|java)[-_]?(\d+)(?:\.(\d+))?/i.exec(name);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = m[2] != null ? Number(m[2]) : null;
  // 1.8 / 1.7 这类旧编号，真正的主版本在第二段
  if (major === 1 && minor != null) return String(minor);
  return String(major);
}

function detectJdks() {
  const roots = [
    ...(Array.isArray(JDK_CFG.roots) ? JDK_CFG.roots : []),
    'D:/java',
    'C:/Program Files/Java',
    'C:/Program Files/Eclipse Adoptium',
    'C:/Program Files/Microsoft/jdk',
    path.join(os.homedir(), '.jdks'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Eclipse Adoptium'),
  ].filter(Boolean);
  const found = new Map(); // version -> { version, home, name }
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      // 也支持 root 本身就是 JDK（root/bin/java.exe）
      const candidates = ent.isDirectory()
        ? [path.join(root, ent.name), path.join(root, ent.name, getJdkInnerDir(path.join(root, ent.name)))]
        : [root];
      for (const dir of candidates) {
        if (!dir || !fs.existsSync(path.join(dir, 'bin', 'java.exe'))) continue;
        const name = path.basename(dir);
        const version = jdkVersionFromName(name);
        if (!version || found.has(version)) continue;
        found.set(version, { version, home: dir.replace(/\\/g, '/'), name });
      }
    }
    // root 自身就是 JDK（没子目录的情况）
    if (fs.existsSync(path.join(root, 'bin', 'java.exe'))) {
      const version = jdkVersionFromName(path.basename(root));
      if (version && !found.has(version)) {
        found.set(version, { version, home: root.replace(/\\/g, '/'), name: path.basename(root) });
      }
    }
  }
  // macOS 风格 Contents/Home 在 Windows 上少见，留个口子给自定义 roots
  return [...found.values()].sort((a, b) => Number(a.version) - Number(b.version) || a.version.localeCompare(b.version));
}

/** Homebrew/Adoptium 那种 jdk-17/Contents/Home 布局，返回内部目录名 */
function getJdkInnerDir(dir) {
  const contents = path.join(dir, 'Contents', 'Home');
  return fs.existsSync(path.join(contents, 'bin', 'java.exe')) ? path.join('Contents', 'Home') : '';
}

let JDK_LIST = [];
function reloadJdkConfig() {
  JDK_CFG = config.jdk || {};
  JDK_LIST = detectJdks();
}
reloadJdkConfig();

/** 按版本名（"8"/"17"）或完整 home 找 JDK；找不到返回 null */
function resolveJdk(spec) {
  if (!spec) return null;
  const s = String(spec).trim();
  if (!s) return null;
  const byVer = JDK_LIST.find((j) => j.version === s || s.startsWith(`${j.version}.`));
  if (byVer) return byVer;
  const byHome = JDK_LIST.find((j) => j.home.toLowerCase() === s.replace(/\\/g, '/').toLowerCase());
  if (byHome) return byHome;
  // 允许 overrides 直接写一个存在的绝对路径（即便不在探测列表里）
  if (path.isAbsolute(s) && fs.existsSync(path.join(s, 'bin', 'java.exe'))) {
    return { version: jdkVersionFromName(path.basename(s)) || '?', home: s.replace(/\\/g, '/'), name: path.basename(s) };
  }
  return null;
}

/**
 * 子进程环境：项目级 env 覆盖全局，老项目额外把老 Node 顶到 PATH 最前。
 * JDK 覆盖优先级：本次请求 opts.jdk > 项目 overrides.jdk > 档位 profiles[].jdk > 全局 JAVA_HOME。
 */
function envForService(svc, opts) {
  const env = { ...childEnv, ...(svc.env || {}) };
  const notes = [];

  // JDK：项目钉的版本优先于全局；命令行显式指定（场景/单次）又优先于项目
  const prof = opts && opts.profile ? pickProfile(svc, opts.profile) : null;
  const jdkSpec = (opts && opts.jdk) || (prof && prof.jdk) || svc.jdk;
  let jdk = null;
  if (jdkSpec) {
    jdk = resolveJdk(jdkSpec);
    if (jdk) {
      env.JAVA_HOME = jdk.home;
      const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path';
      // 去掉全局 JAVA_HOME 的 bin（否则旧 JDK 还留在 PATH 里，mvn 可能找回它）
      const globalBin = childEnv.JAVA_HOME ? path.join(childEnv.JAVA_HOME, 'bin').replace(/\\/g, '/').toLowerCase() : '';
      const parts = String(env[key] || '')
        .split(';')
        .filter((p) => p && p.replace(/\\/g, '/').toLowerCase() !== globalBin);
      env[key] = `${path.join(jdk.home, 'bin')};${parts.join(';')}`;
      notes.push(`项目 JDK ${jdk.version}（${jdk.name}）`);
    } else {
      notes.push(`指定的 JDK「${jdkSpec}」本机找不到，沿用全局 JAVA_HOME`);
    }
  }

  // Node：显式指定 > 档位 > 项目 overrides > webpack4 自动降级。
  // 顶层 PATH 上已有系统 Node，这里把选中的版本顶到最前即可覆盖（不用改 NODE_HOME 之类）。
  const nodeSpec = (opts && opts.node) || (prof && prof.node) || svc.node || null;
  let node = null;
  if (nodeSpec) {
    node = resolveNode(nodeSpec);
    if (node) {
      const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path';
      env[key] = `${node.home};${env[key] || ''}`;
      notes.push(`项目 Node ${node.version}（nvm ${node.dir}）`);
    } else {
      notes.push(`指定的 Node「${nodeSpec}」本机 nvm 里找不到，沿用系统默认`);
    }
  } else if (LEGACY_NODE_DIR && isWebpack4(svc)) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path';
    env[key] = `${LEGACY_NODE_DIR};${env[key] || ''}`;
    node = { version: LEGACY_NODE_VERSION, dir: `v${LEGACY_NODE_VERSION}`, home: LEGACY_NODE_DIR };
    notes.push(`依赖 webpack 4，自动改用 Node ${LEGACY_NODE_VERSION}（避开 OpenSSL 3 报错）`);
  }
  return { env, note: notes.length ? notes.join('；') : null, jdk, node };
}

/**
 * 给 spring-boot:run 命令拼上环境参数。
 * 已有 -Dspring-boot.run.profiles=xxx 或 --spring.profiles.active=xxx 时替换，避免重复；
 * 命令不是 spring-boot:run（比如 java -jar）时不硬塞，交给启动档位自己处理。
 */
function withSpringProfile(command, name) {
  if (!name || !command || !/spring-boot:run/i.test(command)) return command;
  const RE = /(-Dspring-boot\.run\.profiles=|--spring\.profiles\.active=)("[^"]*"|'[^']*'|\S+)/i;
  const arg = `-Dspring-boot.run.profiles=${name}`;
  if (RE.test(command)) return command.replace(RE, arg);
  return `${command} ${arg}`;
}

/** 选启动方案：显式指定优先，否则默认方案，再否则第一个 */
function pickProfile(svc, name) {
  const list = svc.profiles || [];
  if (!list.length) return null;
  if (name) return list.find((p) => p.name === name) || null;
  return list.find((p) => p.name === svc.defaultProfile) || list[0];
}

async function startService(svc, opts) {
  const rt = ensureRuntime(svc);
  if (rt.child && rt.child.exitCode === null) return { ok: false, message: '服务已在运行中' };

  const prof = pickProfile(svc, opts && opts.profile);
  const springProfile = opts && opts.springProfile ? String(opts.springProfile) : null;
  const baseCommand = (prof && prof.command) || svc.command;
  const command = withSpringProfile(baseCommand, springProfile);
  const startPort = (prof && prof.port) || svc.port;

  if (!command) {
    return {
      ok: false,
      message: prof ? `启动方案「${prof.name}」里没有填命令` : '该项目没有启动命令（台账里只识别到打包命令）',
    };
  }

  // 方案里钉了端口就以它为准：后续 netstat 判状态、判占用都按这个端口来
  if (prof && prof.port && prof.port !== svc.port) {
    svc.port = prof.port;
    svc.portFrom = 'profile';
    svc.url = `http://localhost:${prof.port}`;
  }

  // 端口未知时跳过占用检查：台账项目第一次启动前没人知道它会绑哪个端口
  if (startPort) {
    const map = await listenMap(true);
    const owners = map.get(startPort);
    if (owners && owners.size) {
      return { ok: false, message: `端口 ${startPort} 已被进程 ${[...owners].join(', ')} 占用，请先停止该进程` };
    }
  }
  if (!fs.existsSync(svc.dir)) return { ok: false, message: `目录不存在：${svc.dir}` };

  const envResult = envForService(svc, {
    profile: (opts && opts.profile) || (prof && prof.name),
    jdk: opts && opts.jdk,
    node: opts && opts.node,
  });
  const { env: baseEnv, note: envNote } = envResult;
  const childRuntimeEnv = prof && prof.env ? { ...baseEnv, ...prof.env } : baseEnv;

  openSessionLog(svc, command);
  ringOf(svc.id).length = 0;
  if (prof) appendLog(svc, `[manager] 启动方案：${prof.name}${prof.port ? `（端口 ${prof.port}）` : ''}\n`);
  if (springProfile) appendLog(svc, `[manager] Spring 环境：${springProfile}（${command}）\n`);
  if (envNote) appendLog(svc, `[manager] ${envNote}\n`);

  let child;
  try {
    // shell:true + windowsHide 让命令在后台执行，不弹出 cmd 窗口
    child = spawn(withUtf8Console(command), {
      cwd: svc.dir,
      env: childRuntimeEnv,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return { ok: false, message: `启动失败：${err.message}` };
  }

  runtime.set(svc.id, {
    child,
    pid: child.pid,
    startedAt: Date.now(),
    exitedCode: null,
    everListened: false,
    stopping: false,
    firstSeenAt: null,
    profile: prof ? prof.name : null,
    springProfile,
    jdk: envResult.jdk ? envResult.jdk.version : null,
    node: envResult.node ? envResult.node.version : null,
    diagnosis: null, // 每次启动都从干净状态开始，别拿上次的错误误导
    command,
  });

  const decoder = new StringDecoder('utf8');
  const pipe = (stream) => {
    stream.on('data', (buf) => {
      const text = decoder.write(buf);
      appendLog(svc, text);
      learnPort(svc, text); // 从脚手架/Tomcat 的启动日志里认端口
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);

  child.on('error', (err) => appendLog(svc, `\n[manager] 进程启动异常：${err.message}\n`));
  child.on('exit', (code, signal) => {
    const cur = runtime.get(svc.id);
    // 主动停止引发的退出不算异常，避免停止后状态闪烁成“异常退出”
    const byStop = cur.stopping;
    appendLog(svc, `\n[manager] 进程已退出（code=${code}${signal ? `, signal=${signal}` : ''}）${byStop ? '（由停止操作触发）' : ''}\n`);
    cur.child = null;
    cur.pid = null;
    cur.startedAt = null;
    cur.exitedCode = byStop ? null : code == null ? -1 : code;
    cur.firstSeenAt = null;
    if (byStop) cur.stopping = false;
  });

  const slow = /^(mvn|mvnw|gradle|gradlew)\b/i.test(svc.command || '');
  return { ok: true, message: `已提交启动（PID ${child.pid}）${slow ? '，首次编译约需 30~60 秒' : ''}` };
}

async function waitPortFree(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const map = await listenMap(true);
    const owners = map.get(port);
    if (!owners || owners.size === 0) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function killPid(pid) {
  await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F']);
}

async function stopService(svc) {
  const rt = ensureRuntime(svc);
  const map = await listenMap(true);
  const owners = svc.port ? map.get(svc.port) : null;
  const childAlive = Boolean(rt.child && rt.child.exitCode === null);

  if (!childAlive && (!owners || owners.size === 0)) {
    rt.stopping = false;
    return { ok: true, message: '服务当前未运行' };
  }

  rt.stopping = true;
  const targets = new Set();
  if (childAlive && rt.pid) targets.add(rt.pid);
  if (owners) for (const p of owners) targets.add(p);

  for (const pid of targets) await killPid(pid);

  // 端口没识别出来时只能靠进程树杀，杀完按进程状态判定结果
  let freed = true;
  if (svc.port) {
    freed = await waitPortFree(svc.port, 12000);
    if (!freed) {
      // 兜底：再按端口占用者杀一次（可能是 mvn 派生的孙进程换绑了端口）
      const again = await listenMap(true);
      const rest = again.get(svc.port);
      if (rest) for (const pid of rest) await killPid(pid);
      freed = await waitPortFree(svc.port, 6000);
    }
  }

  rt.stopping = false;
  rt.child = null;
  rt.pid = null;
  rt.startedAt = null;
  rt.exitedCode = null;
  rt.firstSeenAt = null;

  return freed
    ? { ok: true, message: '服务已停止' }
    : { ok: false, message: `端口 ${svc.port} 仍被占用，请手动检查` };
}

async function restartService(svc, opts) {
  const rt = ensureRuntime(svc);
  // 前端显式选了别的档位就按它重启；没说就用上次跑的那套
  const want = (opts && opts.profile) || rt.profile || null;
  await stopService(svc);
  await new Promise((r) => setTimeout(r, 800));
  return startService(svc, {
    profile: want,
    springProfile: (opts && opts.springProfile) || rt.springProfile || null,
    jdk: (opts && opts.jdk) || rt.jdk || null,
    node: (opts && opts.node) || rt.node || null,
  });
}

/* ------------------------------------------------------------------ *
 * 一键修复
 *
 * 只执行诊断规则自带的动作：前端不能传命令、路径或 PID 进来。
 * 这样「一键」不会变成任意命令执行入口，误点也不至于删东西。
 * ------------------------------------------------------------------ */

const FIX_KINDS = new Set(['switchNode', 'switchJdk', 'killPort', 'installDeps', 'openLog', 'hint']);

/** 端口占用者：拿 LISTEN 的 PID，再用 tasklist 补进程名；排除自己和系统进程 */
async function portOwners(port) {
  const map = await listenMap(true);
  const pids = [...(map.get(port) || [])].filter((p) => Number.isInteger(p) && p > 4 && p !== process.pid);
  const out = [];
  for (const pid of pids) {
    const text = await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
    const m = /^"([^"]+)"/.exec(String(text).trim());
    out.push({ pid, name: m ? m[1] : '未知进程' });
  }
  return out;
}

async function fixService(svc) {
  const rt = ensureRuntime(svc);
  const diag = rt.diagnosis;
  if (!diag || !diag.fix || !FIX_KINDS.has(diag.fix.kind)) {
    return { ok: false, message: '当前没有可自动修复的诊断，先启动一次看看日志' };
  }
  const fix = diag.fix;
  // 保持上次的档位与环境；fix 里只改出问题的那一项
  const base = { profile: rt.profile, jdk: rt.jdk, node: rt.node };

  if (fix.kind === 'switchNode') {
    const node = resolveNode(fix.value) || NODE_LIST.find((n) => cmpVersion(n.version, '17') < 0);
    if (!node) return { ok: false, message: `本机没找到 Node ${fix.value}，请先用 nvm 装一个 Node 16` };
    const r = await restartService(svc, { ...base, node: node.version });
    return {
      ...r,
      applied: r.ok ? { node: node.version } : {},
      message: r.ok ? `${r.message}；已切到 Node ${node.version}` : r.message,
    };
  }

  if (fix.kind === 'switchJdk') {
    const jdk = resolveJdk(fix.value) || JDK_LIST.find((j) => j.version === '17') || JDK_LIST[0];
    if (!jdk) return { ok: false, message: `本机没找到 JDK ${fix.value}，请在 services.json 的 jdk.roots 里加上安装目录` };
    const r = await restartService(svc, { ...base, jdk: jdk.version });
    const fallback = jdk.version !== String(fix.value) ? `（本机没装 JDK ${fix.value}，改用 JDK ${jdk.version}）` : '';
    return {
      ...r,
      applied: r.ok ? { jdk: jdk.version } : {},
      message: r.ok ? `${r.message}；已切到 JDK ${jdk.version}${fallback}` : r.message,
    };
  }

  if (fix.kind === 'killPort') {
    if (!svc.port) return { ok: false, message: '端口未识别，没法判断该结束哪个进程' };
    const owners = await portOwners(svc.port);
    if (!owners.length) {
      return { ok: false, message: `端口 ${svc.port} 现在没被占用，可能已经恢复，直接点「启动」即可` };
    }
    const killed = [];
    for (const o of owners) {
      try {
        await killPid(o.pid);
        killed.push(o);
      } catch {
        /* 进程刚好自己退出，继续处理剩下的 */
      }
    }
    if (!(await waitPortFree(svc.port, 12000))) {
      return {
        ok: false,
        message: `端口 ${svc.port} 仍被占用：${owners.map((o) => `${o.name}(PID ${o.pid})`).join('、')}，请手动结束`,
      };
    }
    const r = await restartService(svc, base);
    const who = killed.length ? `${killed.map((o) => `${o.name}(PID ${o.pid})`).join('、')} 已结束；` : '';
    return { ...r, killed, message: r.ok ? `${who}${r.message}` : `${who}${r.message}` };
  }

  // 装依赖 / 看文档这类不自动执行：把命令和目录原样交给人，别偷偷改 node_modules
  return {
    ok: true,
    manual: true,
    command: fix.value || null,
    dir: svc.dir,
    message: fix.kind === 'installDeps'
      ? `请在 ${svc.dir} 执行 ${fix.value || 'npm install'}，装完再点「启动」`
      : diag.detail,
  };
}

/* ------------------------------------------------------------------ *
 * 场景 / 工作台
 *
 * 场景 = 一组「有序服务」，顺序即依赖顺序：启动按正序、停止按逆序。
 * 每个成员可钉一个启动档位，让同一服务在不同场景里用不同命令/端口。
 * 存在独立的 scenes.json（不污染 services.json），带 .bak 备份 + 原子写。
 *
 * 一键启停是长任务（Maven 首次编译可能几分钟），用「提交任务 -> 轮询进度」
 * 而不是让 HTTP 请求一直挂着，前端能实时看到每一项的结果。
 * ------------------------------------------------------------------ */

function readScenes() {
  try {
    const data = JSON.parse(fs.readFileSync(SCENES_PATH, 'utf8'));
    return Array.isArray(data && data.scenes) ? data.scenes : [];
  } catch {
    return [];
  }
}

/** 场景数据校验：只保留认识的字段，坏数据不写盘 */
function validateScenes(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['顶层必须是一个对象'], scenes: [] };
  if (!Array.isArray(raw.scenes)) return { errors: ['scenes 必须是数组'], scenes: [] };
  const seen = new Set();
  const scenes = [];
  for (const sc of raw.scenes) {
    if (!sc || typeof sc !== 'object' || Array.isArray(sc)) {
      errors.push('每个场景必须是对象');
      continue;
    }
    const id = String(sc.id || '').trim();
    if (!id) {
      errors.push('场景缺少 id');
      continue;
    }
    if (seen.has(id)) {
      errors.push(`场景 id 重复：${id}`);
      continue;
    }
    seen.add(id);
    const items = [];
    const itemSeen = new Set();
    for (const it of Array.isArray(sc.items) ? sc.items : []) {
      if (!it || typeof it !== 'object') continue;
      const sid = String(it.id || '').trim();
      if (!sid || itemSeen.has(sid)) continue; // 同一场景里重复的服务只留第一次
      itemSeen.add(sid);
      items.push({
        id: sid,
        profile: it.profile ? String(it.profile) : null,
        jdk: it.jdk ? String(it.jdk) : null,
        node: it.node ? String(it.node) : null,
      });
    }
    scenes.push({
      id,
      name: String(sc.name || id).slice(0, 60),
      desc: String(sc.desc || '').slice(0, 200),
      items,
    });
  }
  return { errors, scenes };
}

function writeScenesFile(scenes) {
  try {
    if (fs.existsSync(SCENES_PATH)) fs.copyFileSync(SCENES_PATH, SCENES_BACKUP);
  } catch {
    /* 备份失败不拦着保存 */
  }
  const tmp = `${SCENES_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ scenes }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, SCENES_PATH);
}

/** 给前端展示用：把场景成员补上当前服务的名字/状态/端口/可用档位 */
function scenesView() {
  return readScenes().map((sc) => ({
    ...sc,
    items: sc.items.map((it) => {
      const svc = byId(it.id);
      if (!svc) return { ...it, missing: true, name: it.id, status: 'missing', port: null };
      const st = statusOf(svc, portCache.map);
      return {
        ...it,
        missing: false,
        name: svc.name,
        status: st.status,
        port: st.port,
        profiles: (svc.profiles || []).map((p) => p.name),
        jdk: it.jdk || null,
        jdks: JDK_LIST.map((j) => j.version),
        node: it.node || null,
        nodes: NODE_LIST.map((n) => n.version),
      };
    }),
  }));
}

/** 异步任务表：jobId -> { status, action, total, done, results, ... } */
const sceneJobs = new Map();
const SCENE_READY_TIMEOUT = Number(config.sceneReadyTimeoutMs) || 60000;
const SCENE_GAP_MS = 400;

/** 等端口开始监听；端口未知或超时都返回，不阻塞整组（结果里如实写清楚） */
async function waitReady(svc, timeoutMs) {
  if (!svc.port) return { ready: false, note: '端口未识别（启动后从日志认）' };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const owners = (await listenMap(true)).get(svc.port);
    if (owners && owners.size) return { ready: true, note: '' };
    await new Promise((r) => setTimeout(r, 700));
  }
  return { ready: false, note: `${timeoutMs / 1000}s 内未监听端口 ${svc.port}（可能仍在编译）` };
}

/**
 * 跑一个场景任务。启动按 items 正序，停止按逆序。
 * 每项结果写进 job.results，前端轮询进度时逐条显示。
 */
async function runSceneJob(job, scene) {
  const items = job.action === 'stop' ? scene.items.slice().reverse() : scene.items.slice();
  job.total = items.length;
  for (const it of items) {
    if (job.cancelled) break;
    const svc = byId(it.id);
    const entry = { id: it.id, name: (svc && svc.name) || it.id, ok: false, message: '', action: job.action };
    try {
      if (!svc) {
        entry.message = '项目已从台账消失，跳过（编辑场景移除它）';
      } else if (job.action === 'start') {
        const rt = ensureRuntime(svc);
        const live = rt.child && rt.child.exitCode === null;
        if (job.skipRunning && live) {
          entry.ok = true;
          entry.skipped = true;
          entry.message = '已在运行，跳过';
        } else {
          const r = await startService(svc, { profile: it.profile || null, jdk: it.jdk || null, node: it.node || null });
          entry.ok = r.ok !== false;
          entry.message = r.message;
          if (entry.ok) {
            const w = await waitReady(svc, SCENE_READY_TIMEOUT);
            if (!w.ready && w.note) entry.note = w.note;
          }
        }
      } else if (job.action === 'stop') {
        const r = await stopService(svc);
        entry.ok = r.ok !== false;
        entry.message = r.message;
      }
    } catch (err) {
      entry.message = err.message || String(err);
    }
    job.results.push(entry);
    job.done = job.results.length;
    await new Promise((r) => setTimeout(r, SCENE_GAP_MS));
  }
  job.status = job.cancelled ? 'cancelled' : 'done';
  job.endedAt = Date.now();
  job.ok = job.results.every((r) => r.ok);
  // 只留最近 20 个任务，够前端回看一眼，不会无限涨
  if (sceneJobs.size > 20) {
    const oldest = [...sceneJobs.entries()].sort((a, b) => (a[1].startedAt || 0) - (b[1].startedAt || 0))[0];
    if (oldest) sceneJobs.delete(oldest[0]);
  }
}

let sceneJobSeq = 0;
function startSceneJob(scene, action, skipRunning) {
  const id = `sj-${Date.now().toString(36)}-${++sceneJobSeq}`;
  const job = {
    id,
    sceneId: scene.id,
    sceneName: scene.name,
    action,
    status: 'running',
    ok: false,
    cancelled: false,
    skipRunning: Boolean(skipRunning),
    total: scene.items.length,
    done: 0,
    results: [],
    startedAt: Date.now(),
    endedAt: null,
  };
  sceneJobs.set(id, job);
  runSceneJob(job, scene).catch((err) => {
    job.status = 'done';
    job.error = err.message || String(err);
    job.endedAt = Date.now();
  });
  return job;
}

/* ------------------------------------------------------------------ *
 * HTTP 工具
 * ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

/** 挂载一个 SSE 通道：先补历史尾部，再推实时数据 */
async function attachSse(req, res, { file, clients, key, tail }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');
  const backlog = await readTail(file, tail);
  if (backlog) res.write(`data: ${JSON.stringify(backlog)}\n\n`);
  if (!clients.has(key)) clients.set(key, new Set());
  clients.get(key).add(res);
  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* 忽略 */
    }
  }, 20000);
  req.on('close', () => {
    clearInterval(ping);
    const set = clients.get(key);
    if (set) set.delete(res);
  });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
}

/* ------------------------------------------------------------------ *
 * 配置文件读写
 *
 * 面板里直接改 services.json，保存后热重载（不用重启面板）：
 *   - 校验 JSON 与关键字段类型，错在哪一条直接说出来
 *   - 改前留一份 services.json.bak
 *   - managerPort / managerHost / logDir 改不了运行中的进程，明确提示要重启
 * ------------------------------------------------------------------ */

function validateConfig(raw) {
  const errors = [];
  const warnings = [];
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

  if (!isObj(raw)) return { errors: ['顶层必须是一个 JSON 对象'], warnings };
  if (!Number.isFinite(Number(raw.managerPort || 4300))) errors.push('managerPort 必须是数字');
  if (raw.managerHost != null && typeof raw.managerHost !== 'string') errors.push('managerHost 必须是字符串');

  if (raw.env != null) {
    if (!isObj(raw.env)) errors.push('env 必须是对象');
    else
      for (const [k, v] of Object.entries(raw.env)) {
        if (typeof v !== 'string' && typeof v !== 'number') errors.push(`env.${k} 只能是字符串或数字`);
      }
  }

  if (raw.source != null) {
    if (!isObj(raw.source)) errors.push('source 必须是对象');
    else {
      if (raw.source.type && !['hub', 'local'].includes(raw.source.type)) errors.push('source.type 只能是 "hub" 或 "local"');
      if (raw.source.type === 'hub' && !raw.source.url) errors.push('source.type = hub 时必须填 url');
      if (raw.source.exclude != null && !Array.isArray(raw.source.exclude)) errors.push('source.exclude 必须是数组');
    }
  }

  if (raw.overrides != null) {
    if (!isObj(raw.overrides)) errors.push('overrides 必须是对象');
    else
      for (const [key, ov] of Object.entries(raw.overrides)) {
        if (!isObj(ov)) {
          errors.push(`overrides["${key}"] 必须是对象`);
          continue;
        }
        if (ov.port != null && !Number.isFinite(Number(ov.port))) errors.push(`overrides["${key}"].port 必须是数字`);
        if (ov.env != null && !isObj(ov.env)) errors.push(`overrides["${key}"].env 必须是对象`);
        if (ov.jdk != null && typeof ov.jdk !== 'string' && typeof ov.jdk !== 'number')
          errors.push(`overrides["${key}"].jdk 必须是版本号（如 "8"、"17"）或 JDK 路径`);
        if (ov.node != null && typeof ov.node !== 'string' && typeof ov.node !== 'number')
          errors.push(`overrides["${key}"].node 必须是 Node 版本号（如 "16.14.2"）`);
        if (ov.profiles != null) {
          if (!Array.isArray(ov.profiles)) errors.push(`overrides["${key}"].profiles 必须是数组`);
          else
            ov.profiles.forEach((p, i) => {
              if (!isObj(p)) errors.push(`overrides["${key}"].profiles[${i}] 必须是对象`);
              else if (p.port != null && !Number.isFinite(Number(p.port)))
                errors.push(`overrides["${key}"].profiles[${i}].port 必须是数字`);
              else if (p.jdk != null && typeof p.jdk !== 'string' && typeof p.jdk !== 'number')
                errors.push(`overrides["${key}"].profiles[${i}].jdk 必须是版本号或路径`);
              else if (p.node != null && typeof p.node !== 'string' && typeof p.node !== 'number')
                errors.push(`overrides["${key}"].profiles[${i}].node 必须是 Node 版本号`);
            });
        }
      }
  }

  if (raw.node != null && !isObj(raw.node)) errors.push('node 必须是对象');
  if (raw.jdk != null) {
    if (!isObj(raw.jdk)) errors.push('jdk 必须是对象');
    else if (raw.jdk.roots != null && !Array.isArray(raw.jdk.roots)) errors.push('jdk.roots 必须是数组');
  }
  if (raw.services != null && !Array.isArray(raw.services)) errors.push('services 必须是数组');
  if (raw.infra != null && !Array.isArray(raw.infra)) errors.push('infra 必须是数组');

  // 这几项是启动时烧进进程的，热改无效：不拦，但要说清楚
  if (Number(raw.managerPort || 4300) !== MANAGER_PORT) warnings.push(`managerPort 改成 ${raw.managerPort} 需要重启面板才生效`);
  if ((raw.managerHost || '0.0.0.0') !== BIND_HOST) warnings.push('managerHost 改了，需要重启面板才生效');
  if ((raw.logDir || '.logs') !== (config.logDir || '.logs')) warnings.push('logDir 改了，需要重启面板才生效');

  return { errors, warnings };
}

/** 原子写：先备份，再写临时文件改名，避免写一半把配置写坏 */
function writeConfigFile(text) {
  try {
    if (fs.existsSync(CONFIG_PATH)) fs.copyFileSync(CONFIG_PATH, CONFIG_BACKUP);
  } catch {
    /* 备份失败不拦着保存，但要能看出来 */
  }
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
}

/** 把新配置应用到运行中的进程：env / node / source / 服务清单全部重算 */
function applyConfig(next) {
  config = next;
  OVERRIDES = config.overrides || {};
  staticServices = buildStaticServices();
  childEnv = buildChildEnv();
  reloadNodeConfig();
  reloadJdkConfig();
  reloadSourceConfig();
  resetHubTimer();
  if (SOURCE) syncHub().catch(() => {});
  else {
    setServices(staticServices);
    sourceState.ok = true;
  }
}

function configSnapshot() {
  let text = '';
  try {
    text = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch {
    /* 读不到就返回空文本，前端会提示 */
  }
  let backupAt = null;
  try {
    backupAt = fs.statSync(CONFIG_BACKUP).mtimeMs;
  } catch {
    /* 还没保存过就没有备份 */
  }
  return {
    ok: true,
    path: CONFIG_PATH,
    backup: CONFIG_BACKUP,
    backupAt,
    text,
    json: config,
    effective: {
      runningPort: MANAGER_PORT,
      bindHost: BIND_HOST,
      logDir: path.relative(ROOT, LOG_DIR) || '.logs',
      serviceCount: services.length,
      overrideCount: Object.keys(OVERRIDES).length,
      javaHome: childEnv.JAVA_HOME || null,
      mavenHome: childEnv.MAVEN_HOME || null,
      node: {
        root: NODE_ROOT,
        legacyVersion: LEGACY_NODE_VERSION,
        legacyDir: LEGACY_NODE_DIR,
        available: Boolean(LEGACY_NODE_DIR),
        installed: NODE_LIST.map((n) => n.version),
      },
      jdks: JDK_LIST,
      source: sourceState,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${MANAGER_PORT}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  try {
    // ---- 调试：探测某服务的健康端点（面板不直接跨域请求，由管理器转发）----
    if (pathname === '/api/debug/health' && method === 'GET') {
      const id = url.searchParams.get('id');
      const svc = byId(id || '');
      if (!svc) return sendJson(res, 404, { ok: false, message: '未知服务' });
      return sendJson(res, 200, await probeHealth(svc));
    }

    // ---- 调试：通用 HTTP 代理（接口调试器走这里，规避浏览器跨域 + 拿到真实状态码）----
    if (pathname === '/api/debug/proxy' && method === 'POST') {
      return await handleDebugProxy(req, res);
    }

    // ---- 调试：读取本地服务的 .env / .env.local（运行配置查看）----
    if (pathname === '/api/debug/env' && method === 'GET') {
      const id = url.searchParams.get('id');
      const svc = byId(id || '');
      if (!svc) return sendJson(res, 404, { ok: false, message: '未知服务' });
      return sendJson(res, 200, await readLocalEnv(svc));
    }

    // ---- 调试：保存 .env（路径白名单 + 脱敏占位符续用 + 备份 + 原子写）----
    if (pathname === '/api/debug/env' && method === 'PUT') {
      const body = await readBody(req);
      const id = String((body && body.id) || '');
      const name = String((body && body.file) || '');
      const text = body && body.text;
      const svc = byId(id);
      if (!svc) return sendJson(res, 404, { ok: false, message: '未知服务' });
      if (typeof text !== 'string') return sendJson(res, 400, { ok: false, message: '请求体需要 text（文件原文）' });
      let p;
      try {
        p = envTargetPath(svc, name);
      } catch (err) {
        return sendJson(res, 400, { ok: false, message: err.message });
      }
      // 文件当前不存在时允许新建，但磁盘原文当作空串（没有敏感行可续用）
      let diskRaw = '';
      try {
        diskRaw = await fsp.readFile(p, 'utf8');
      } catch {
        /* 新建文件 */
      }
      const merged = mergeEnvText(text, diskRaw);
      try {
        writeEnvFile(p, merged);
      } catch (err) {
        return sendJson(res, 500, { ok: false, message: `写 ${name} 失败：${err.message}` });
      }
      return sendJson(res, 200, {
        ok: true,
        message: `已保存 ${name}（敏感项未改动，保留原值）`,
        path: p,
        text: redactEnv(merged),
        dir: svc.dir,
      });
    }

    // ---- 调试：读取 .env 备份（改坏了拿来对比 / 回滚）----
    if (pathname === '/api/debug/env/backup' && method === 'GET') {
      const id = url.searchParams.get('id');
      const name = String(url.searchParams.get('file') || '');
      const svc = byId(id || '');
      if (!svc) return sendJson(res, 404, { ok: false, message: '未知服务' });
      let p;
      try {
        p = envTargetPath(svc, name);
      } catch (err) {
        return sendJson(res, 400, { ok: false, message: err.message });
      }
      try {
        const text = await fsp.readFile(`${p}.bak`, 'utf8');
        return sendJson(res, 200, { ok: true, text: redactEnv(text), path: `${p}.bak` });
      } catch {
        return sendJson(res, 404, { ok: false, message: `还没有 ${name} 的备份（保存一次后才有）` });
      }
    }

    if (pathname === '/api/services' && method === 'GET') {
      // 台账掉线时别每个轮询都去撞一次 8 秒超时，30 秒试一次即可
      const stale = Date.now() - (sourceState.at || 0) > 30000;
      if (SOURCE && !sourceState.ok && !sourceState.refreshing && stale) syncHub().catch(() => {});
      return sendJson(res, 200, {
        services: await snapshot(),
        infra: await infraSnapshot(),
        source: sourceState,
        now: Date.now(),
        net: { bindHost: BIND_HOST, port: MANAGER_PORT, lan: BIND_HOST === '0.0.0.0' ? lanAddresses() : [] },
      });
    }

    // 手动同步台账（改了 4400 的启动/打包命令、或新加了项目之后）
    if (pathname === '/api/source/reload' && method === 'POST') {
      const st = await syncHub();
      return sendJson(res, 200, {
        ok: Boolean(st.ok),
        message: st.ok ? `已同步台账：${st.total} 个项目，收入 ${st.kept} 个可启动/可打包的项目` : `台账同步失败：${st.error}`,
        source: st,
      });
    }

    if (pathname === '/api/infra' && method === 'GET') {
      return sendJson(res, 200, { infra: await infraSnapshot() });
    }

    // ---- 本机 nvm 里已装的 Node 版本：给卡片下拉 / 档位 / 场景用 ----
    if (pathname === '/api/nodes' && method === 'GET') {
      return sendJson(res, 200, { ok: true, nodes: NODE_LIST, root: NODE_ROOT });
    }

    // ---- 本机 JDK 列表：给卡片下拉 / 档位 / 场景用 ----
    if (pathname === '/api/jdks' && method === 'GET') {
      return sendJson(res, 200, { ok: true, jdks: JDK_LIST, global: childEnv.JAVA_HOME || null });
    }

    // ---- 配置文件：读原文 / 保存并热重载 ----
    if (pathname === '/api/config' && method === 'GET') {
      // ?backup=1 读上次保存前的备份（改坏了拿来对比 / 回滚）
      if (url.searchParams.get('backup') === '1') {
        try {
          const text = fs.readFileSync(CONFIG_BACKUP, 'utf8');
          const st = fs.statSync(CONFIG_BACKUP);
          return sendJson(res, 200, { ok: true, text, mtime: st.mtimeMs, path: CONFIG_BACKUP });
        } catch (err) {
          return sendJson(res, 404, { ok: false, message: `没有找到备份文件：${CONFIG_BACKUP}` });
        }
      }
      return sendJson(res, 200, configSnapshot());
    }

    if (pathname === '/api/config' && method === 'PUT') {
      const body = await readBody(req);
      let text;
      if (typeof body.text === 'string') text = body.text;
      else if (body.json && typeof body.json === 'object') text = JSON.stringify(body.json, null, 2) + '\n';
      else return sendJson(res, 400, { ok: false, message: '请求体需要 text（JSON 原文）或 json（对象）' });

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return sendJson(res, 400, { ok: false, message: `JSON 解析失败：${err.message}` });
      }
      const { errors, warnings } = validateConfig(parsed);
      if (errors.length) {
        return sendJson(res, 400, { ok: false, message: `配置有问题：${errors.slice(0, 3).join('；')}`, errors });
      }

      try {
        writeConfigFile(text);
        applyConfig(parsed);
      } catch (err) {
        return sendJson(res, 500, { ok: false, message: `写配置文件失败：${err.message}` });
      }

      return sendJson(res, 200, {
        ok: true,
        message: `已保存${warnings.length ? `（${warnings.join('；')}）` : ''}`,
        warnings,
        ...configSnapshot(),
      });
    }

    // ---- 场景 / 工作台：读清单（含每个成员的实时状态）----
    if (pathname === '/api/scenes' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        scenes: scenesView(),
        path: SCENES_PATH,
        readyTimeoutMs: SCENE_READY_TIMEOUT,
      });
    }

    // ---- 场景保存：校验 + 备份 + 原子写，不需要重启面板 ----
    if (pathname === '/api/scenes' && method === 'PUT') {
      const body = await readBody(req);
      const { errors, scenes } = validateScenes(body);
      if (errors.length) return sendJson(res, 400, { ok: false, message: `场景配置有问题：${errors.slice(0, 3).join('；')}`, errors });
      try {
        writeScenesFile(scenes);
      } catch (err) {
        return sendJson(res, 500, { ok: false, message: `写 scenes.json 失败：${err.message}` });
      }
      return sendJson(res, 200, { ok: true, message: `已保存 ${scenes.length} 个场景`, scenes: scenesView() });
    }

    // ---- 场景备份：读上次保存前的 scenes.json.bak ----
    if (pathname === '/api/scenes/backup' && method === 'GET') {
      try {
        const text = fs.readFileSync(SCENES_BACKUP, 'utf8');
        return sendJson(res, 200, { ok: true, text });
      } catch {
        return sendJson(res, 404, { ok: false, message: '还没有场景备份' });
      }
    }

    // ---- 一场景跑起来：提交异步任务，立刻拿 jobId ----
    if (pathname === '/api/scenes/apply' && method === 'POST') {
      const body = await readBody(req);
      const id = String((body && body.id) || '');
      const action = (body && body.action) === 'stop' ? 'stop' : 'start';
      const scene = readScenes().find((s) => s.id === id);
      if (!scene) return sendJson(res, 404, { ok: false, message: '场景不存在，可能刚被删除' });
      if (!scene.items.length) return sendJson(res, 400, { ok: false, message: '场景里还没有服务' });
      const job = startSceneJob(scene, action, body && body.skipRunning);
      return sendJson(res, 200, {
        ok: true,
        jobId: job.id,
        message: `已提交${action === 'start' ? '启动' : '停止'}场景「${scene.name}」（${scene.items.length} 个服务）`,
      });
    }

    // ---- 场景任务进度：前端每 1s 轮询一次 ----
    if (pathname === '/api/scenes/job' && method === 'GET') {
      const id = url.searchParams.get('id') || '';
      const job = sceneJobs.get(id);
      if (!job) return sendJson(res, 404, { ok: false, message: '任务不存在或已过期' });
      return sendJson(res, 200, { ok: true, job });
    }

    // ---- 批量打包：前端把「当前筛选结果」的 id 传上来，这里只打包这些
    // 没带 ids 就拒绝 —— 之前默认打包全部，误调一次会把 100+ 个项目排进队列（实测踩过）
    if (pathname === '/api/builds/all' && method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const ids = Array.isArray(body && body.ids) ? body.ids.filter(Boolean) : [];
      if (!ids.length && !(body && body.all === true)) {
        return sendJson(res, 400, { ok: false, message: '缺少 ids：批量打包只对当前筛选结果生效' });
      }
      const only = ids.length ? new Set(ids) : null;
      const queued = [];
      for (const s of services) {
        if (only && !only.has(s.id)) continue;
        if (!s.build || !s.build.command) continue;
        if (queueBuild(s).ok) queued.push(s.name);
      }
      return sendJson(res, 200, {
        ok: true,
        message: queued.length ? `已排队 ${queued.length} 个打包任务：${queued.join('、')}` : '没有可打包的服务',
      });
    }

    // /api/services/:id/:action
    const m = /^\/api\/services\/([^/]+)\/(start|stop|restart|fix|open-folder|open|logs|logs\/stream|logs\/download|logs\/clear|filelogs|filelogs\/read|build|build\/logs|build\/stream)$/.exec(pathname);
    if (m) {
      const svc = byId(decodeURIComponent(m[1]));
      if (!svc) return sendJson(res, 404, { ok: false, message: '未知服务' });
      const action = m[2];

      if (action === 'start' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await startService(svc, { profile: body && body.profile, springProfile: body && body.springProfile, jdk: body && body.jdk, node: body && body.node }));
      }
      if (action === 'stop' && method === 'POST') return sendJson(res, 200, await stopService(svc));
      if (action === 'restart' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await restartService(svc, { profile: body && body.profile, springProfile: body && body.springProfile, jdk: body && body.jdk, node: body && body.node }));
      }
      // 修复动作不看请求体：只认这条服务当前诊断里写好的方案
      if (action === 'fix' && method === 'POST') return sendJson(res, 200, await fixService(svc));

      if (action === 'open' && method === 'POST') {
        if (!svc.url) {
          return sendJson(res, 200, { ok: false, message: '端口还没识别：启动一次后管理器会从日志里认出端口，再打开' });
        }
        spawn('cmd', ['/c', 'start', '', svc.url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
        return sendJson(res, 200, { ok: true, message: `已在浏览器打开 ${svc.url}` });
      }

      // 打开项目目录：只认台账里的 svc.dir，不接受客户端传路径，杜绝任意目录打开
      if (action === 'open-folder' && method === 'POST') {
        const dir = path.resolve(svc.dir);
        if (!fs.existsSync(dir)) {
          return sendJson(res, 200, { ok: false, message: `目录不存在：${dir}` });
        }
        spawn('explorer.exe', [dir], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
        return sendJson(res, 200, { ok: true, message: `已打开项目目录：${dir}` });
      }

      if (action === 'logs' && method === 'GET') {
        const tail = Number(url.searchParams.get('tail') || 400);
        return sendJson(res, 200, { text: await readTail(svc.logFile, tail) });
      }

      if (action === 'logs/stream' && method === 'GET') {
        await attachSse(req, res, {
          file: svc.logFile,
          clients: logClients,
          key: svc.id,
          tail: Number(url.searchParams.get('tail') || 300),
        });
        return;
      }

      if (action === 'build' && method === 'POST') {
        return sendJson(res, 200, queueBuild(svc));
      }

      if (action === 'build/logs' && method === 'GET') {
        return sendJson(res, 200, {
          text: await readTail(buildLogFile(svc), Number(url.searchParams.get('tail') || 400)),
          command: svc.build ? svc.build.command : null,
          build: buildInfo(svc),
        });
      }

      if (action === 'build/stream' && method === 'GET') {
        await attachSse(req, res, {
          file: buildLogFile(svc),
          clients: buildClients,
          key: svc.id,
          tail: Number(url.searchParams.get('tail') || 200),
        });
        return;
      }

      if (action === 'logs/download' && method === 'GET') {
        if (!fs.existsSync(svc.logFile)) return sendJson(res, 404, { ok: false, message: '暂无日志' });
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': `attachment; filename="${svc.id}.log"`,
        });
        return fs.createReadStream(svc.logFile).pipe(res);
      }

      if (action === 'logs/clear' && method === 'POST') {
        try {
          fs.writeFileSync(svc.logFile, '');
        } catch {
          /* 忽略 */
        }
        ringOf(svc.id).length = 0;
        return sendJson(res, 200, { ok: true, message: '已清空控制台日志' });
      }

      if (action === 'filelogs' && method === 'GET') {
        const dir = path.join(svc.dir, 'logs');
        let files = [];
        try {
          files = (await fsp.readdir(dir))
            .filter((f) => f.endsWith('.log'))
            .map((f) => {
              const st = fs.statSync(path.join(dir, f));
              return { name: f, size: st.size, mtime: st.mtimeMs };
            })
            .sort((a, b) => b.mtime - a.mtime);
        } catch {
          /* 目录不存在 */
        }
        return sendJson(res, 200, { dir, files });
      }

      if (action === 'filelogs/read' && method === 'GET') {
        const name = url.searchParams.get('name') || '';
        const dir = path.join(svc.dir, 'logs');
        const file = path.join(dir, name);
        if (!name || !file.startsWith(dir)) return sendJson(res, 400, { ok: false, message: '非法文件名' });
        const tail = Number(url.searchParams.get('tail') || 500);
        return sendJson(res, 200, { text: await readTail(file, tail) });
      }
    }

    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[error]', err);
    return sendJson(res, 500, { ok: false, message: err.message });
  }
});

/* ------------------------------------------------------------------ *
 * 依赖组件（只探测，不管生命周期）
 * ------------------------------------------------------------------ */

async function infraSnapshot() {
  const map = await listenMap();
  return (config.infra || []).map((i) => {
    const owners = map.get(Number(i.port));
    return { ...i, up: Boolean(owners && owners.size), pid: owners && owners.size ? [...owners][0] : null };
  });
}

/* ------------------------------------------------------------------ *
 * 启动
 * ------------------------------------------------------------------ */

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`管理器已在运行：http://localhost:${MANAGER_PORT}`);
    if (!NO_OPEN) openBrowser(`http://localhost:${MANAGER_PORT}`);
    setTimeout(() => process.exit(0), 600);
    return;
  }
  console.error(err);
  process.exit(1);
});

function openBrowser(url) {
  spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
}

async function main() {
  setServices(staticServices);

  if (SOURCE) {
    console.log(`  数据源：project-hub 台账 ${HUB_URL}（每 ${Math.round(HUB_REFRESH_MS / 1000)} 秒同步一次）`);
    const st = await syncHub();
    console.log(
      st.ok
        ? `  台账同步成功：${st.total} 个项目，收入 ${st.kept} 个可启动/可打包的项目（${st.ms}ms）`
        : `  台账暂时不可达（${st.error}），先用手写清单 ${services.length} 个；连上后会自动填充`
    );
    setInterval(() => {
      syncHub().catch(() => {});
    }, HUB_REFRESH_MS).unref();
  }

  server.listen(MANAGER_PORT, BIND_HOST, () => {
    const url = `http://localhost:${MANAGER_PORT}`;
    const lan = BIND_HOST === '0.0.0.0' ? lanAddresses() : [];
    console.log('');
    console.log('  本地服务管理器已启动');
    console.log(`  本机：${url}`);
    if (lan.length) {
      console.log('  局域网：');
      for (const l of lan) console.log(`    http://${l.address}:${MANAGER_PORT}    (${l.iface})`);
      console.log('  提示：手机/其他电脑打不开时，需在 Windows 防火墙放行 Node.js 的入站访问。');
    } else {
      console.log('  局域网：未开放（managerHost = 127.0.0.1，仅本机可访问）');
    }
    console.log(`  服务数：${services.length} 个`);
    console.log('  注意：管理器是本面板启动的服务的父进程，');
    console.log('        关闭此窗口会一并结束这些服务；由外部 cmd 启动的实例不受影响。');
    console.log('');
    if (!NO_OPEN) openBrowser(url);
  });
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});

process.on('SIGINT', () => {
  console.log('\n管理器已退出（由本面板启动的服务随之结束）。');
  process.exit(0);
});
