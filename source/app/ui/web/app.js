'use strict';
// Tele2Drive fnOS —— 中文单页界面
const $ = (id) => document.getElementById(id);
const headers = { 'Content-Type': 'application/json' };
if (window.T2D_TOKEN) headers['X-Auth-Token'] = window.T2D_TOKEN;

let state = null;
let qrId = null;
let qrStarted = false;
let convs = null;
let agendaTouched = false;

async function api(path, method, body) {
  const r = await fetch('api' + path, {
    method: method || 'GET',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let d;
  try { d = await r.json(); } catch { d = {}; }
  if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
  return d;
}
const post = (p, b) => api(p, 'POST', b === undefined ? {} : b);

function toast(msg, err) {
  const t = $('toast');
  t.textContent = msg;
  t.className = err ? 'toast erro' : 'toast';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('oculto'), err ? 7000 : 3500);
}
const fmt = (b) => {
  b = Number(b) || 0;
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return (b / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i];
};

function render(s) {
  state = s;
  const logged = s.status === 'conectado' || s.status === 'montado';
  $('versaoApp').textContent = 'v' + s.versao;
  $('usuario').innerHTML = s.user ? '已登录<br><b></b>' : '';
  if (s.user) $('usuario').querySelector('b').textContent = s.user.name || s.user.phone;
  $('loginArea').classList.toggle('oculto', logged);
  $('chaveInfo').textContent = s.hasApi ? '密钥已保存（api_id ' + (s.apiKey && s.apiKey.apiId || '') + '）' : '请先填写应用密钥';

  if (!logged && s.status === 'desconectado' && s.hasApi && !qrStarted) startQr();
  if (s.qr && s.qr.dataUrl) {
    $('qrImg').src = s.qr.dataUrl;
    $('qrLoading').classList.add('oculto');
  }

  const m = s.mounted;
  $('disco').classList.toggle('montado', !!m);
  $('mountStatus').textContent = m ? '已挂载到 ' + (m.path || '') : (logged ? '已连接，准备挂载' : '未连接');
  $('btMontar').classList.toggle('oculto', !!m || !logged);
  $('btDesmontar').classList.toggle('oculto', !m);
  $('discoUso').textContent = fmt(s.stats.bytes) + ' 已使用 · 空间不设上限';
  $('nArq').textContent = s.stats.files.toLocaleString('zh-CN');
  $('nPastas').textContent = s.stats.dirs.toLocaleString('zh-CN');
  $('nUso').textContent = fmt(s.stats.bytes);
  $('nModo').textContent = m ? '本地目录' : '—';
  $('usageBar').style.width = m ? '100%' : '2%';
  if (document.activeElement !== $('mountPath')) $('mountPath').value = s.mountPath || '';

  const err = $('mountError');
  err.textContent = s.mountError || '';
  err.classList.toggle('oculto', !s.mountError);

  const at = $('atividade');
  const acts = s.activity || [];
  at.innerHTML = acts.length ? '' : '<p class="vazio">当前没有传输任务。</p>';
  for (const a of acts) {
    const pct = a.total ? Math.min(100, (a.done / a.total) * 100) : 0;
    const el = document.createElement('div');
    el.className = 'item';
    el.innerHTML = '<span class="tipo"></span><span class="nome"></span><span></span><div class="barra"><i></i></div>';
    el.children[0].textContent = a.type === 'upload' ? '上传' : '下载';
    el.children[1].textContent = a.name;
    el.children[2].textContent = a.total ? fmt(a.done) + ' / ' + fmt(a.total) : fmt(a.done);
    el.children[3].firstChild.style.width = pct.toFixed(1) + '%';
    at.appendChild(el);
  }

  const sy = s.sync || {};
  const syncParts = [];
  if (sy.rodando) {
    const p = sy.progresso;
    syncParts.push('正在同步：' + (p ? (p.title || p.key) + ' → ' + p.dir : '…'));
  } else {
    syncParts.push(sy.ultimo ? '上次同步：' + new Date(sy.ultimo).toLocaleString('zh-CN') : '尚未同步。');
  }
  syncParts.push('已选 ' + (sy.marcadas || 0) + ' 个会话');
  if (sy.auto && sy.proxima) syncParts.push('下次：' + new Date(sy.proxima).toLocaleString('zh-CN'));
  else if (!sy.auto) syncParts.push('自动同步未开启');
  if (sy.erro) syncParts.push('错误：' + sy.erro);
  $('syncStatus').textContent = syncParts.join(' · ');
  if (document.activeElement !== $('optSyncAuto')) $('optSyncAuto').checked = !!sy.auto;
  if (!agendaTouched) {
    $('syncModo').value = sy.modo || 'intervalo';
    $('syncIntervalo').value = String(sy.intervaloMin || 60);
    $('syncHorario').value = sy.horario || '03:00';
  }
  updateSchedule();

  const fl = $('folderList');
  const folders = sy.pastas || [];
  fl.innerHTML = folders.length ? '' : '<p class="vazio">还没有绑定频道的文件夹。</p>';
  for (const f of folders) {
    const el = document.createElement('div');
    el.className = 'conv';
    el.innerHTML = '<span class="t"></span><span class="tag"></span>';
    el.querySelector('.t').textContent = f.path.slice(1) + (f.title && f.title !== f.path.slice(1) ? '（频道：' + f.title + '）' : '');
    el.querySelector('.tag').textContent = f.arquivos + ' 个文件';
    fl.appendChild(el);
  }

  const c = s.cifra || {};
  $('cifraStatus').textContent = !c.existe ? '当前未启用。'
    : c.precisaSenha ? '已有加密文件，请输入密码解锁。'
    : c.ligado ? '已启用：后续上传的文件会被加密。' : '已解锁，但新上传不再加密。';

  const logBox = $('logBox');
  const atEnd = logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 10;
  logBox.textContent = (s.log || []).join('\n');
  if (atEnd) logBox.scrollTop = logBox.scrollHeight;
}

function updateSchedule() {
  $('syncIntervalo').closest('label').classList.toggle('oculto', $('syncModo').value !== 'intervalo');
  $('syncHorario').closest('label').classList.toggle('oculto', $('syncModo').value !== 'horario');
}

async function refresh() {
  try {
    render(await api('/state'));
    const st = await api('/status');
    $('davInfo').textContent = st.webdav.url + ' · 令牌：' + st.webdav.token;
  } catch (e) { toast('无法连接服务：' + e.message, true); }
}

async function startQr() {
  qrStarted = true;
  try {
    const r = await post('/auth/qr/start');
    qrId = r.id;
  } catch (e) {
    qrStarted = false;
    $('qrLoading').textContent = e.message;
  }
}

async function loadConversations() {
  if (!state || !(state.status === 'conectado' || state.status === 'montado')) return;
  try {
    const r = await api('/channels');
    const on = new Set(state.syncKeys || []);
    convs = (r.items || []).map((c) => ({
      key: c.key, title: c.title, ref: c.ref,
      kind: c.kind === 'self' ? 'salvas' : c.kind === 'channel' ? 'canal' : 'grupo',
      on: on.has(c.key),
    }));
    drawConversations();
  } catch (e) { $('convList').textContent = e.message; }
}

function drawConversations() {
  const el = $('convList');
  const f = $('filtroConv').value.trim().toLowerCase();
  const list = (convs || []).filter((c) => !f || c.title.toLowerCase().includes(f));
  el.innerHTML = list.length ? '' : '<p class="vazio">没有找到会话。</p>';
  for (const c of list) {
    const row = document.createElement('label');
    row.className = 'conv';
    row.innerHTML = '<input type="checkbox"><span class="t"></span><span class="tag"></span>';
    row.querySelector('input').checked = c.on;
    row.querySelector('input').onchange = (e) => { c.on = e.target.checked; };
    row.querySelector('.t').textContent = c.title;
    row.querySelector('.tag').textContent = { salvas: '收藏消息', canal: '频道', grupo: '群组' }[c.kind] || '';
    el.appendChild(row);
  }
}

const selection = () => (convs || []).map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on }));

