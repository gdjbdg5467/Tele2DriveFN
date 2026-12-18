'use strict';
// Tele2Drive fnOS server: Web UI + REST API + WebDAV，全部走同一个 Node 进程。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const QRCode = require('qrcode');
const { IndexStore, norm, parentOf, baseOf, tagOf } = require('./lib/index-store');
const { createVault, openVault, wrapKey } = require('./lib/crypto');
const { TelegramStorage, validateKey, mediaInfo, CHANNEL_TITLE, PART_SIZE } = require('./lib/telegram');
const { DAV } = require('./lib/webdav');

const APPDEST = process.env.TRIM_APPDEST || path.resolve(__dirname, '..');
const ETC = process.env.TRIM_PKGETC || path.join(APPDEST, 'etc');
const VAR = process.env.TRIM_PKGVAR || path.join(APPDEST, 'var');
const PORT = Number(process.env.TRIM_SERVICE_PORT || process.env.PORT || 8978);
// TELE2DRIVE_SOCKET 设为空字符串可关闭 Unix socket（Docker 场景）
const SOCKET = process.env.TELE2DRIVE_SOCKET === '' ? null : (process.env.TELE2DRIVE_SOCKET || path.join(APPDEST, 'app.sock'));
// TELE2DRIVE_PREFIX 设为空字符串则 Web UI 挂在根路径（Docker 场景）
const PREFIX = (process.env.TELE2DRIVE_PREFIX !== undefined ? process.env.TELE2DRIVE_PREFIX : '/app/tele2drive').replace(/\/+$/, '');
const CONFIG_FILE = path.join(ETC, 'config.json');
const INDEX_FILE = path.join(VAR, 'index.json');
const VERSION = '1.0.0';

for (const d of [ETC, VAR, path.join(VAR, 'cache')]) fs.mkdirSync(d, { recursive: true });

function log(...a) { console.log(new Date().toISOString(), ...a); }

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') log('[config] read failed:', e.message);
    return {};
  }
}
const config = loadConfig();
function saveConfig() {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}
// Docker / 通用部署：用环境变量做首次初始化；已保存的配置优先，不会被覆盖
(function seedFromEnv() {
  const env = process.env;
  const seed = (key, value) => {
    if (value === undefined || value === null || String(value).trim() === '') return;
    if (config[key] !== undefined && config[key] !== null && config[key] !== '') return;
    config[key] = value;
  };
  seed('apiId', env.TELE2DRIVE_API_ID ? Number(env.TELE2DRIVE_API_ID) : undefined);
  seed('apiHash', env.TELE2DRIVE_API_HASH);
  seed('webdavToken', env.TELE2DRIVE_WEBDAV_TOKEN);
  seed('mountPath', env.TELE2DRIVE_MOUNT_PATH);
  if (env.TELE2DRIVE_AUTO_MOUNT !== undefined && config.autoMount === undefined) {
    config.autoMount = !/^(0|false|no|off)$/i.test(env.TELE2DRIVE_AUTO_MOUNT);
  }
  if (env.TELE2DRIVE_SYNC_AUTO !== undefined && config.syncAuto === undefined) {
    config.syncAuto = !/^(0|false|no|off)$/i.test(env.TELE2DRIVE_SYNC_AUTO);
  }
  seed('syncModo', env.TELE2DRIVE_SYNC_MODO);
  if (env.TELE2DRIVE_SYNC_INTERVALO) seed('syncIntervalo', Number(env.TELE2DRIVE_SYNC_INTERVALO));
  seed('syncHorario', env.TELE2DRIVE_SYNC_HORARIO);
  saveConfig();
})();
if (!config.webdavToken) {
  config.webdavToken = crypto.randomBytes(24).toString('hex');
  saveConfig();
}
if (!config.mountPath) {
  config.mountPath = '/vol1/1000/Tele2Drive';
  saveConfig();
}

const index = new IndexStore(INDEX_FILE);
index.load();
migrateLegacyPaths();

let storage = null;
let ready = false;
let user = null;
let loginState = 'idle'; // idle | code | password | qr
const qrSessions = new Map();
let backupTimer = null;
let lastBackupRev = -1;
let syncTimer = null;
const syncState = { running: false, progress: null, lastError: null };

function makeStorage() {
  if (!config.apiId || !config.apiHash) return null;
  const s = new TelegramStorage({
    apiId: config.apiId,
    apiHash: config.apiHash,
    session: config.session || '',
    log: (...a) => log('[telegram]', ...a),
  });
  if (config.vault && config.encryptionUnlocked) {
    // 解锁状态不写盘，重启后需重新输入密码
  }
  return s;
}

async function initStorage({ relogin = false } = {}) {
  storage = makeStorage();
  ready = false;
  user = null;
  if (!storage) return;
  try {
    await storage.connect();
    if (await storage.isAuthorized()) {
      user = await storage.me();
      const ch = await storage.ensureChannel(config.channel);
      config.channel = { id: ch.id, hash: ch.hash, title: ch.title };
      saveConfig();
      if (!index.nodes.size || !index.get('/')) index.load();
      ready = true;
      log('[init] Telegram 已连接:', user.name, '频道:', ch.title);
      scheduleBackup();
      scheduleSync();
    } else {
      log('[init] 会话无效，等待登录');
    }
  } catch (e) {
    log('[init] 连接 Telegram 失败:', e.message);
  }
}

async function saveSessionAndChannel() {
  if (!storage) return;
  config.session = storage.sessionString();
  const ch = await storage.ensureChannel(config.channel);
  config.channel = { id: ch.id, hash: ch.hash, title: ch.title };
  saveConfig();
  user = await storage.me();
  ready = true;
  scheduleBackup();
  scheduleSync();
  log('[auth] 登录完成，频道:', ch.title);
  maybeAutoMount().catch((e) => log('[mount]', e.message));
}

