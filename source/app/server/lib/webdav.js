'use strict';
// WebDAV 接口：让 NAS 文件管理器 / rclone / 挂载客户端把 Telegram 存储当目录用。
// 参考 Tele2Drive 的 webdav.js 实现，去掉 Windows 相关部分并适配 fnOS。
const crypto = require('crypto');
const path = require('path');
const { norm, parentOf, baseOf, tagOf } = require('./index-store');
const { PART_SIZE } = require('./telegram');

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const hrefOf = (prefix, p, isDir) => {
  let e = p.split('/').map((s) => encodeURIComponent(s)).join('/');
  if (isDir && !e.endsWith('/')) e += '/';
  return prefix + e;
};
const MIME = {
  '.txt': 'text/plain', '.html': 'text/html', '.json': 'application/json', '.xml': 'application/xml',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.wav': 'audio/wav',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.7z': 'application/x-7z-compressed',
  '.gz': 'application/gzip', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.exe': 'application/octet-stream', '.apk': 'application/vnd.android.package-archive',
};

class DAV {
  constructor({ index, storage, prefix = '/dav', token, hooks, log }) {
    this.index = index;
    this.storage = storage;
    this.prefix = prefix.replace(/\/$/, '');
    this.token = token || null;
    this.hooks = hooks || {};
    this.log = log || (() => {});
    this.transfers = new Map();
  }

  _authorized(req) {
    if (!this.token) return true;
    const h = req.headers.authorization || '';
    if (h === `Bearer ${this.token}`) return true;
    if (h.startsWith('Basic ')) {
      try {
        const raw = Buffer.from(h.slice(6), 'base64').toString('utf8');
        const sep = raw.indexOf(':');
        return sep >= 0 && raw.slice(sep + 1) === this.token;
      } catch {}
    }
    const q = new URL(req.url, 'http://x').searchParams.get('token');
    return q === this.token;
  }

  async handle(req, res) {
    try {
      if (!this._authorized(req)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Tele2Drive WebDAV", Bearer' });
        return res.end('Unauthorized');
      }
      const u = new URL(req.url, 'http://x');
      let p;
      try { p = norm(decodeURIComponent(u.pathname.slice(this.prefix.length)) || '/'); }
      catch { p = norm(u.pathname.slice(this.prefix.length)); }
      res.setHeader('DAV', '1,2');
      res.setHeader('MS-Author-Via', 'DAV');
      switch (req.method) {
        case 'OPTIONS':
          res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
          return res.end();
        case 'PROPFIND': return this.propfind(req, res, p);
        case 'PROPPATCH': return this.proppatch(req, res, p);
        case 'GET': case 'HEAD': return this.get(req, res, p);
        case 'PUT': return this.put(req, res, p);
        case 'DELETE': return this.remove(req, res, p);
        case 'MKCOL': return this.mkcol(req, res, p);
        case 'MOVE': case 'COPY': return this.moveCopy(req, res, p, req.method);
        case 'LOCK':
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery/></D:prop>');
        case 'UNLOCK': res.writeHead(204); return res.end();
        default: res.writeHead(405); return res.end();
      }
    } catch (e) {
      this.fail(res, e);
    }
  }

