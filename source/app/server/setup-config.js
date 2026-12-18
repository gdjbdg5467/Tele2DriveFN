'use strict';
// 由生命周期脚本调用：把向导变量合并进持久配置。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const APPDEST = process.env.TRIM_APPDEST || path.resolve(__dirname, '..');
const ETC = process.env.TRIM_PKGETC || path.join(APPDEST, 'etc');
fs.mkdirSync(ETC, { recursive: true });
const file = path.join(ETC, 'config.json');

let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
const env = process.env;
if (env.wizard_api_id && /^\d+$/.test(String(env.wizard_api_id).trim())) cfg.apiId = Number(String(env.wizard_api_id).trim());
if (env.wizard_api_hash && /^[0-9a-fA-F]{32}$/.test(String(env.wizard_api_hash).trim())) cfg.apiHash = String(env.wizard_api_hash).trim().toLowerCase();
if (env.wizard_webdav_token && String(env.wizard_webdav_token).trim().length >= 8) cfg.webdavToken = String(env.wizard_webdav_token).trim();
if (env.wizard_mount_path && String(env.wizard_mount_path).trim().startsWith('/')) cfg.mountPath = String(env.wizard_mount_path).trim();
if (env.wizard_auto_mount !== undefined && env.wizard_auto_mount !== '') cfg.autoMount = String(env.wizard_auto_mount) !== 'false' && String(env.wizard_auto_mount) !== '0';
if (!cfg.webdavToken) cfg.webdavToken = crypto.randomBytes(24).toString('hex');

const tmp = file + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
fs.renameSync(tmp, file);
console.log('Tele2Drive config ready:', file);