function scheduleBackup() {
  if (backupTimer) clearInterval(backupTimer);
  backupTimer = setInterval(() => {
    if (!ready || !storage || !config.channel) return;
    if (index.rev === lastBackupRev) return;
    lastBackupRev = index.rev;
    storage.backupIndex(index.toJSON())
      .then((msgId) => { config.indexMsgId = msgId; saveConfig(); log('[backup] 索引已备份到频道'); })
      .catch((e) => log('[backup] 失败:', e.message));
  }, 5 * 60 * 1000);
  backupTimer.unref();
}

// ---------- 同步引擎（手动与自动共用） ----------
function safeFolderName(t) {
  return String(t || '').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Telegram';
}

/** 把选中的会话里新出现的文件导入网盘，目录直接放在根目录下：/<会话名>。 */
async function runSync(chosen, trigger = 'manual') {
  if (syncState.running) throw Object.assign(new Error('同步正在进行中'), { code: 'EBUSY' });
  const list = (chosen || []).filter((c) => c && c.on !== false);
  if (!list.length) throw Object.assign(new Error('请先选择要同步的会话'), { code: 'EINVAL' });
  syncState.running = true;
  syncState.lastError = null;
  let added = 0, skipped = 0;
  try {
    for (const conv of list) {
      const dir = norm('/' + safeFolderName(conv.title || conv.key));
      syncState.progress = { key: conv.key, title: conv.title || conv.key, dir };
      try {
        index.mkdirp(dir);
        // 已存在于索引里的 Telegram 消息不再重复导入
        const known = index.usedTags();
        const cursor = Number((config.syncCursor || {})[conv.key] || 0);
        let a = 0, s = 0, maxId = cursor;
        for await (const x of storage.scanMedia(conv.ref, cursor)) {
          if (x.msg.id > maxId) maxId = x.msg.id;
          if (isIndexBackup(x)) { s++; continue; }
          const tag = `${conv.ref.type}${conv.ref.id || ''}:${x.msg.id}`;
          if (known.has(tag)) { s++; continue; }
          const name = uniqueName(dir, x.info.name);
          index.putFile(dir + '/' + name, {
            size: x.info.size,
            parts: [{ msgId: x.msg.id, size: x.info.size, chat: conv.ref, thumb: x.info.thumb }],
            mtime: (x.msg.date || 0) * 1000,
          });
          known.add(tag);
          a++;
        }
        // 完整扫描后推进游标，下次只扫描新消息；已存在的消息靠 known 集合兜底
        config.syncCursor = config.syncCursor || {};
        config.syncCursor[conv.key] = maxId;
        added += a; skipped += s;
        log('[sync]', trigger, conv.key, '新增', a, '跳过', s);
      } catch (e) {
        syncState.lastError = `${conv.title || conv.key}: ${e.message}`;
        log('[sync]', conv.key, '失败:', e.message);
      }
    }
    config.syncUltimo = Date.now();
    saveConfig();
    index.saveNow();
    return { ok: true, added, skipped };
  } finally {
    syncState.running = false;
    syncState.progress = null;
  }
}

/** 计算下一次自动同步的时间戳；返回 null 表示不启用。 */
function nextSyncAt(now = Date.now()) {
  if (!config.syncAuto) return null;
  const last = Number(config.syncUltimo) || 0;
  if (config.syncModo === 'horario') {
    const [hh, mm] = String(config.syncHorario || '03:00').split(':').map((n) => Number(n) || 0);
    const d = new Date(now);
    const today = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0, 0).getTime();
    if (now < today) return today;
    if (last >= today) return today + 86400000; // 今天已同步过，明天同一时间
    return now; // 已到点且今天还没同步，立即执行
  }
  const min = Math.max(5, Number(config.syncIntervalo) || 60);
  return last ? last + min * 60000 : now;
}

function scheduleSync() {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = setInterval(() => {
    if (!config.syncAuto || !ready || !storage || syncState.running) return;
    const due = nextSyncAt();
    if (due === null || Date.now() < due) return;
    const chosen = (config.syncConversas || []).filter((c) => c.on);
    if (!chosen.length) return;
    runSync(chosen, 'auto').catch((e) => log('[sync] 自动同步失败:', e.message));
  }, 60 * 1000);
  syncTimer.unref();
}

// ---------- 旧路径迁移：/Telegram/<名称> → /<名称> ----------
function migrateLegacyPaths() {
  const LEGACY = '/Telegram';
  const root = index.get(LEGACY);
  if (!root || root.type !== 'dir') return;
  let moved = 0;
  for (const child of index.list(LEGACY)) {
    const dest = '/' + baseOf(child.path);
    try {
      const exists = index.get(dest);
      if (!exists) { index.move(child.path, dest, false); moved++; continue; }
      if (exists.type === 'dir' && child.type === 'dir') {
        for (const sub of index.list(child.path)) {
          const d2 = dest + '/' + baseOf(sub.path);
          if (!index.get(d2)) { index.move(sub.path, d2, false); moved++; }
        }
        if (!index.list(child.path).length) index.remove(child.path);
      }
    } catch (e) { log('[migrate]', child.path, e.message); }
  }
  try { if (!index.list(LEGACY).length) index.remove(LEGACY); } catch {}
  if (moved) { index.saveNow(); log('[migrate] 已把 /Telegram 下的目录迁移到根目录，共', moved, '项'); }
}