$('btSalvarChave').onclick = async () => {
  try {
    await post('/config/apikey', { apiId: $('apiId').value.trim(), apiHash: $('apiHash').value.trim() });
    toast('密钥已保存并通过 Telegram 校验');
    qrStarted = false;
    await refresh();
  } catch (e) { toast(e.message, true); }
};
$('btCancelarQr').onclick = async () => {
  if (qrId) await post('/auth/qr/cancel', { id: qrId }).catch(() => {});
  qrId = null; qrStarted = false;
  $('qrLoading').classList.remove('oculto');
  $('qrImg').removeAttribute('src');
};
$('btCodigo').onclick = async () => {
  try {
    const r = await post('/auth/send-code', { phone: $('tel').value.trim() });
    toast(r.viaApp ? '验证码已发送到 Telegram App' : '验证码已通过短信发送');
  } catch (e) { toast(e.message, true); }
};
$('btEntrar').onclick = async () => {
  try {
    let r;
    if ($('senha').value) r = await post('/auth/password', { password: $('senha').value });
    else r = await post('/auth/sign-in', { code: $('cod').value.trim() });
    if (r.needPassword) return toast('请输入两步验证密码', true);
    toast('登录成功，正在自动挂载…');
    await refresh(); loadConversations();
  } catch (e) { toast(e.message, true); }
};
$('btSairConta').onclick = async () => {
  if (!confirm('确定退出登录？文件仍保存在 Telegram 频道中。')) return;
  try { await post('/auth/logout'); toast('已退出'); await refresh(); }
  catch (e) { toast(e.message, true); }
};

