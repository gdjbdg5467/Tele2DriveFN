'use strict';
// Telegram 存储后端：GramJS / MTProto。
// 设计沿用 Tele2Drive：私有频道当网盘、512KB 分块流式上传、1MB 分块 Range 下载。
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const { applyCTR, newCipher } = require('./crypto');

const CHANNEL_TITLE = 'Tele2Drive';
const CHANNEL_MARK = '#tele2drive-v1';
const INDEX_FILE_NAME = 'tele2drive-index.json';
const CHUNK = 1024 * 1024;
const UP_PART = 512 * 1024;
const UP_BIG = 10 * 1024 * 1024;
const UP_PARALLEL = 6;
const PART_SIZE = 1900 * 1024 * 1024; // 单条消息上限 2GB，留余量

const EXT_MIME = {
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/webm': '.webm',
  'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-flac': '.flac', 'audio/flac': '.flac',
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf',
  'application/zip': '.zip', 'application/vnd.android.package-archive': '.apk',
};

function dateName(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function largestPhoto(photo) {
  let best = { type: 'x', size: 0 };
  for (const s of photo.sizes || []) {
    if (s instanceof Api.PhotoStrippedSize || s instanceof Api.PhotoPathSize || s instanceof Api.PhotoCachedSize) continue;
    const size = s.sizes ? Math.max(...s.sizes) : s.size || 0;
    if (s.type && size >= best.size) best = { type: s.type, size };
  }
  return best;
}

/** 从 Telegram 消息提取文件名、大小、MIME。 */
function mediaInfo(msg, { includeShort = false } = {}) {
  const m = msg && msg.media;
  if (!m) return null;
  if (m.photo && m.photo.sizes) {
    const f = largestPhoto(m.photo);
    if (!f.size) return null;
    return { name: `photo_${dateName(msg)}_${msg.id}.jpg`, size: f.size, mime: 'image/jpeg', thumb: f.type };
  }
  const doc = m.document;
  if (!doc || !doc.attributes) return null;
  const at = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (at(Api.DocumentAttributeSticker)) return null;
  const animated = at(Api.DocumentAttributeAnimated);
  if (!includeShort && animated) return null;
  const audio = at(Api.DocumentAttributeAudio);
  if (!includeShort && audio && audio.voice) return null;
  const video = at(Api.DocumentAttributeVideo);
  if (!includeShort && video && video.roundMessage) return null;
  const mime = (doc.mimeType || '').split(';')[0].trim().toLowerCase();
  let name = at(Api.DocumentAttributeFilename) && at(Api.DocumentAttributeFilename).fileName;
  if (!name && audio && (audio.performer || audio.title)) {
    name = [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_MIME[mime] || '.mp3');
  }
  if (!name) name = `${video ? 'video' : animated ? 'gif' : audio ? 'audio' : 'file'}_${dateName(msg)}_${msg.id}${EXT_MIME[mime] || ''}`;
  return { name, size: Number(doc.size), mime };
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, log }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 8,
      autoReconnect: true,
      deviceModel: 'Tele2Drive fnOS',
      appVersion: '1.0.0',
      systemVersion: 'fnOS',
    });
    this.client.setLogLevel('error');
    this.peer = null;
    this.key = null;       // 加密主密钥（用户解锁后常驻内存）
    this._msgCache = new Map();
    this._login = null;
  }

  sessionString() { return this.client.session.save(); }
  async connect() { await this.client.connect(); }
  async disconnect() { try { await this.client.disconnect(); } catch {} }
  async isAuthorized() { try { return await this.client.checkAuthorization(); } catch { return false; } }

  async me() {
    const u = await this.client.getMe();
    return { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' '), username: u.username || '', phone: u.phone || '' };
  }

  // ---------- 登录 ----------
  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, String(phone).trim());
    this._login = { phone: String(phone).trim(), hash: r.phoneCodeHash };
    return { viaApp: !!r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('请先请求验证码');
    try {
      await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone,
        phoneCodeHash: this._login.hash,
        phoneCode: String(code).trim(),
      }));
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, String(password));
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  /** 二维码登录；onToken(url, expiresAt) 在每次刷新时回调；cancel = {cancelled, wake}。 */
  async qrLogin(onToken, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false, wake = null;
    const handler = (u) => { if (u instanceof Api.UpdateLoginToken) { scanned = true; if (wake) wake(); } };
    this.client.addEventHandler(handler);
    const exportToken = () => this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const normalize = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };
    try {
      while (!cancel.cancelled) {
        let r;
        try { r = await exportToken(); }
        catch (e) {
          if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
          throw e;
        }
        const t = await normalize(r);
        if (t.done) return { needPassword: false };
        const url = 'tg://login?token=' + Buffer.from(t.token.token).toString('base64url');
        onToken(url, t.token.expires * 1000);
        const wait = Math.max(5000, Math.min(t.token.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((resolve) => { wake = resolve; cancel.wake = resolve; setTimeout(resolve, wait); });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await normalize(await exportToken());
            if (t2.done) return { needPassword: false };
          } catch (e) {
            if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
            throw e;
          }
        }
      }
      throw Object.assign(new Error('二维码登录已取消'), { cancelled: true });
    } finally {
      this.client.removeEventHandler(handler);
      cancel.wake = null;
    }
  }

  async logout() { try { await this.client.invoke(new Api.auth.LogOut()); } catch {} }

  // ---------- 私有频道 ----------
  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      try {
        await this.client.invoke(new Api.channels.GetChannels({
          id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })],
        }));
        return { ...saved, created: false };
      } catch (e) {
        this.log('已保存的频道不可用，重新查找:', e.message);
        this.peer = null;
      }
    }
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && ent.title === CHANNEL_TITLE) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          if ((full.fullChat.about || '').includes(CHANNEL_MARK)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            return { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
          }
        } catch {}
      }
    }
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `Tele2Drive fnOS storage. Do not delete messages here. ${CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  async createChannel(title) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(title).slice(0, 120),
      about: 'Tele2Drive folder channel. #tele2drive-folder',
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title };
  }

  async renameChannel(ref, title) {
    await this.client.invoke(new Api.channels.EditTitle({
      channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }),
      title: String(title).slice(0, 120),
    }));
  }

  peerOf(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('未知的聊天类型');
  }

  // ---------- 上传 ----------
  /** 流式上传：返回 {write(buf), finish(caption), cancel()}。 */
  newUpload({ name, size, ref, encrypt, onProgress }) {
    const tg = this;
    const fileId = bigInt.randBetween(bigInt(1), bigInt('9223372036854775807'));
    const cipher = encrypt ? newCipher(encrypt) : null;
    const known = Number.isFinite(size) && size >= 0;
    let big = known ? size > UP_BIG : null;
    const totalKnown = known ? Math.max(1, Math.ceil(size / UP_PART)) : -1;
    let pending = [], pendingSize = 0, idx = 0, received = 0, sent = 0, error = null, cancelled = false;
    const flying = new Set();

    const sendPart = (i, bytes, total) => {
      const p = (async () => {
        for (let attempt = 0; ; attempt++) {
          if (cancelled) throw new Error('上传已取消');
          try {
            const sender = await tg.client.getSender(tg.client.session.dcId);
            await sender.send(big
              ? new Api.upload.SaveBigFilePart({ fileId, filePart: i, fileTotalParts: total, bytes })
              : new Api.upload.SaveFilePart({ fileId, filePart: i, bytes }));
            sent += bytes.length;
            if (onProgress) onProgress(sent);
            return;
          } catch (e) {
            if (e.seconds) { await new Promise((r) => setTimeout(r, Math.min(e.seconds, 60) * 1000)); continue; }
            if (attempt < 6) { await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); continue; }
            throw e;
          }
        }
      })();
      flying.add(p);
      p.catch((e) => { error = error || e; }).finally(() => flying.delete(p));
      return p;
    };

    const take = (n) => {
      const out = Buffer.allocUnsafe(n);
      let o = 0;
      while (o < n) {
        const b = pending[0];
        const k = Math.min(b.length, n - o);
        b.copy(out, o, 0, k);
        o += k;
        if (k === b.length) pending.shift(); else pending[0] = b.subarray(k);
      }
      pendingSize -= n;
      return out;
    };

    const flush = async (last) => {
      const ready = () => {
        if (big === null || pendingSize === 0) return false;
        return known ? pendingSize >= UP_PART || last : pendingSize > UP_PART;
      };
      while (ready()) {
        while (flying.size >= UP_PARALLEL) await Promise.race(flying).catch(() => {});
        if (error) throw error;
        const n = Math.min(UP_PART, pendingSize);
        sendPart(idx++, take(n), totalKnown);
      }
    };

    return {
      async write(buf) {
        if (error) throw error;
        if (!buf || !buf.length) return;
        const out = cipher ? cipher.encrypt(buf) : buf;
        const b = Buffer.from(out);
        pending.push(b);
        pendingSize += b.length;
        received += b.length;
        if (big === null && received > UP_BIG) big = true;
        await flush(false);
      },
      async finish(caption) {
        if (big === null) big = false;
        await flush(true);
        if (!known && pendingSize > 0) {
          await Promise.all([...flying]).catch(() => {});
          if (error) throw error;
          const total = idx + 1;
          await sendPart(idx++, take(pendingSize), big ? total : -1);
        }
        await Promise.all([...flying]).catch(() => {});
        if (error) throw error;
        if (known && received !== size) throw new Error(`上传不完整：${received}/${size} 字节`);
        if (!received) throw new Error('空文件不会发送到 Telegram');
        const parts = Math.max(idx, 1);
        const file = big
          ? new Api.InputFileBig({ id: fileId, parts, name })
          : new Api.InputFile({ id: fileId, parts, name, md5Checksum: '' });
        const msg = await tg.client.sendFile(ref ? tg.peerOf(ref) : tg.peer, {
          file,
          caption: String(caption || '').slice(0, 1000),
          forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
        });
        const ck = (ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + msg.id;
        tg._msgCache.set(ck, { msg, at: Date.now() });
        return { msgId: msg.id, size: received, iv: cipher ? cipher.iv : null };
      },
      cancel() { cancelled = true; },
      get received() { return received; },
    };
  }

  async uploadBuffer({ name, buffer, ref, encrypt, caption }) {
    const up = this.newUpload({ name, size: buffer.length, ref, encrypt });
    for (let o = 0; o < buffer.length; o += UP_PART) await up.write(buffer.subarray(o, o + UP_PART));
    return up.finish(caption);
  }

  async deleteMessages(parts, ref) {
    const ids = [...new Set((parts || []).map((p) => p.msgId).filter(Number.isInteger))];
    if (!ids.length) return;
    if (ref && ref.type !== 'channel') return;
    const channel = ref ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer;
    for (let i = 0; i < ids.length; i += 100) {
      const slice = ids.slice(i, i + 100);
      try {
        await this.client.invoke(new Api.channels.DeleteMessages({ channel, id: slice }));
      } catch (e) {
        this.log('删除 Telegram 消息失败:', e.message);
      }
      for (const id of slice) this._msgCache.delete((ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + id);
    }
  }

  // ---------- 下载 ----------
  _open(part, offset, buf) {
    if (!part || !part.iv) return buf;
    if (!this.key) throw Object.assign(new Error('该文件已加密，请先在设置中解锁'), { code: 'EACCES' });
    return applyCTR(this.key, part.iv, offset, buf);
  }

  async _message(part, fresh) {
    const ref = part && typeof part === 'object' ? part.chat : null;
    const msgId = part && typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + msgId;
    const cached = this._msgCache.get(ck);
    if (!fresh && cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.msg;
    const [msg] = await this.client.getMessages(this.peerOf(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`消息 ${msgId} 不存在（可能被手动删除）`), { code: 'ENOENT' });
    }
    this._msgCache.set(ck, { msg, at: Date.now() });
    return msg;
  }

  _location(msg, part) {
    if (msg.media.document) {
      const d = msg.media.document;
      return {
        dcId: d.dcId,
        loc: new Api.InputDocumentFileLocation({ id: d.id, accessHash: d.accessHash, fileReference: d.fileReference, thumbSize: '' }),
      };
    }
    const ph = msg.media.photo;
    const thumb = (part && part.thumb) || largestPhoto(ph).type;
    return {
      dcId: ph.dcId,
      loc: new Api.InputPhotoFileLocation({ id: ph.id, accessHash: ph.accessHash, fileReference: ph.fileReference, thumbSize: thumb }),
    };
  }

  async _getChunk(part, offset, state) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const msg = await this._message(part, attempt > 0 && !!state.refRefresh);
        const { dcId: docDc, loc } = this._location(msg, part);
        const sender = await this.client.getSender(state.dcId || docDc);
        const r = await this.client.invokeWithSender(new Api.upload.GetFile({
          location: loc,
          offset: bigInt(offset),
          limit: CHUNK,
          precise: false,
          cdnSupported: false,
        }), sender);
        return Buffer.from(r.bytes);
      } catch (e) {
        const m = e.errorMessage || '';
        if (e.code === 'ENOENT') throw e;
        if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
        if (e.seconds) { await new Promise((r) => setTimeout(r, Math.min(e.seconds, 30) * 1000)); continue; }
        if (attempt < 4) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw new Error('下载分块失败');
  }

  /** 读取 [start, end] 字节，异步生成器，按序返回 Buffer。 */
  async *readRange(part, start, end) {
    if (end < start) return;
    if (part && part.iv && !this.key) this._open(part, 0, Buffer.alloc(0));
    const first = Math.floor(start / CHUNK) * CHUNK;
    const offsets = [];
    for (let o = first; o <= end; o += CHUNK) offsets.push(o);
    const state = {};
    const pending = [];
    let next = 0, parallel = 1, read = 0;
    const launch = () => { while (pending.length < parallel && next < offsets.length) { const o = offsets[next++]; pending.push({ o, p: this._getChunk(part, o, state) }); } };
    launch();
    while (pending.length) {
      const { o, p } = pending.shift();
      const buf = this._open(part, o, await p);
      if (++read >= 2) parallel = 4;
      launch();
      const s = Math.max(start - o, 0);
      const e = Math.min(end - o + 1, buf.length);
      if (s < e) yield buf.subarray(s, e);
      if (buf.length < CHUNK) break;
    }
  }

  // ---------- 导入 Telegram 已有文件 ----------
  async listConversations() {
    const mine = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const list = [{ key: 'self', title: '收藏的消息（Saved Messages）', kind: 'self', ref: { type: 'self' } }];
    for await (const d of this.client.iterDialogs({ limit: 1000 })) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === mine) continue;
        list.push({ key: 'c' + e.id, title: e.title || '未命名', kind: e.megagroup ? 'group' : 'channel', ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() } });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        list.push({ key: 'g' + e.id, title: e.title || '未命名', kind: 'group', ref: { type: 'chat', id: e.id.toString() } });
      }
    }
    return list;
  }

  /** 遍历某个会话中的文件消息，yield {msg, info, ref}。 */
  async *scanMedia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this.peerOf(ref);
    const seen = new Set();
    const filters = [new Api.InputMessagesFilterPhotoVideo(), new Api.InputMessagesFilterDocument(), new Api.InputMessagesFilterMusic()];
    for (const filter of filters) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
        if (!msg || seen.has(msg.id)) continue;
        seen.add(msg.id);
        const info = mediaInfo(msg);
        if (info) yield { msg, info, ref };
      }
    }
  }

  // ---------- 索引云端备份 ----------
  /** 上传新的索引备份，并清掉频道里旧的备份消息，只保留最新一条。 */
  async backupIndex(json) {
    const buf = Buffer.from(JSON.stringify(json));
    const r = await this.uploadBuffer({ name: INDEX_FILE_NAME, buffer: buf, caption: `${CHANNEL_MARK} index rev ${json.rev}` });
    try {
      await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: r.msgId, silent: true }));
    } catch {}
    try {
      const olds = [];
      for await (const m of this.client.iterMessages(this.peer, { limit: 200, search: INDEX_FILE_NAME })) {
        if (!m || m.id === r.msgId) continue;
        const name = m.media && m.media.document && m.media.document.attributes
          ? m.media.document.attributes.find((a) => a.fileName)?.fileName : null;
        if (name === INDEX_FILE_NAME) olds.push(m.id);
      }
      if (olds.length) {
        for (let i = 0; i < olds.length; i += 100) {
          await this.client.invoke(new Api.channels.DeleteMessages({ channel: this.peer, id: olds.slice(i, i + 100) }));
        }
        for (const id of olds) this._msgCache.delete('main:' + id);
        this.log('已清理旧索引备份消息:', olds.length);
      }
    } catch (e) {
      this.log('清理旧索引备份失败:', e.message);
    }
    return r.msgId;
  }

  async findLatestIndex(knownMsgId) {
    const pick = (msgs) => {
      let best = null;
      for (const m of msgs || []) {
        const name = m.media && m.media.document && m.media.document.attributes
          ? m.media.document.attributes.find((a) => a.fileName)?.fileName : null;
        if (name !== INDEX_FILE_NAME) continue;
        if (!best || m.id > best.id) best = m;
      }
      return best;
    };
    let best = pick(await this.client.getMessages(this.peer, { limit: 30 }));
    if (!best) best = pick(await this.client.getMessages(this.peer, { limit: 30, search: INDEX_FILE_NAME }));
    if (!best) return null;
    if (knownMsgId && best.id <= knownMsgId) return { msgId: best.id, same: true };
    const buf = await this.client.downloadMedia(best, {});
    return { msgId: best.id, data: JSON.parse(Buffer.from(buf).toString('utf8')) };
  }
}

/** 校验 api_id / api_hash 是否真实有效（无需手机号）。 */
async function validateKey(apiId, apiHash) {
  const id = Number(String(apiId || '').trim());
  const hash = String(apiHash || '').trim().toLowerCase();
  if (!Number.isInteger(id) || id <= 0) throw new Error('api_id 必须是数字');
  if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash 必须是 32 位十六进制字符');
  const c = new TelegramClient(new StringSession(''), id, hash, {
    connectionRetries: 1, autoReconnect: false, deviceModel: 'Tele2Drive fnOS', appVersion: '1.0.0', systemVersion: 'fnOS',
  });
  c.setLogLevel('error');
  try {
    await c.connect();
    await c.invoke(new Api.auth.ExportLoginToken({ apiId: id, apiHash: hash, exceptIds: [] }));
    return true;
  } catch (e) {
    const msg = String((e && (e.errorMessage || e.message)) || e);
    if (/API_ID/i.test(msg)) throw new Error('Telegram 拒绝了该密钥（API_ID_INVALID），请核对 my.telegram.org 上的 api_id / api_hash');
    if (/FLOOD/i.test(msg)) throw new Error('Telegram 要求稍后再试，请几分钟后重试');
    throw new Error('无法连接 Telegram 校验密钥：' + msg);
  } finally {
    try { await c.disconnect(); } catch {}
  }
}

module.exports = { TelegramStorage, validateKey, mediaInfo, CHANNEL_TITLE, CHANNEL_MARK, INDEX_FILE_NAME, PART_SIZE };