// ---------- 共享的删除逻辑：只删不再被引用的 Telegram 消息 ----------
// 只有本应用自己上传的消息（主频道，或带 owner 标记的文件夹频道）才允许删除；
// 从别的会话「导入」的消息永远不删，避免误删用户原频道里的文件。
function deleteUnused(parts) {
  if (!storage || !parts || !parts.length) return;
  const used = index.usedTags();
  const groups = new Map();
  for (const p of parts) {
    if (p.chat && !p.owner) continue; // 导入的消息不删除
    const tag = p.chat ? `${p.chat.type}${p.chat.id || ''}:${p.msgId}` : `main:${p.msgId}`;
    if (used.has(tag)) continue;
    const k = JSON.stringify(p.chat || null);
    if (!groups.has(k)) groups.set(k, { ref: p.chat || null, items: [] });
    groups.get(k).items.push(p);
  }
  for (const { ref, items } of groups.values()) storage.deleteMessages(items, ref).catch((e) => log('[delete]', e.message));
}

// 索引备份消息（Telegram 里的索引文件）不是用户文件，同步/导入时必须跳过。
const INDEX_BACKUP_RE = /^(tele2drive-index|teledisco-indice)(\s*\(\d+\))?\.json$/i;
function isIndexBackup(x) {
  const name = String((x.info && x.info.name) || '');
  const caption = String((x.msg && x.msg.message) || '');
  if (INDEX_BACKUP_RE.test(name)) return true;
  return /#tele2drive-v1|#teledisco-v1/i.test(caption) && /index\s+rev/i.test(caption);
}

function channelForPath(filePath) {
  let p = parentOf(norm(filePath));
  for (;;) {
    const node = index.get(p);
    if (node && node.channel) return node.channel;
    if (p === '/') return null;
    p = parentOf(p);
  }
}

const dav = new DAV({
  index,
  storage: { newUpload: (...a) => storage.newUpload(...a), readRange: (...a) => storage.readRange(...a), deleteMessages: (...a) => storage.deleteMessages(...a) },
  prefix: '/dav',
  token: config.webdavToken,
  log: (...a) => log('[dav]', ...a),
  hooks: {
    encryptKey: () => (storage && config.encryptionEnabled ? storage.key : null),
    canDecrypt: () => !!(storage && storage.key),
    channelFor: async (p) => channelForPath(p),
    deleteUnused,
    onMoveFolder: async (node, to) => {
      if (node.channel) {
        try { await storage.renameChannel(node.channel, baseOf(to)); }
        catch (e) { log('[channel] rename failed:', e.message); }
      }
    },
  },
});

// ---------- 本地目录挂载（rclone FUSE） ----------
const MOUNT_PID = path.join(VAR, 'mount.pid');
const RCLONE_CONF = path.join(ETC, 'rclone.conf');
const MOUNT_LOG = path.join(VAR, 'mount.log');
const MOUNT_ERROR = path.join(VAR, 'mount.error');

function setMountError(msg) {
  try { if (msg) fs.writeFileSync(MOUNT_ERROR, String(msg)); else fs.rmSync(MOUNT_ERROR, { force: true }); } catch {}
}

function writeRcloneConfig() {
  // rclone 会 deobfuscate pass 字段，明文令牌反而变成乱码；改用 bearer_token 直连
  const conf = [
    '[tele2drive]',
    'type = webdav',
    `url = http://127.0.0.1:${PORT}/dav`,
    'vendor = other',
    `bearer_token = ${config.webdavToken}`,
    '',
  ].join('\n');
  fs.writeFileSync(RCLONE_CONF, conf, { mode: 0o600 });
}
writeRcloneConfig();

function rcloneBin() {
  if (process.env.RCLONE_BIN && fs.existsSync(process.env.RCLONE_BIN)) return process.env.RCLONE_BIN;
  const arch = String(process.env.TRIM_SYS_ARCH || process.arch || '').toLowerCase();
  const name = /arm|aarch/.test(arch) && !/x86_64|amd64/.test(arch) ? 'rclone-arm64' : 'rclone-amd64';
  const p = path.join(APPDEST, 'bin', name);
  if (fs.existsSync(p)) return p;
  const sys = runCmd('which', ['rclone']);
  if (sys) return sys;
  throw new Error(`找不到 rclone（可设置环境变量 RCLONE_BIN 指定路径）：${name}`);
}

function mountInfo() {
  try {
    const pid = Number(fs.readFileSync(MOUNT_PID, 'utf8').trim());
    if (!pid) return null;
    process.kill(pid, 0);
    const pathFile = MOUNT_PID + '.path';
    const mountPath = fs.existsSync(pathFile) ? fs.readFileSync(pathFile, 'utf8').trim() : (config.mountPath || '');
    return { letter: 'T', mode: 'rclone', path: mountPath, pid };
  } catch { return null; }
}

function runCmd(cmd, args) {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 15000 }).trim(); }
  catch { return ''; }
}

async function maybeAutoMount() {
  if (!ready || config.autoMount === false || !config.mountPath) return;
  try { await mountDrive('T'); }
  catch (e) { log('[mount] 自动挂载失败:', e.message); }
}