$('btMontar').onclick = async () => {
  try { await post('/mount', { path: $('mountPath').value.trim() }); toast('已挂载，请到飞牛文件管理打开该目录'); await refresh(); }
  catch (e) { toast(e.message, true); await refresh(); }
};
$('btDesmontar').onclick = async () => {
  try { await post('/unmount'); toast('已卸载'); await refresh(); }
  catch (e) { toast(e.message, true); }
};
$('btSalvarCaminho').onclick = async () => {
  try { await post('/options', { pastaCache: $('mountPath').value.trim(), autoMount: true }); toast('挂载目录已保存'); await refresh(); }
  catch (e) { toast(e.message, true); }
};
$('btDiagnosticar').onclick = async () => {
  try {
    const d = await api('/mount/diagnose');
    $('diagBox').textContent = [
      '挂载目录：' + d.mountPath,
      '当前挂载：' + (d.mounted ? '是' : '否'),
      '自动挂载：' + (d.autoMount ? '开' : '关'),
      'rclone：' + d.rclone + (d.rcloneExists ? '（存在）' : '（不存在）'),
      '/dev/fuse：' + (d.fuseDevice ? '存在' : '不存在'),
      '错误：' + (d.error || '无'),
      '日志末尾：\n' + d.logTail,
    ].join('\n');
    $('diagBox').classList.remove('oculto');
  } catch (e) { toast(e.message, true); }
};

$('filtroConv').oninput = () => { if (convs) drawConversations(); };
$('btMarcarTodos').onclick = () => { (convs || []).forEach((c) => { c.on = true; }); drawConversations(); };
$('btDesmarcarTodos').onclick = () => { (convs || []).forEach((c) => { c.on = false; }); drawConversations(); };
$('btSalvarConv').onclick = async () => {
  try { await post('/sync/config', { conversas: selection() }); toast('会话选择已保存'); await refresh(); }
  catch (e) { toast(e.message, true); }
};
$('btSincronizar').onclick = async () => {
  try {
    if (convs) await post('/sync/config', { conversas: selection() });
    await post('/sync/run');
    toast('已开始在后台同步，只导入新文件');
  } catch (e) { toast(e.message, true); }
};
$('btDedupe').onclick = async () => {
  try {
    const r = await post('/sync/dedupe', { dryRun: true });
    if (!r.removed) return toast('没有发现重复文件');
    if (!confirm('发现 ' + r.removed + ' 个重复条目（含索引备份文件）。\n只清理网盘里的重复条目，不会删除 Telegram 消息。\n\n前几项：\n' +
      r.items.slice(0, 8).map((x) => '· ' + x.path).join('\n') + '\n\n确定清理吗？')) return;
    const done = await post('/sync/dedupe', {});
    toast('已清理 ' + done.removed + ' 个重复条目');
    await refresh();
  } catch (e) { toast(e.message, true); }
};
$('optSyncAuto').onchange = async () => {
  try { await post('/sync/config', { auto: $('optSyncAuto').checked }); await refresh(); }
  catch (e) { toast(e.message, true); }
};
for (const id of ['syncModo', 'syncIntervalo', 'syncHorario']) $(id).oninput = () => { agendaTouched = true; updateSchedule(); };
$('btSalvarAgenda').onclick = async () => {
  try {
    await post('/sync/config', {
      auto: $('optSyncAuto').checked,
      modo: $('syncModo').value,
      intervaloMin: Number($('syncIntervalo').value),
      horario: $('syncHorario').value,
    });
    agendaTouched = false;
    toast('计划已保存');
  } catch (e) { toast(e.message, true); }
};

$('btCifraLigar').onclick = async () => {
  const p = $('cifraSenha1').value;
  if (p.length < 6) return toast('密码至少 6 位', true);
  if (p !== $('cifraSenha2').value) return toast('两次密码不一致', true);
  try { await post('/encryption/setup', { password: p }); toast('加密已启用，请牢记密码'); await refresh(); }
  catch (e) { toast(e.message, true); }
};
$('btCifraDesbloq').onclick = async () => {
  try { await post('/encryption/unlock', { password: $('cifraSenhaDesbloq').value }); toast('已解锁'); await refresh(); }
  catch (e) { toast(e.message, true); }
};
$('btCifraTrocar').onclick = async () => {
  try {
    await post('/encryption/rewrap', { oldPassword: $('cifraAtual').value, password: $('cifraNova1').value });
    toast('密码已修改'); await refresh();
  } catch (e) { toast(e.message, true); }
};
$('btBackup').onclick = async () => {
  try { await post('/backup'); toast('索引已备份到频道'); }
  catch (e) { toast(e.message, true); }
};
$('btRestaurar').onclick = async () => {
  if (!confirm('用频道中的最新备份覆盖当前索引？')) return;
  try { await post('/restore', { confirm: true }); toast('索引已恢复'); await refresh(); }
  catch (e) { toast(e.message, true); }
};

setInterval(refresh, 2000);
refresh().then(async () => { await loadConversations(); });
