'use strict';
// 可选加密：AES-256-CTR 流式加密（与参考项目 Tele2Drive 兼容的字段格式）。
// 主密钥随机；索引中只保存被用户密码包裹的密钥（scrypt + AES-256-GCM）。
const crypto = require('crypto');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const derive = (password, salt) => crypto.scryptSync(String(password).normalize('NFC'), salt, 32, SCRYPT);
const keyId = (key) => crypto.createHash('sha256').update(Buffer.concat([Buffer.from('tele2drive-fnos'), key])).digest('hex').slice(0, 16);

function createVault(password) {
  const key = crypto.randomBytes(32);
  return { key, vault: wrapKey(key, password) };
}

function wrapKey(key, password) {
  if (!password || String(password).length < 6) throw Object.assign(new Error('加密密码至少 6 位'), { code: 'BAD_PASSWORD' });
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', derive(password, salt), iv);
  const enc = Buffer.concat([c.update(key), c.final()]);
  return { v: 1, id: keyId(key), salt: salt.toString('base64'), iv: iv.toString('base64'), key: enc.toString('base64'), tag: c.getAuthTag().toString('base64'), at: Date.now() };
}

function openVault(vault, password) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', derive(password, Buffer.from(vault.salt, 'base64')), Buffer.from(vault.iv, 'base64'));
    d.setAuthTag(Buffer.from(vault.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(vault.key, 'base64')), d.final()]);
  } catch {
    throw Object.assign(new Error('加密密码错误'), { code: 'BAD_PASSWORD' });
  }
}

function ctrIv(iv, offset) {
  const n = (BigInt('0x' + iv.toString('hex')) + BigInt(Math.floor(offset / 16))) % (1n << 128n);
  return Buffer.from(n.toString(16).padStart(32, '0'), 'hex');
}

/** 对从 offset 开始的片段做 CTR 变换（加密/解密相同）。 */
function applyCTR(key, ivB64, offset, buf) {
  const iv = Buffer.from(ivB64, 'base64');
  const d = crypto.createDecipheriv('aes-256-ctr', key, ctrIv(iv, offset));
  const skip = offset % 16;
  if (skip) d.update(Buffer.alloc(skip));
  return d.update(buf);
}

function newCipher(key) {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-ctr', key, iv);
  return { iv: iv.toString('base64'), encrypt: (b) => c.update(b) };
}

module.exports = { keyId, createVault, wrapKey, openVault, applyCTR, newCipher };