async function mountDrive(letter) {
  const mountPath = config.mountPath;
  if (!mountPath || !path.isAbsolute(mountPath)) throw new Error('请先在设置中填写有效的挂载目录（绝对路径）');
  if (mountInfo()) { setMountError(''); return { letter: 'T', mode: 'rclone', path: mountPath, pid: Number(fs.readFileSync(MOUNT_PID, 'utf8')) }; }
  fs.mkdirSync(mountPath, { recursive: true });
  writeRcloneConfig();
  let uid = 1000, gid = 100;
  // 挂载目录由 root 创建后属主是 root；应沿用其父目录（用户个人空间）的属主
  const ownerSource = path.dirname(mountPath);
  const nums = runCmd('stat', ['-c', '%u:%g', fs.existsSync(ownerSource) ? ownerSource : mountPath]);
  if (/^\d+:\d+$/.test(nums)) { uid = Number(nums.split(':')[0]); gid = Number(nums.split(':')[1]); }
  // Docker 场景：用环境变量显式指定挂载后文件属主
  if (process.env.TELE2DRIVE_UID) uid = Number(process.env.TELE2DRIVE_UID);
  if (process.env.TELE2DRIVE_GID) gid = Number(process.env.TELE2DRIVE_GID);
  const args = [
    'mount', 'tele2drive:', mountPath,
    '--config', RCLONE_CONF,
    '--uid', String(uid), '--gid', String(gid),
    '--allow-other', '--allow-non-empty',
    '--vfs-cache-mode', 'writes',
    '--vfs-cache-max-age', '1h',
    '--dir-cache-time', '30s',
    '--poll-interval', '30s',
    '--umask', '002',
    '--log-file', MOUNT_LOG,
    '--log-level', 'INFO',
  ];
  const out = fs.openSync(MOUNT_LOG, 'a');
  const child = spawn(rcloneBin(), args, { detached: true, stdio: ['ignore', out, out] });
  child.unref();
  fs.closeSync(out);
  fs.writeFileSync(MOUNT_PID, String(child.pid));
  fs.writeFileSync(MOUNT_PID + '.path', mountPath);
  // 等待 FUSE 就绪
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (!mountInfo()) break;
    const raw = runCmd('cat', ['/proc/mounts']);
    if (raw.includes(mountPath)) {
      config.autoMount = true;
      saveConfig();
      setMountError('');
      return { letter: 'T', mode: 'rclone', path: mountPath, pid: child.pid };
    }
  }
  fs.rmSync(MOUNT_PID, { force: true });
  fs.rmSync(MOUNT_PID + '.path', { force: true });
  const tail = fs.existsSync(MOUNT_LOG) ? fs.readFileSync(MOUNT_LOG, 'utf8').split('\n').slice(-8).join('\n') : '';
  const msg = '挂载失败，请确认系统已启用 FUSE 且挂载目录可访问。' + (tail ? '\n' + tail : '');
  setMountError(msg);
  throw new Error(msg);
}

async function unmountDrive() {
  const info = mountInfo();
  if (!info) return { ok: true };
  runCmd('fusermount', ['-u', info.path]);
  runCmd('umount', [info.path]);
  try { process.kill(info.pid, 'SIGTERM'); } catch {}
  fs.rmSync(MOUNT_PID, { force: true });
  fs.rmSync(MOUNT_PID + '.path', { force: true });
  return { ok: true };
}

function originalState() {
  const m = mountInfo();
  let status = 'desconectado';
  if (loginState === 'qr') status = 'aguardando-qr';
  else if (loginState === 'code') status = 'aguardando-codigo';
  else if (loginState === 'password') status = 'aguardando-senha';
  else if (ready) status = m ? 'montado' : 'conectado';

  let qr = null;
  for (const s of qrSessions.values()) if (s.qr) { qr = { dataUrl: s.qr }; break; }

  const logs = [];
  for (const f of [path.join(VAR, 'server.log'), MOUNT_LOG]) {
    if (fs.existsSync(f)) logs.push(...fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-120));
  }
  const convs = config.syncConversas || [];
  return {
    versao: VERSION,
    variante: 'public',
    status,
    hasApi: !!(config.apiId && config.apiHash),
    user: ready ? user : null,
    qr,
    semRede: false,
    mounted: m,
    mountPath: config.mountPath || '',
    mountError: fs.existsSync(MOUNT_ERROR) ? fs.readFileSync(MOUNT_ERROR, 'utf8') : '',
    letter: 'T',
    freeLetters: ['T'],
    stats: index.stats(),
    winfsp: true,
    channel: config.channel || null,
    miniaturas: null,
    previas: null,
    pastaCache: config.mountPath || '',
    cifra: {
      existe: !!config.vault,
      precisaSenha: !!(config.vault && storage && !storage.key),
      desbloqueada: !!(config.vault && storage && storage.key),
      ligado: !!config.encryptionEnabled,
    },
    apiKey: {
      source: config.apiId && config.apiHash ? 'user' : 'none',
      apiId: config.apiId ? String(config.apiId) : '',
    },
    activity: [...dav.transfers.values()],
    log: logs.slice(-200),
    sync: {
      rodando: syncState.running,
      progresso: syncState.progress,
      erro: syncState.lastError,
      ultimo: config.syncUltimo || null,
      marcadas: convs.filter((c) => c.on).length,
      auto: !!config.syncAuto,
      modo: config.syncModo || 'intervalo',
      intervaloMin: config.syncIntervalo || 60,
      horario: config.syncHorario || '03:00',
      proxima: nextSyncAt(),
      pastas: index.list('/')
        .filter((n) => n.type === 'dir' && n.channel)
        .map((n) => ({ path: n.path, title: n.channel.title, arquivos: index.list(n.path).filter((x) => x.type === 'file').length, off: false, apagado: false, chave: n.path })),
    },
    syncKeys: convs.filter((c) => c.on).map((c) => c.key),
  };
}

// ---------- HTTP 工具 ----------
function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(Object.assign(new Error('请求体过大'), { code: 'TOO_LARGE' })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); }
  catch { throw Object.assign(new Error('JSON 格式错误'), { code: 'EINVAL' }); }
}
function requireReady() {
  if (!ready || !storage) throw Object.assign(new Error('尚未登录 Telegram'), { code: 'EACCES' });
}
function requireAdmin(req, url) {
  if (isTrusted(req)) return true;
  const token = req.headers['x-auth-token'] || url.searchParams.get('token');
  return !!token && token === config.webdavToken;
}
function isTrusted(req) {
  // 统一网关走 Unix socket；TCP 直连需要令牌（页面已自动带上）
  return !!req.socket.localPath;
}