  fail(res, e) {
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EACCES: 403, EINVAL: 400 };
    const code = map[e && e.code] || 500;
    if (code === 500) this.log('[webdav] error:', e && (e.stack || e.message));
    if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(String((e && e.message) || e));
  }

  readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
  }

  propXml(node) {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? 'Tele2Drive' : baseOf(node.path);
    let props = `<D:displayname>${esc(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const used = this.index.stats().bytes;
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${Math.max(0, 1024 ** 6 - used)}</D:quota-available-bytes>`;
      }
    } else {
      const mime = MIME[path.extname(node.path).toLowerCase()] || 'application/octet-stream';
      props += `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${mime}</D:getcontenttype>`;
      props += `<D:getetag>"${(node.parts || []).map(tagOf).join('-')}-${node.size}"</D:getetag>`;
    }
    return `<D:response><D:href>${esc(hrefOf(this.prefix, node.path, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  async propfind(req, res, p) {
    await this.readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const depthHeader = String(req.headers.depth || '1').toLowerCase();
    const depth0 = depthHeader === '0';
    const infinite = depthHeader === 'infinity';
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this.propXml(node);
    const walk = (dir) => {
      for (const c of this.index.list(dir.path)) {
        xml += this.propXml(c);
        if (infinite && c.type === 'dir') walk(c);
      }
    };
    if (!depth0 && node.type === 'dir') walk(node);
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async proppatch(req, res, p) {
    const body = await this.readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified)\s*(?:xmlns[^>]*)?>/g)].map((m) => m[1]);
    const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${esc(hrefOf(this.prefix, node.path, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  async get(req, res, p) {
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end('Not found'); }
    if (node.type === 'dir') {
      const items = this.index.list(p).map((c) => `<li><a href="${esc(hrefOf(this.prefix, c.path, c.type === 'dir'))}">${esc(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${esc(node.path)}</h3><ul>${items}</ul>`);
    }
    const size = node.size || 0;
    let start = 0, end = size - 1, status = 200;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (!m[1]) start = Math.max(size - Number(m[2] || 0), 0);
        else { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), size - 1); }
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
    }
    if ((node.parts || []).some((x) => x.iv) && this.hooks.canDecrypt && !this.hooks.canDecrypt()) {
      res.writeHead(403); return res.end('文件已加密：请先在应用中输入加密密码');
    }
    const headers = {
      'Content-Type': MIME[path.extname(node.path).toLowerCase()] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime || Date.now()).toUTCString(),
      ETag: `"${(node.parts || []).map(tagOf).join('-')}-${size}"`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();
    let aborted = false;
    res.on('close', () => { aborted = true; });
    const id = crypto.randomBytes(4).toString('hex');
    this.transfers.set(id, { type: 'download', name: baseOf(node.path), done: 0, total: end - start + 1 });
    try {
      let partStart = 0;
      for (const part of node.parts || []) {
        const partEnd = partStart + part.size - 1;
        if (partEnd >= start && partStart <= end) {
          const s = Math.max(start, partStart) - partStart;
          const e = Math.min(end, partEnd) - partStart;
          for await (const buf of this.storage.readRange(part, s, e)) {
            if (aborted) break;
            this.transfers.get(id).done += buf.length;
            if (!res.write(buf)) {
              await new Promise((resolve) => {
                const ok = () => { res.off('drain', ok); res.off('close', ok); resolve(); };
                res.on('drain', ok); res.on('close', ok);
              });
            }
          }
        }
        if (aborted) break;
        partStart += part.size;
      }
      res.end();
    } catch (e) {
      this.log('[webdav] download failed:', node.path, e.message);
      res.destroy(e);
    } finally {
      this.transfers.delete(id);
    }
  }

  async put(req, res, p) {
    if (p === '/') { res.writeHead(405); return res.end(); }
    let parent = this.index.get(parentOf(p));
    if (!parent || parent.type !== 'dir') {
      try { this.index.mkdirp(parentOf(p)); parent = this.index.get(parentOf(p)); } catch {}
    }
    if (!parent || parent.type !== 'dir') { await this.readBody(req); res.writeHead(409); return res.end('上级目录不存在'); }
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') { await this.readBody(req); res.writeHead(405); return res.end(); }

    const name = baseOf(p);
    const cl = req.headers['content-length'];
    const total = cl !== undefined && /^\d+$/.test(cl) ? Number(cl) : null;
    const key = this.hooks.encryptKey ? this.hooks.encryptKey() : null;
    const parts = [];
    const tid = crypto.randomBytes(4).toString('hex');
    this.transfers.set(tid, { type: 'upload', name, done: 0, total: total || 0 });
    let ref = null, upload = null, inPart = 0, sentBefore = 0, aborted = false;
    req.on('aborted', () => { aborted = true; });
    try {
      ref = this.hooks.channelFor ? await this.hooks.channelFor(p) : null;
      const open = () => {
        upload = this.storage.newUpload({
          name: key ? `${crypto.randomBytes(8).toString('hex')}.bin` : name,
          size: total === null ? -1 : Math.min(PART_SIZE, total - parts.length * PART_SIZE),
          ref,
          encrypt: key,
          onProgress: (n) => { const t = this.transfers.get(tid); if (t) t.done = sentBefore + n; },
        });
        inPart = 0;
      };
      const close = async () => {
        const i = parts.length;
        const caption = key ? '🔒 Tele2Drive 加密文件' : `📁 ${p}${i > 0 ? ` (part ${i + 1})` : ''}`;
        const r = await upload.finish(caption);
        sentBefore += r.size;
        const x = ref ? { msgId: r.msgId, size: r.size, chat: ref, owner: true } : { msgId: r.msgId, size: r.size };
        if (r.iv) x.iv = r.iv;
        parts.push(x);
        upload = null;
      };
      for await (let chunk of req) {
        while (chunk.length) {
          if (!upload) open();
          const take = Math.min(chunk.length, PART_SIZE - inPart);
          await upload.write(chunk.subarray(0, take));
          inPart += take;
          chunk = chunk.subarray(take);
          if (inPart >= PART_SIZE) await close();
        }
      }
      if (aborted || req.aborted) throw new Error('上传已取消');
      if (upload && inPart > 0) await close();
      const received = parts.reduce((a, x) => a + x.size, 0);
      if (total !== null && received !== total) throw new Error(`上传不完整：${received}/${total} 字节`);
    } catch (e) {
      if (upload) upload.cancel();
      if (parts.length) this.storage.deleteMessages(parts, ref).catch(() => {});
      this.transfers.delete(tid);
      return this.fail(res, e);
    } finally {
      this.transfers.delete(tid);
    }
    const size = parts.reduce((a, x) => a + x.size, 0);
    const old = this.index.putFile(p, { size, parts });
    if (old.length && this.hooks.deleteUnused) this.hooks.deleteUnused(old, null);
    res.writeHead(parts.length > 1 ? 201 : 201, { ETag: `"${size}-${parts.map((x) => x.msgId).join('-')}"` });
    res.end();
  }

  async remove(req, res, p) {
    if (p === '/') { res.writeHead(403); return res.end(); }
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const removed = this.index.remove(p);
    if (removed.length && this.hooks.deleteUnused) this.hooks.deleteUnused(removed, node);
    if (node.type === 'dir' && this.hooks.onDeleteFolder) {
      try { await this.hooks.onDeleteFolder(node); } catch (e) { this.log('[webdav] delete folder hook:', e.message); }
    }
    res.writeHead(204);
    res.end();
  }

  async mkcol(req, res, p) {
    await this.readBody(req);
    try {
      this.index.mkdir(p);
      res.writeHead(201);
    } catch (e) {
      res.writeHead(e.code === 'EEXIST' ? 405 : 409);
    }
    res.end();
  }

  async moveCopy(req, res, p, method) {
    const src = this.index.get(p);
    if (!src) { res.writeHead(404); return res.end(); }
    // WebDAV 客户端把目标放在 Destination 头里（通常是绝对 URL）
    let destRaw = req.headers.destination || '';
    try { destRaw = new URL(destRaw).pathname; } catch {}
    if (!destRaw) destRaw = new URL(req.url, 'http://x').pathname;
    let to;
    try { to = norm(decodeURIComponent(destRaw.slice(this.prefix.length)) || '/'); }
    catch { to = norm(destRaw.slice(this.prefix.length)); }
    if (to === '/') { res.writeHead(403); return res.end('Cannot move to root'); }
    const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
    let removed = [];
    try {
      removed = method === 'MOVE' ? this.index.move(p, to, overwrite) : this.index.copy(p, to, overwrite);
    } catch (e) {
      return this.fail(res, e);
    }
    if (removed.length && this.hooks.deleteUnused) this.hooks.deleteUnused(removed, null);
    if (method === 'MOVE' && src.type === 'dir' && this.hooks.onMoveFolder) {
      try { await this.hooks.onMoveFolder(src, to); } catch (e) { this.log('[webdav] move folder hook:', e.message); }
    }
    res.writeHead(201);
    res.end();
  }
}

module.exports = { DAV };
