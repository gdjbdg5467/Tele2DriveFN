'use strict';
// 文件索引：目录树 -> Telegram 消息。
// 与参考实现的区别：Linux 文件名区分大小写；索引保存在 fnOS 持久目录。
const fs = require('fs');
const path = require('path');

function norm(p) {
  p = String(p || '/').replace(/\\/g, '/');
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}
const keyOf = (p) => norm(p); // Linux: 大小写敏感
const parentOf = (p) => { const n = norm(p); const i = n.lastIndexOf('/'); return i <= 0 ? '/' : n.slice(0, i); };
const baseOf = (p) => { const n = norm(p); return n.slice(n.lastIndexOf('/') + 1); };
const tagOf = (pt) => (pt.chat ? `${pt.chat.type}${pt.chat.id || ''}:${pt.msgId}` : `main:${pt.msgId}`);

class IndexStore {
  constructor(file) {
    this.file = file;
    this.nodes = new Map();
    this.children = new Map();
    this.rev = 0;
    this.onChange = null;
    this._saveTimer = null;
    this._reset();
  }

  _reset() {
    this.nodes.clear();
    this.children.clear();
    this.meta = {};
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.fromJSON(data);
      return true;
    } catch (e) {
      if (e.code !== 'ENOENT') console.error('[index] load failed:', e.message);
      return false;
    }
  }

  fromJSON(data) {
    this._reset();
    this.rev = Number(data.rev) || 0;
    this.meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
    const list = (data.nodes || []).slice().sort((a, b) => a.path.length - b.path.length);
    for (const n of list) {
      if (!n || !n.path || n.path === '/') continue;
      try { this._insert(n); } catch { /* 跳过损坏节点 */ }
    }
  }

  toJSON() {
    return { app: 'tele2drive-fnos', version: 1, rev: this.rev, savedAt: Date.now(), nodes: [...this.nodes.values()], meta: this.meta };
  }

  _insert(node) {
    const k = keyOf(node.path);
    const pk = keyOf(parentOf(node.path));
    if (!this.nodes.has(pk)) this.mkdirp(parentOf(node.path), true);
    this.nodes.set(k, node);
    if (!this.children.has(pk)) this.children.set(pk, new Set());
    this.children.get(pk).add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed() {
    this.rev++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 400);
    if (this.onChange) this.onChange();
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.toJSON()), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get(p) { return this.nodes.get(keyOf(p)) || null; }

  list(p) {
    const set = this.children.get(keyOf(p));
    if (!set) return [];
    return [...set].map((k) => this.nodes.get(k)).filter(Boolean)
      .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path, 'zh-CN') : a.type === 'dir' ? -1 : 1));
  }

  mkdirp(p, silent) {
    const n = norm(p);
    if (n === '/') return this.nodes.get('/');
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') throw Object.assign(new Error('同名项不是文件夹'), { code: 'ENOTDIR' });
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    if (!silent) this.changed(); else this.rev++;
    return node;
  }

  mkdir(p, extra) {
    const n = norm(p);
    if (n === '/') throw Object.assign(new Error('根目录已存在'), { code: 'EEXIST' });
    if (this.get(n)) throw Object.assign(new Error('已存在同名项'), { code: 'EEXIST' });
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('上级目录不存在'), { code: 'ENOENT' });
    const node = this.mkdirp(n, true);
    Object.assign(node, extra || {});
    this.changed();
    return node;
  }

  /** 写入/更新文件，返回被替换掉的旧分块（用于清理 Telegram 消息）。 */
  putFile(p, { size, parts, mtime, extra }) {
    const n = norm(p);
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('上级目录不存在'), { code: 'ENOENT' });
    const old = this.get(n);
    if (old && old.type === 'dir') throw Object.assign(new Error('目标是文件夹'), { code: 'EISDIR' });
    const now = Date.now();
    const node = { path: old ? old.path : n, type: 'file', size, parts, mtime: mtime || now, ctime: old ? old.ctime : now };
    if (extra) Object.assign(node, extra);
    if (old) this.nodes.set(keyOf(n), node); else this._insert(node);
    this.changed();
    return old ? old.parts || [] : [];
  }

  touch(p) {
    const node = this.get(p);
    if (!node) return;
    node.mtime = Date.now();
    this.changed();
  }

  remove(p) {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('不能删除根目录'), { code: 'EPERM' });
    const node = this.nodes.get(k);
    if (!node) throw Object.assign(new Error('不存在'), { code: 'ENOENT' });
    const removed = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
      else removed.push(...(nd.parts || []));
      this.nodes.delete(key);
      this.children.delete(key);
    };
    walk(k);
    this.children.get(keyOf(parentOf(node.path)))?.delete(k);
    this.changed();
    return removed;
  }

  /** 移动/重命名：只改索引，不重新上传。 */
  move(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('源不存在'), { code: 'ENOENT' });
    const dst = norm(to);
    const srcK = keyOf(from), dstK = keyOf(dst);
    if (dst === '/' || (dst + '/').startsWith(src + '/') && dst !== src) {
      throw Object.assign(new Error('不能把文件夹移动到自己内部'), { code: 'EINVAL' });
    }
    if (srcK === dstK && src.path === dst) return [];
    const parent = this.get(parentOf(dst));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('目标目录不存在'), { code: 'ENOENT' });
    let removed = [];
    if (this.get(dst)) {
      if (!overwrite) throw Object.assign(new Error('目标已存在'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      items.push(nd);
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
    };
    walk(srcK);
    // 必须先固定源路径长度：下面会原地改写 nd.path（含 src 自身），
    // 若继续用 src.path.length 会让子节点被截错位置。
    const srcPath = src.path;
    const srcParentKey = keyOf(parentOf(srcPath));
    for (const nd of items) { this.nodes.delete(keyOf(nd.path)); this.children.delete(keyOf(nd.path)); }
    this.children.get(srcParentKey)?.delete(srcK);
    for (const nd of items) {
      nd.path = dst + nd.path.slice(srcPath.length);
      nd.mtime = Date.now();
      this._insert(nd);
    }
    this.changed();
    return removed;
  }

  copy(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('源不存在'), { code: 'ENOENT' });
    const dst = norm(to);
    if (dst === '/') throw Object.assign(new Error('目标无效'), { code: 'EINVAL' });
    let removed = [];
    if (this.get(dst)) {
      if (!overwrite) throw Object.assign(new Error('目标已存在'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      items.push(nd);
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
    };
    walk(keyOf(from));
    for (const nd of items) {
      const copy = JSON.parse(JSON.stringify(nd));
      copy.path = dst + nd.path.slice(src.path.length);
      copy.mtime = Date.now();
      this._insert(copy); // 与原文件共享 Telegram 消息，不重复上传
    }
    this.changed();
    return removed;
  }

  usedTags() {
    const s = new Set();
    for (const n of this.nodes.values()) if (n.type === 'file') for (const pt of n.parts || []) s.add(tagOf(pt));
    return s;
  }

  stats() {
    let files = 0, dirs = 0, bytes = 0;
    for (const n of this.nodes.values()) {
      if (n.type === 'file') { files++; bytes += n.size || 0; } else dirs++;
    }
    return { files, dirs: Math.max(0, dirs - 1), bytes };
  }
}

module.exports = { IndexStore, norm, keyOf, parentOf, baseOf, tagOf };