// ---------- 静态页面 ----------
const WEB_DIR = path.join(__dirname, '..', 'ui', 'web');
// 首次打开时网关对子资源的请求偶发失败，直接把 CSS/JS 内嵌进 HTML，保证一次请求完整渲染
const WEB_CSS = fs.existsSync(path.join(WEB_DIR, 'style.css')) ? fs.readFileSync(path.join(WEB_DIR, 'style.css')) : Buffer.from('');
const WEB_JS = fs.existsSync(path.join(WEB_DIR, 'app.js')) ? fs.readFileSync(path.join(WEB_DIR, 'app.js')) : Buffer.from('');
const STATIC = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon',
};
function serveStatic(res, rel, req) {
  let p = decodeURIComponent(rel || '/');
  if (p === '/' || p === '') p = '/index.html';
  p = path.normalize(p).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(WEB_DIR, p);
  if (!file.startsWith(WEB_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { fs.readFile(path.join(WEB_DIR, 'index.html'), (e2, idx) => {
      if (e2) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': STATIC['.html'], 'Cache-Control': 'no-store' });
      res.end(injectToken(idx, req));
    }); return; }
    let out = data;
    if (path.extname(file).toLowerCase() === '.html') out = injectToken(data, req);
    res.writeHead(200, { 'Content-Type': STATIC[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(out);
  });
}
function injectToken(buf, req) {
  const urlPath = req ? new URL(req.url, 'http://x').pathname : '/';
  const base = PREFIX && urlPath.startsWith(PREFIX) ? PREFIX + '/' : '/';
  const tag = `<base href="${base}"></head>`;
  let s = buf.toString('utf8');
  s = s.includes('</head>') ? s.replace('</head>', tag) : tag + s;
  s = s.replace('<link rel="stylesheet" href="style.css">', '<style>' + WEB_CSS.toString('utf8') + '</style>');
  s = s.replace('<script src="app.js"></script>',
    '<script>window.T2D_TOKEN=' + JSON.stringify(config.webdavToken) + ';</script>' +
    '<script>' + WEB_JS.toString('utf8') + '</script>');
  return Buffer.from(s);
}

function nodeView(n) {
  const v = { path: n.path, name: baseOf(n.path), type: n.type, mtime: n.mtime, ctime: n.ctime };
  if (n.type === 'file') {
    v.size = n.size || 0;
    v.encrypted = !!(n.parts || []).find((p) => p.iv);
    v.parts = (n.parts || []).length;
  } else {
    v.channel = n.channel || null;
  }
  return v;
}

// 清理索引里的重复条目：同一批 Telegram 消息只保留一个文件节点，
// 并移除被误导入的索引备份文件。只改索引，不删除任何 Telegram 消息。
function dedupeIndex({ dryRun = false } = {}) {
  const groups = new Map();
  const removals = [];
  for (const node of index.nodes.values()) {
    if (node.type !== 'file') continue;
    if (INDEX_BACKUP_RE.test(baseOf(node.path))) {
      removals.push({ path: node.path, reason: 'index-backup' });
      continue;
    }
    const key = (node.parts || []).map(tagOf).sort().join('|');
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.ctime || 0) - (b.ctime || 0) || a.path.length - b.path.length || a.path.localeCompare(b.path));
    for (const n of list.slice(1)) removals.push({ path: n.path, reason: 'duplicate', keep: list[0].path });
  }
  if (!dryRun) {
    for (const r of removals) {
      try { index.remove(r.path); } catch (e) { log('[dedupe]', r.path, e.message); }
    }
  }
  return { ok: true, dryRun, removed: removals.length, items: removals.slice(0, 200), stats: index.stats() };
}

function uniqueName(dir, name) {
  let candidate = name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let i = 2;
  while (index.get(norm(dir === '/' ? '/' + candidate : dir + '/' + candidate))) {
    candidate = `${stem} (${i++})${ext}`;
  }
  return candidate;
}

// ---------- 路由 ----------
async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { pathname = url.pathname; }

  if (pathname.startsWith('/dav')) {
    if (!ready && ['PUT', 'GET', 'HEAD', 'DELETE', 'MKCOL', 'MOVE', 'COPY'].includes(req.method)) {
      return json(res, 503, { error: 'Telegram 尚未连接，无法读写文件' });
    }
    return dav.handle(req, res);
  }

  if (PREFIX && pathname.startsWith(PREFIX + '/')) pathname = pathname.slice(PREFIX.length);
  else if (PREFIX && pathname === PREFIX) pathname = '/';

  if (pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, version: VERSION, loggedIn: ready, mounted: !!mountInfo() }));
  }

  if (pathname === '/token.js' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`window.T2D_TOKEN=${JSON.stringify(config.webdavToken)};`);
  }

  if (pathname.startsWith('/api/')) {
    if (!requireAdmin(req, url)) return json(res, 401, { error: '需要 WebDAV 访问令牌（X-Auth-Token 或 ?token=）' });
    return api(req, res, url, pathname);
  }

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(res, pathname, req);
  res.writeHead(405); res.end();
}

async function api(req, res, url, p) {
  const method = req.method;

  // 原项目界面使用的兼容状态接口
  if (p === '/api/state' && method === 'GET') return json(res, 200, originalState());

  if (p === '/api/mount' && method === 'POST') {
    requireReady();
    const body = await readJson(req);
    if (body && body.path) { config.mountPath = String(body.path); saveConfig(); }
    const m = await mountDrive(body && body.letter);
    return json(res, 200, m);
  }

  if (p === '/api/unmount' && method === 'POST') return json(res, 200, await unmountDrive());

  if (p === '/api/mount/diagnose' && method === 'GET') {
    let bin = '', exists = false;
    try { bin = rcloneBin(); exists = fs.existsSync(bin); } catch (e) { bin = e.message; }
    return json(res, 200, {
      mountPath: config.mountPath || '',
      autoMount: config.autoMount !== false,
      mounted: !!mountInfo(),
      rclone: bin,
      rcloneExists: exists,
      fuseDevice: fs.existsSync('/dev/fuse'),
      error: fs.existsSync(MOUNT_ERROR) ? fs.readFileSync(MOUNT_ERROR, 'utf8') : '',
      logTail: fs.existsSync(MOUNT_LOG) ? fs.readFileSync(MOUNT_LOG, 'utf8').split('\n').slice(-20).join('\n') : '',
    });
  }

  if (p === '/api/key/validate' && method === 'POST') {
    const { apiId, apiHash } = await readJson(req);
    await validateKey(apiId, apiHash);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/key/clear' && method === 'POST') {
    config.apiId = ''; config.apiHash = ''; config.session = '';
    saveConfig();
    await unmountDrive();
    await initStorage();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/options' && method === 'GET') {
    return json(res, 200, {
      autoMount: config.autoMount !== false,
      autoStart: false,
      cacheSizeGB: 10,
      miniaturas: false,
      modoEnvio: 'direto',
      cachePreviasMB: 0,
      pastaCache: config.mountPath || '',
      pastaCachePadrao: !config.mountPath,
      portable: false,
    });
  }

  if (p === '/api/options' && method === 'POST') {
    const o = await readJson(req);
    if ('autoMount' in o) config.autoMount = !!o.autoMount;
    if (o.pastaCache !== undefined) config.mountPath = String(o.pastaCache).trim();
    saveConfig();
    return json(res, 200, { remontar: '' });
  }

  if (p === '/api/sync/config' && method === 'POST') {
    const o = await readJson(req);
    if (Array.isArray(o.conversas) && o.conversas.length) config.syncConversas = o.conversas;
    if ('auto' in o) config.syncAuto = !!o.auto;
    if (o.modo) config.syncModo = String(o.modo);
    if (o.intervaloMin) config.syncIntervalo = Number(o.intervaloMin);
    if (o.horario) config.syncHorario = String(o.horario);
    saveConfig();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/sync/run' && method === 'POST') {
    requireReady();
    const chosen = (config.syncConversas || []).filter((c) => c.on);
    if (!chosen.length) throw Object.assign(new Error('请先选择要同步的会话'), { code: 'EINVAL' });
    if (syncState.running) throw Object.assign(new Error('同步正在进行中'), { code: 'EBUSY' });
    runSync(chosen, 'manual').catch((e) => log('[sync]', e.message));
    return json(res, 200, { ok: true });
  }

  if (p === '/api/sync/dedupe' && method === 'POST') {
    requireReady();
    const body = await readJson(req).catch(() => ({}));
    const result = dedupeIndex({ dryRun: !!(body && body.dryRun) });
    if (!result.dryRun) index.saveNow();
    return json(res, 200, result);
  }

  if (p === '/api/status' && method === 'GET') {
    return json(res, 200, {
      version: VERSION,
      configured: !!(config.apiId && config.apiHash),
      configuredApiId: config.apiId ? String(config.apiId) : '',
      loggedIn: ready,
      loginState,
      user,
      channel: config.channel || null,
      stats: index.stats(),
      rev: index.rev,
      encryption: {
        enabled: !!config.encryptionEnabled,
        unlocked: !!(storage && storage.key),
        vault: config.vault ? { id: config.vault.id, at: config.vault.at } : null,
      },
      webdav: {
        token: config.webdavToken,
        url: `http://<NAS地址>:${PORT}/dav`,
      },
      transfers: [...dav.transfers.values()],
    });
  }

  if (p === '/api/config/apikey' && method === 'POST') {
    const body = await readJson(req);
    const id = String(body.apiId || '').trim();
    const hash = String(body.apiHash || '').trim();
    if (body.validate !== false) await validateKey(id, hash);
    const changed = String(config.apiId) !== id || config.apiHash !== hash;
    config.apiId = Number(id);
    config.apiHash = hash;
    if (changed) { config.session = ''; config.indexMsgId = null; }
    saveConfig();
    await initStorage();
    return json(res, 200, { ok: true, loggedIn: ready, user });
  }

  if (p === '/api/auth/send-code' && method === 'POST') {
    requireConfig();
    const { phone } = await readJson(req);
    const temp = makeFreshStorage();
    await temp.connect();
    const r = await temp.sendCode(phone);
    loginState = 'code';
    state.auth = temp;
    return json(res, 200, r);
  }

  if (p === '/api/auth/sign-in' && method === 'POST') {
    requireAuth('code');
    const { code } = await readJson(req);
    const r = await state.auth.signIn(code);
    if (r.needPassword) { loginState = 'password'; return json(res, 200, r); }
    storage = state.auth; state.auth = null; loginState = 'idle';
    await saveSessionAndChannel();
    return json(res, 200, { ok: true, user });
  }

  if (p === '/api/auth/password' && method === 'POST') {
    if (loginState !== 'password' || !state.auth) throw Object.assign(new Error('当前无需两步验证密码'), { code: 'EINVAL' });
    const { password } = await readJson(req);
    await state.auth.checkPassword(password);
    storage = state.auth; state.auth = null; loginState = 'idle';
    await saveSessionAndChannel();
    return json(res, 200, { ok: true, user });
  }

  if (p === '/api/auth/qr/start' && method === 'POST') {
    requireConfig();
    const temp = makeFreshStorage();
    await temp.connect();
    const id = crypto.randomBytes(6).toString('hex');
    const sess = { storage: temp, cancel: { cancelled: false }, status: 'waiting', qr: null, url: null, expires: 0, error: null };
    qrSessions.set(id, sess);
    loginState = 'qr';
    temp.qrLogin(
      (u, expires) => {
        if (sess.cancel.cancelled) return;
        sess.url = u;
        sess.expires = expires;
        QRCode.toDataURL(u, { width: 320, margin: 2, color: { dark: '#102040', light: '#ffffff' } })
          .then((d) => { sess.qr = d; }).catch(() => {});
      },
      sess.cancel,
    ).then(async (r) => {
      if (r.needPassword) { sess.status = 'password'; loginState = 'password'; state.auth = temp; }
      else {
        storage = temp; sess.status = 'ok'; loginState = 'idle';
        state.auth = null;
        await saveSessionAndChannel();
      }
    }).catch((e) => {
      sess.status = 'error'; sess.error = e.message; if (loginState === 'qr') loginState = 'idle';
    });
    return json(res, 200, { id });
  }

  if (p === '/api/auth/qr/poll' && method === 'GET') {
    const sess = qrSessions.get(url.searchParams.get('id'));
    if (!sess) return json(res, 404, { error: '二维码会话不存在' });
    return json(res, 200, { status: sess.status, url: sess.url, qr: sess.qr, expires: sess.expires, error: sess.error });
  }

  if (p === '/api/auth/qr/cancel' && method === 'POST') {
    const { id } = await readJson(req);
    const sess = qrSessions.get(id);
    if (sess) { sess.cancel.cancelled = true; if (sess.cancel.wake) sess.cancel.wake(); qrSessions.delete(id); }
    if (loginState === 'qr') loginState = 'idle';
    return json(res, 200, { ok: true });
  }

  if (p === '/api/auth/logout' && method === 'POST') {
    requireReady();
    await storage.logout();
    config.session = '';
    saveConfig();
    await initStorage();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/files' && method === 'GET') {
    requireReady();
    const dir = norm(url.searchParams.get('path') || '/');
    const node = index.get(dir);
    if (!node || node.type !== 'dir') throw Object.assign(new Error('目录不存在'), { code: 'ENOENT' });
    return json(res, 200, { path: dir, items: index.list(dir).map(nodeView) });
  }

  if (p === '/api/upload' && method === 'PUT') {
    requireReady();
    const dest = norm(url.searchParams.get('path') || '');
    if (!dest || dest === '/') throw Object.assign(new Error('目标路径无效'), { code: 'EINVAL' });
    return dav.put(req, res, dest);
  }

  if (p === '/api/download' && method === 'GET') {
    requireReady();
    const file = norm(url.searchParams.get('path') || '');
    return dav.get(req, res, file);
  }

  if (p === '/api/folder' && method === 'POST') {
    requireReady();
    const body = await readJson(req);
    const dir = norm(body.path || '');
    if (!dir || dir === '/') throw Object.assign(new Error('路径无效'), { code: 'EINVAL' });
    const existing = index.get(dir);
    if (existing && existing.type !== 'dir') throw Object.assign(new Error('同名项不是文件夹'), { code: 'EISDIR' });
    let node = existing;
    if (body.channel && node && node.channel) {
      return json(res, 200, { ok: true, node: nodeView(node), message: '该文件夹已绑定频道' });
    }
    if (body.channel) {
      const ch = await storage.createChannel(baseOf(dir));
      const ref = { type: 'channel', id: ch.id, hash: ch.hash, title: ch.title };
      if (node) { node.channel = ref; index.changed(); }
      else node = index.mkdir(dir, { channel: ref });
    } else {
      if (node) throw Object.assign(new Error('文件夹已存在'), { code: 'EEXIST' });
      node = index.mkdir(dir);
    }
    return json(res, 201, { ok: true, node: nodeView(node) });
  }

  if (p === '/api/move' && method === 'POST') {
    requireReady();
    const { from, to, overwrite } = await readJson(req);
    const removed = index.move(norm(from || ''), norm(to || ''), !!overwrite);
    deleteUnused(removed);
    const node = index.get(norm(to));
    if (node && node.type === 'dir' && node.channel) {
      storage.renameChannel(node.channel, baseOf(to)).catch((e) => log('[channel] rename:', e.message));
    }
    return json(res, 200, { ok: true, node: nodeView(node) });
  }

  if (p === '/api/copy' && method === 'POST') {
    requireReady();
    const { from, to, overwrite } = await readJson(req);
    const removed = index.copy(norm(from || ''), norm(to || ''), !!overwrite);
    deleteUnused(removed);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/files' && method === 'DELETE') {
    requireReady();
    const file = norm(url.searchParams.get('path') || '');
    const node = index.get(file);
    if (!node) throw Object.assign(new Error('不存在'), { code: 'ENOENT' });
    const removed = index.remove(file);
    deleteUnused(removed);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/encryption/setup' && method === 'POST') {
    requireReady();
    const { password } = await readJson(req);
    const { key, vault } = createVault(password);
    config.vault = vault;
    config.encryptionEnabled = true;
    saveConfig();
    storage.key = key;
    return json(res, 200, { ok: true, vault: { id: vault.id, at: vault.at } });
  }

  if (p === '/api/encryption/unlock' && method === 'POST') {
    requireReady();
    if (!config.vault) throw Object.assign(new Error('尚未设置加密密码'), { code: 'EINVAL' });
    const { password } = await readJson(req);
    storage.key = openVault(config.vault, password);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/encryption/lock' && method === 'POST') {
    if (storage) storage.key = null;
    return json(res, 200, { ok: true });
  }

  if (p === '/api/encryption/rewrap' && method === 'POST') {
    requireReady();
    if (!config.vault || !storage.key) throw Object.assign(new Error('请先解锁'), { code: 'EINVAL' });
    const { oldPassword, password } = await readJson(req);
    openVault(config.vault, oldPassword);
    config.vault = wrapKey(storage.key, password);
    saveConfig();
    return json(res, 200, { ok: true, vault: { id: config.vault.id, at: config.vault.at } });
  }

  if (p === '/api/encryption/enable' && method === 'POST') {
    if (!config.vault) throw Object.assign(new Error('请先创建加密密码'), { code: 'EINVAL' });
    config.encryptionEnabled = true;
    saveConfig();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/encryption/disable-no-password' && method === 'POST') {
    config.encryptionEnabled = false;
    saveConfig();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/encryption/disable' && method === 'POST') {
    const { password } = await readJson(req);
    if (config.vault) openVault(config.vault, password);
    config.encryptionEnabled = false;
    saveConfig();
    if (storage) storage.key = null;
    return json(res, 200, { ok: true });
  }

  if (p === '/api/channels' && method === 'GET') {
    requireReady();
    return json(res, 200, { items: await storage.listConversations() });
  }

  if (p === '/api/import/preview' && method === 'GET') {
    requireReady();
    const key = url.searchParams.get('key');
    const limit = Math.min(50, Number(url.searchParams.get('limit') || 20));
    const convs = await storage.listConversations();
    const conv = convs.find((c) => c.key === key);
    if (!conv) throw Object.assign(new Error('会话不存在'), { code: 'ENOENT' });
    const known = index.usedTags();
    const items = [];
    for await (const x of storage.scanMedia(conv.ref, 0)) {
      if (isIndexBackup(x)) continue;
      const tag = `${conv.ref.type}${conv.ref.id || ''}:${x.msg.id}`;
      items.push({ id: x.msg.id, name: x.info.name, size: x.info.size, mime: x.info.mime, imported: known.has(tag) });
      if (items.length >= limit) break;
    }
    return json(res, 200, { title: conv.title, items });
  }

  if (p === '/api/import/run' && method === 'POST') {
    requireReady();
    const { key, target, limit, minId, force } = await readJson(req);
    const convs = await storage.listConversations();
    const conv = convs.find((c) => c.key === key);
    if (!conv) throw Object.assign(new Error('会话不存在'), { code: 'ENOENT' });
    const dir = norm(target || '/import');
    index.mkdirp(dir);
    const known = index.usedTags();
    const max = Math.min(200, Number(limit || 20));
    let added = 0, skipped = 0;
    for await (const x of storage.scanMedia(conv.ref, minId || 0)) {
      if (isIndexBackup(x)) { skipped++; continue; }
      const tag = `${conv.ref.type}${conv.ref.id || ''}:${x.msg.id}`;
      if (!force && known.has(tag)) { skipped++; continue; }
      const name = uniqueName(dir, x.info.name);
      index.putFile(dir === '/' ? '/' + name : dir + '/' + name, {
        size: x.info.size,
        parts: [{ msgId: x.msg.id, size: x.info.size, chat: conv.ref, thumb: x.info.thumb }],
        mtime: (x.msg.date || 0) * 1000,
      });
      known.add(tag);
      added++;
      if (added >= max) break;
    }
    index.saveNow();
    return json(res, 200, { ok: true, added, skipped, path: dir });
  }

  if (p === '/api/restore' && method === 'POST') {
    requireReady();
    const body = await readJson(req);
    if (!body.confirm) throw Object.assign(new Error('请确认覆盖当前索引'), { code: 'EINVAL' });
    const found = await storage.findLatestIndex(config.indexMsgId);
    if (!found || found.same || !found.data) throw Object.assign(new Error('频道中没有更新的索引备份'), { code: 'ENOENT' });
    index.fromJSON(found.data);
    index.saveNow();
    config.indexMsgId = found.msgId;
    saveConfig();
    return json(res, 200, { ok: true, msgId: found.msgId, stats: index.stats() });
  }

  if (p === '/api/backup' && method === 'POST') {
    requireReady();
    const msgId = await storage.backupIndex(index.toJSON());
    config.indexMsgId = msgId;
    lastBackupRev = index.rev;
    saveConfig();
    return json(res, 200, { ok: true, msgId });
  }

  throw Object.assign(new Error('未知接口: ' + p), { code: 'ENOENT' });
}

function requireConfig() {
  if (!config.apiId || !config.apiHash) throw Object.assign(new Error('请先在设置中填写 Telegram api_id / api_hash'), { code: 'EINVAL' });
}
function requireAuth(expected) {
  if (!state.auth || loginState !== expected) throw Object.assign(new Error('登录流程已失效，请重新开始'), { code: 'EINVAL' });
}
function makeFreshStorage() {
  requireConfig();
  return new TelegramStorage({
    apiId: config.apiId, apiHash: config.apiHash, session: '',
    log: (...a) => log('[auth]', ...a),
  });
}
const state = { auth: null };

// ---------- 启动 ----------
function listen(server, target, label) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(target, () => { log('[server]', label, '就绪'); resolve(); });
  });
}

async function main() {
  const handler = (req, res) => {
    req.socket.setTimeout(0);
    route(req, res).catch((e) => {
      log('[api] error:', e && (e.stack || e.message));
      if (res.headersSent) { try { res.destroy(e); } catch {} return; }
      const map = { EINVAL: 400, EACCES: 403, ENOENT: 404, EEXIST: 409, TOO_LARGE: 413 };
      json(res, map[e && e.code] || 500, { error: String((e && e.message) || e) });
    });
  };

  const tcp = http.createServer(handler);
  tcp.requestTimeout = 0;
  tcp.headersTimeout = 60000;
  tcp.keepAliveTimeout = 30000;
  await listen(tcp, PORT, `TCP ${PORT}`);

  if (SOCKET) try {
    fs.rmSync(SOCKET, { force: true });
    const sock = http.createServer(handler);
    sock.requestTimeout = 0;
    await listen(sock, SOCKET, `Unix ${SOCKET}`);
    fs.chmodSync(SOCKET, 0o666);
  } catch (e) {
    log('[server] Unix socket 不可用，仅使用 TCP:', e.message);
  }

  await initStorage();
  maybeAutoMount().catch((e) => log('[mount] 自动挂载失败:', e.message));
  log('[server] Tele2Drive fnOS', VERSION, '启动完成');
}

async function shutdown() {
  try { await unmountDrive(); } catch {}
  try { index.saveNow(); } catch (e) { log('[exit] index save failed:', e.message); }
  try { if (storage) await storage.disconnect(); } catch {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

main().catch((e) => { log('[fatal]', e.stack || e.message); process.exit(1); });
