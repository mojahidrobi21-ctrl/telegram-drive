'use strict';
/* Telegram Drive — cross-platform PWA (Android + iOS).
   Files live in the user's own Telegram channel via their bot.
   The folder/file index is a JSON document PINNED in that channel,
   so every device (Android app, Android PWA, iOS PWA) sees the
   same folders. Token + channel ID are stored only on this device. */

const $ = (s) => document.querySelector(s);
const LS_SETTINGS = 'td_settings_v1';
const LS_THEME = 'td_theme';
const LS_INDEX_MSG = 'td_index_msg_id';
const MAX_UPLOAD = 50 * 1024 * 1024;      // Telegram Bot API sendDocument limit
const MAX_DOWNLOAD = 20 * 1024 * 1024;    // Telegram Bot API getFile limit
const INDEX_NAME = 'telegram-drive-index.json';
const BUILTIN = [
  { id: 'photos', name: 'Photos', cls: 'photos', icon: '🖼' },
  { id: 'videos', name: 'Videos', cls: 'videos', icon: '▶' },
  { id: 'music', name: 'Music', cls: 'music', icon: '♪' },
  { id: 'documents', name: 'Documents', cls: 'documents', icon: '▤' },
];

let settings = loadJSON(LS_SETTINGS, { token: '', chatId: '', chatTitle: '' });
let index = freshIndex();       // {version, updatedAt, folders, files, deletedIds}
let indexMsgId = Number(localStorage.getItem(LS_INDEX_MSG) || 0) || null;
let view = 'home';              // home | folders | fav | settings
let currentFolder = null;       // folder id filter on home
let searchText = '';
let busy = false;

function freshIndex() {
  return { version: 1, updatedAt: 0,
    folders: BUILTIN.map(f => ({ id: f.id, name: f.name, builtin: true })),
    files: [], deletedIds: [] };
}
function loadJSON(k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch { return d; } }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function fmtSize(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
function fmtDate(ts) {
  const d = new Date(ts), now = new Date();
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, now)) return 'আজ';
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (same(d, y)) return 'গতকাল';
  return d.toLocaleDateString('bn-BD', { day: 'numeric', month: 'short', year: 'numeric' });
}
function folderMeta(id) {
  const b = BUILTIN.find(f => f.id === id);
  if (b) return b;
  const f = index.folders.find(f => f.id === id);
  return { id, name: f ? f.name : 'Folder', cls: 'custom', icon: '▦' };
}
function typeOf(mime, name) {
  mime = mime || '';
  if (mime.startsWith('image/')) return 'photos';
  if (mime.startsWith('video/')) return 'videos';
  if (mime.startsWith('audio/')) return 'music';
  const ext = (name || '').split('.').pop().toLowerCase();
  if (['jpg','jpeg','png','gif','webp','heic'].includes(ext)) return 'photos';
  if (['mp4','mov','mkv','webm','avi'].includes(ext)) return 'videos';
  if (['mp3','ogg','wav','m4a','flac'].includes(ext)) return 'music';
  return 'documents';
}
function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), ms);
}
function setStatus(msg, isErr) {
  const s = $('#status');
  if (!msg) { s.classList.add('hidden'); s.textContent = ''; return; }
  s.textContent = msg; s.classList.remove('hidden'); s.classList.toggle('err', !!isErr);
}

/* ---------------- Telegram API ---------------- */
function tgError(data, httpStatus) {
  const desc = (data && data.description) || '';
  if (httpStatus === 401 || /unauthorized/i.test(desc))
    return new Error('Token ঠিক নেই। BotFather থেকে token আবার copy করে বসান।');
  if (/chat not found/i.test(desc))
    return new Error('Channel পাওয়া যাচ্ছে না। Channel বেছে নিন বা আবার "Channel খুঁজুন" চাপুন।');
  if (/not enough rights|CHAT_ADMIN_REQUIRED|need administrator/i.test(desc))
    return new Error('Bot-এর permission কম আছে। Channel-এ bot-কে admin করে "Manage Messages" চালু করুন।');
  if (/file is too big/i.test(desc))
    return new Error('ফাইলটা বেশি বড়। Telegram bot দিয়ে সর্বোচ্চ 50MB পর্যন্ত যাবে।');
  return new Error('Telegram error: ' + (desc || ('HTTP ' + httpStatus)));
}
async function tg(method, params, timeoutMs = 30000) {
  if (!settings.token) throw new Error('আগে Settings-এ bot token বসান।');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`https://api.telegram.org/bot${settings.token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params || {}), signal: ctrl.signal,
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError'
      ? 'Internet খুব ধীর, সময় শেষ হয়ে গেছে। আবার চেষ্টা করুন।'
      : 'Internet connection পাওয়া যাচ্ছে না। আবার চেষ্টা করুন।');
  } finally { clearTimeout(timer); }
  const data = await res.json().catch(() => null);
  if (!data || !data.ok) throw tgError(data, res.status);
  return data.result;
}
/* Multipart upload with progress (XHR — fetch has no upload progress). */
function tgUpload(method, fields, fileField, blob, filename, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => fd.append(k, String(v)));
    fd.append(fileField, blob, filename);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `https://api.telegram.org/bot${settings.token}/${method}`);
    xhr.timeout = 30 * 60 * 1000;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = null; try { data = JSON.parse(xhr.responseText); } catch {}
      if (data && data.ok) resolve(data.result); else reject(tgError(data, xhr.status));
    };
    xhr.onerror = () => reject(new Error('Internet connection পাওয়া যাচ্ছে না। আবার চেষ্টা করুন।'));
    xhr.ontimeout = () => reject(new Error('Internet খুব ধীর, সময় শেষ হয়ে গেছে। আবার চেষ্টা করুন।'));
    xhr.send(fd);
  });
}
async function tgFileUrl(fileId) {
  const f = await tg('getFile', { file_id: fileId });
  return `https://api.telegram.org/file/bot${settings.token}/${f.file_path}`;
}

/* ---------------- Shared index (pinned JSON in channel) ---------------- */
async function fetchRemoteIndex() {
  const chat = await tg('getChat', { chat_id: settings.chatId });
  const pinned = chat.pinned_message;
  if (!pinned || !pinned.document) return null;
  if (pinned.document.file_name !== INDEX_NAME) return null; // unknown pin — don't touch it
  const url = await tgFileUrl(pinned.document.file_id);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  let res;
  try { res = await fetch(url, { signal: ctrl.signal }); }
  catch { throw new Error('Internet খুব ধীর, সময় শেষ হয়ে গেছে। আবার চেষ্টা করুন।'); }
  finally { clearTimeout(timer); }
  if (!res.ok) throw new Error('Sync file নামানো যাচ্ছে না। আবার চেষ্টা করুন।');
  const data = await res.json().catch(() => null);
  if (!data || !Array.isArray(data.files) || !Array.isArray(data.folders)) return null;
  data.deletedIds = data.deletedIds || [];
  return { index: data, msgId: pinned.message_id };
}
function mergeIndex(local, remote) {
  if (!remote) return local;
  const deleted = new Set([...(local.deletedIds || []), ...(remote.deletedIds || [])]);
  const files = new Map();
  for (const f of remote.files) if (!deleted.has(f.id)) files.set(f.id, f);
  for (const f of local.files) if (!deleted.has(f.id)) files.set(f.id, f); // local edit wins
  const folders = new Map();
  for (const f of remote.folders) folders.set(f.id, f);
  for (const f of local.folders) folders.set(f.id, f);
  for (const b of BUILTIN) if (!folders.has(b.id)) folders.set(b.id, { id: b.id, name: b.name, builtin: true });
  return { version: 1, updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0),
    folders: [...folders.values()], files: [...files.values()], deletedIds: [...deleted].slice(-500) };
}
async function syncFromChannel(silent) {
  if (!settings.token || !settings.chatId) return;
  const remote = await fetchRemoteIndex();
  if (remote) {
    index = mergeIndex(index, remote.index);
    indexMsgId = remote.msgId;
    localStorage.setItem(LS_INDEX_MSG, String(indexMsgId));
  }
  if (!silent) toast(remote ? 'সব device-এর ফাইল sync হয়ে গেছে ✓' : 'এখনো কোনো sync file নেই — প্রথম upload-এর পর তৈরি হবে।');
}
/* Re-read, merge, then send + pin the new index; remove the old one. */
async function pushIndex() {
  const remote = await fetchRemoteIndex().catch(() => null);
  if (remote) { index = mergeIndex(index, remote.index); indexMsgId = remote.msgId; }
  index.updatedAt = Date.now();
  const blob = new Blob([JSON.stringify(index)], { type: 'application/json' });
  const msg = await tgUpload('sendDocument',
    { chat_id: settings.chatId, caption: '📁 Telegram Drive sync file — এটা delete করবেন না, এতেই সব folder-এর তালিকা থাকে।' },
    'document', blob, INDEX_NAME, null);
  const oldId = indexMsgId;
  indexMsgId = msg.message_id;
  localStorage.setItem(LS_INDEX_MSG, String(indexMsgId));
  try { await tg('pinChatMessage', { chat_id: settings.chatId, message_id: indexMsgId, disable_notification: true }); }
  catch { toast('সতর্কতা: sync file pin করা যায়নি। Bot-কে admin করে pin permission দিন, নাহলে অন্য device-এ ফাইল দেখা যাবে না।', 6000); }
  if (oldId && oldId !== indexMsgId) {
    tg('unpinChatMessage', { chat_id: settings.chatId, message_id: oldId }).catch(() => {});
    tg('deleteMessage', { chat_id: settings.chatId, message_id: oldId }).catch(() => {});
  }
}

/* ---------------- UI ---------------- */
function applyTheme(t) {
  document.body.className = t;
  localStorage.setItem(LS_THEME, t);
  document.querySelector('meta[name=theme-color]').content = t === 'dark' ? '#0b1026' : '#f4f7ff';
}
function fileRow(f) {
  const m = folderMeta(f.folderId);
  return `<div class="file">
    <div class="chip ${m.cls}">${m.icon}</div>
    <div class="fmain" data-open="${f.id}">
      <div class="fname">${f.fav ? '★ ' : ''}${esc(f.name)}</div>
      <div class="fmeta">${fmtSize(f.size)} • ${esc(m.name)} • ${fmtDate(f.date)}</div>
    </div>
    <span class="saved">Saved ✓</span>
    <button class="dots" data-menu="${f.id}" aria-label="আরো">⋮</button>
  </div>`;
}
function visibleFiles() {
  let list = [...index.files].sort((a, b) => b.date - a.date);
  if (view === 'fav') list = list.filter(f => f.fav);
  if (view === 'home' && currentFolder) list = list.filter(f => f.folderId === currentFolder);
  if (searchText) list = list.filter(f => f.name.toLowerCase().includes(searchText));
  return list;
}
function render() {
  document.querySelectorAll('#bottomNav [data-nav]').forEach(b =>
    b.classList.toggle('on', b.dataset.nav === view));
  const v = $('#view');
  if (view === 'settings') return renderSettings(v);
  if (view === 'folders') return renderFolders(v);

  const totalSize = index.files.reduce((s, f) => s + (f.size || 0), 0);
  const pct = Math.min(100, Math.round(index.files.length / 5)); // visual only
  let html = '';
  if (view === 'home' && !searchText) {
    html += `<div class="storage"><div class="ring" style="--pct:${pct}%"><i>${index.files.length}</i></div>
      <div><div class="st-t">Telegram Storage</div>
      <div class="st-s">${index.files.length} ফাইল • ${fmtSize(totalSize)} নিরাপদে saved<br>Android ও iOS — সব device-এ একই folder</div></div></div>
      <div class="sec"><b>Categories</b></div><div class="grid">`;
    for (const b of BUILTIN) {
      const inF = index.files.filter(f => f.folderId === b.id);
      html += `<button class="cat ${currentFolder === b.id ? 'sel' : ''}" data-cat="${b.id}">
        <div class="chip ${b.cls}">${b.icon}</div><b>${b.name}</b>
        <span>${inF.length} ফাইল • ${fmtSize(inF.reduce((s, f) => s + (f.size || 0), 0))}</span></button>`;
    }
    html += `</div>`;
  }
  const list = visibleFiles();
  const title = searchText ? 'খুঁজে পাওয়া ফাইল'
    : view === 'fav' ? 'Favourite'
    : currentFolder ? folderMeta(currentFolder).name : 'সাম্প্রতিক ফাইল';
  html += `<div class="sec"><b>${esc(title)}</b>${currentFolder && !searchText ? '<button id="clearCat">সব দেখুন</button>' : ''}</div>`;
  html += list.length ? list.map(fileRow).join('')
    : `<div class="empty">${settings.token && settings.chatId
        ? 'এখানে এখনো কোনো ফাইল নেই।<br>নিচের + বাটনে tap করে প্রথম ফাইল upload করুন।'
        : 'আগে Settings-এ গিয়ে bot token বসিয়ে<br>channel connect করুন।'}</div>`;
  v.innerHTML = html;
  v.querySelectorAll('[data-cat]').forEach(el => el.onclick = () => {
    currentFolder = currentFolder === el.dataset.cat ? null : el.dataset.cat; render();
  });
  const cc = $('#clearCat'); if (cc) cc.onclick = () => { currentFolder = null; render(); };
  bindFileRows(v);
}
function bindFileRows(v) {
  v.querySelectorAll('[data-open]').forEach(el => el.onclick = () => openFile(el.dataset.open));
  v.querySelectorAll('[data-menu]').forEach(el => el.onclick = () => fileMenu(el.dataset.menu));
}
function renderFolders(v) {
  let html = `<div class="sec"><b>সব Folder</b><button id="newFolder">+ নতুন folder</button></div>`;
  for (const f of index.folders) {
    const m = folderMeta(f.id);
    const count = index.files.filter(x => x.folderId === f.id).length;
    html += `<div class="file"><div class="chip ${m.cls}">${m.icon}</div>
      <div class="fmain" data-gofolder="${f.id}"><div class="fname">${esc(f.name)}</div>
      <div class="fmeta">${count} ফাইল</div></div>
      ${f.builtin ? '' : `<button class="dots" data-foldermenu="${f.id}">⋮</button>`}</div>`;
  }
  v.innerHTML = html;
  v.querySelectorAll('[data-gofolder]').forEach(el => el.onclick = () => {
    currentFolder = el.dataset.gofolder; view = 'home'; render();
  });
  v.querySelectorAll('[data-foldermenu]').forEach(el => el.onclick = () => folderMenu(el.dataset.foldermenu));
  $('#newFolder').onclick = async () => {
    const name = await askText('নতুন folder-এর নাম লিখুন', '');
    if (!name) return;
    index.folders.push({ id: uid(), name, builtin: false });
    render(); saveIndexQuiet();
  };
}
function renderSettings(v) {
  const connected = settings.token && settings.chatId;
  v.innerHTML = `
  <div class="sec"><b>Settings</b></div>
  <div class="card">
    <h3>${connected ? '✅ Connected' : 'Telegram connect করুন'}</h3>
    <p>${connected
      ? `Channel: <b>${esc(settings.chatTitle || settings.chatId)}</b><br>এই device থেকে upload করলে সব device-এই দেখা যাবে।`
      : 'একবার connect করলেই হবে। প্রতিটা device-এ (Android / iPhone) আলাদা করে একবার করে বসাতে হবে।'}</p>
    <ol>
      <li>Telegram-এ <b>@BotFather</b> থেকে bot বানান, token copy করুন</li>
      <li>একটা <b>private channel</b> বানিয়ে bot-কে <b>admin</b> করুন (Manage Messages চালু)</li>
      <li>Channel-এ <b>test</b> লিখে একটা message পাঠান</li>
      <li>নিচে token বসিয়ে <b>"Channel খুঁজুন"</b> চাপুন</li>
    </ol>
    <label class="lbl">Bot Token (BotFather থেকে)</label>
    <input class="txt" id="tokenInput" type="password" autocomplete="off"
      placeholder="123456789:AA…" value="${esc(settings.token)}">
    <p>Token শুধু এই device-এই থাকে — GitHub-এ বা অন্য কোথাও যায় না।</p>
    <button class="btn" id="detectBtn">🔍 Channel খুঁজুন (auto-detect)</button>
    <div id="detectList"></div>
    <label class="lbl">Chat / Channel ID</label>
    <input class="txt" id="chatIdInput" inputmode="text" placeholder="-1001234567890" value="${esc(settings.chatId)}">
    <button class="btn secondary" id="testBtn">Test connection</button>
    <button class="btn" id="saveBtn">Save করুন</button>
  </div>
  <div class="card">
    <h3>Theme</h3>
    <button class="btn secondary" id="themeToggle">◐ Dark / Light বদলান</button>
  </div>
  <div class="card warn">
    <h3>একটা সীমা জেনে রাখুন</h3>
    <p>Telegram bot দিয়ে একটা ফাইল <b>সর্বোচ্চ 50MB</b> পর্যন্ত upload করা যাবে।
    20MB-এর বড় ফাইল এই app থেকে download নাও হতে পারে — তখন Telegram channel থেকে সরাসরি নামিয়ে নিন।
    Channel-এর pin করা sync file-টা delete করবেন না।</p>
  </div>`;
  $('#themeToggle').onclick = toggleTheme;
  $('#detectBtn').onclick = detectChannels;
  $('#testBtn').onclick = testConnection;
  $('#saveBtn').onclick = saveSettings;
}
function readSettingsForm() {
  return { token: $('#tokenInput').value.trim(), chatId: $('#chatIdInput').value.trim(),
           chatTitle: settings.chatTitle || '' };
}
async function detectChannels() {
  const form = readSettingsForm();
  if (!form.token) return setStatus('আগে token বসান।', true);
  settings = { ...settings, token: form.token };
  setStatus('Channel খুঁজছি… একটু অপেক্ষা করুন।');
  try {
    const updates = await tg('getUpdates', { limit: 100, timeout: 0 });
    const chats = new Map();
    for (const u of updates) {
      const msg = u.channel_post || u.message || u.my_chat_member;
      const chat = msg && msg.chat;
      if (chat) chats.set(String(chat.id), chat);
    }
    const list = $('#detectList');
    if (!chats.size) {
      setStatus('কোনো channel পাওয়া যায়নি। Channel-এ "test" লিখে message পাঠিয়ে আবার চেষ্টা করুন।', true);
      return;
    }
    setStatus('');
    list.innerHTML = [...chats.values()].map(c =>
      `<button class="pick" data-chat="${c.id}" data-title="${esc(c.title || c.first_name || c.id)}">
        ✈ <span>${esc(c.title || c.first_name || c.id)}<small>${esc(c.type)} • ID: ${c.id}</small></span></button>`).join('');
    list.querySelectorAll('[data-chat]').forEach(el => el.onclick = () => {
      $('#chatIdInput').value = el.dataset.chat;
      settings.chatTitle = el.dataset.title;
      list.querySelectorAll('.pick').forEach(p => p.classList.remove('sel'));
      el.classList.add('sel');
      toast('Channel বেছে নেওয়া হয়েছে — এখন Save করুন।');
    });
  } catch (e) { setStatus(e.message, true); }
}
async function testConnection() {
  const form = readSettingsForm();
  if (!form.token || !form.chatId) return setStatus('Token আর Channel ID দুটোই লাগবে।', true);
  settings = { ...settings, ...form };
  setStatus('Test করছি…');
  try {
    const [me, chat] = await Promise.all([
      tg('getMe', {}), tg('getChat', { chat_id: form.chatId })]);
    settings.chatTitle = chat.title || settings.chatTitle;
    await tg('sendMessage', { chat_id: form.chatId,
      text: '✅ Telegram Drive connect হয়েছে! এই channel-এই আপনার ফাইল save হবে।' });
    setStatus(`সফল! Bot: @${me.username} • Channel: ${chat.title || form.chatId} — এখন Save করুন।`);
  } catch (e) { setStatus(e.message, true); }
}
async function saveSettings() {
  const form = readSettingsForm();
  if (!form.token || !form.chatId) return setStatus('Token আর Channel ID দুটোই লাগবে।', true);
  settings = { ...settings, ...form };
  localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
  setStatus('Save হয়েছে। ফাইলের তালিকা sync করছি…');
  try {
    await syncFromChannel(true);
    setStatus('✅ Connect হয়ে গেছে! এখন + বাটনে tap করে ফাইল upload করুন।');
    view = 'home'; render();
  } catch (e) { setStatus(e.message, true); }
}
async function saveIndexQuiet() {
  if (!settings.token || !settings.chatId) return;
  try { await pushIndex(); }
  catch (e) { setStatus('Sync হয়নি: ' + e.message, true); }
}

/* ---------------- Modal helpers ---------------- */
function showSheet(html) { $('#sheet').innerHTML = html; $('#modal').classList.remove('hidden'); }
function hideSheet() { $('#modal').classList.add('hidden'); $('#sheet').innerHTML = ''; }
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') hideSheet(); });
function askText(title, value) {
  return new Promise((resolve) => {
    showSheet(`<h3>${esc(title)}</h3>
      <input class="txt" id="askInput" value="${esc(value || '')}">
      <button class="btn" id="askOk">ঠিক আছে</button>
      <button class="btn secondary" id="askCancel">বাতিল</button>`);
    const input = $('#askInput'); input.focus(); input.select();
    $('#askOk').onclick = () => { const val = input.value.trim(); hideSheet(); resolve(val || null); };
    $('#askCancel').onclick = () => { hideSheet(); resolve(null); };
  });
}
function askConfirm(title, body) {
  return new Promise((resolve) => {
    showSheet(`<h3>${esc(title)}</h3><p style="color:var(--muted);font-weight:600;line-height:1.6">${esc(body)}</p>
      <button class="btn danger" id="cfYes">হ্যাঁ, করুন</button>
      <button class="btn secondary" id="cfNo">না, থাক</button>`);
    $('#cfYes').onclick = () => { hideSheet(); resolve(true); };
    $('#cfNo').onclick = () => { hideSheet(); resolve(false); };
  });
}
function pickFolder(title, selectedId) {
  return new Promise((resolve) => {
    showSheet(`<h3>${esc(title)}</h3>` + index.folders.map(f => {
      const m = folderMeta(f.id);
      return `<button class="pick ${f.id === selectedId ? 'sel' : ''}" data-pick="${f.id}">
        <span class="chip ${m.cls}" style="width:34px;height:34px;border-radius:10px;font-size:15px">${m.icon}</span>
        <span>${esc(f.name)}</span></button>`;
    }).join('') + `<button class="btn secondary" id="pickCancel">বাতিল</button>`);
    $('#sheet').querySelectorAll('[data-pick]').forEach(el =>
      el.onclick = () => { hideSheet(); resolve(el.dataset.pick); });
    $('#pickCancel').onclick = () => { hideSheet(); resolve(null); };
  });
}

/* ---------------- File actions ---------------- */
async function openFile(id) {
  const f = index.files.find(x => x.id === id);
  if (!f) return;
  if (f.size > MAX_DOWNLOAD) {
    showSheet(`<h3>${esc(f.name)}</h3>
      <p style="color:var(--muted);font-weight:600;line-height:1.6">ফাইলটা 20MB-এর বড়, তাই app থেকে খোলা যাচ্ছে না।
      Telegram-এর channel থেকে সরাসরি download করে নিন।</p>
      <button class="btn secondary" onclick="document.querySelector('#modal').classList.add('hidden')">বন্ধ করুন</button>`);
    return;
  }
  showSheet(`<h3>${esc(f.name)}</h3><p style="color:var(--muted);font-weight:700">খুলছি… একটু অপেক্ষা করুন।</p>`);
  try {
    const url = await tgFileUrl(f.fileId);
    const kind = typeOf(f.mime, f.name);
    let media = '';
    if (kind === 'photos') media = `<img src="${url}" alt="">`;
    else if (kind === 'videos') media = `<video src="${url}" controls playsinline></video>`;
    else if (kind === 'music') media = `<audio src="${url}" controls></audio>`;
    showSheet(`<h3>${esc(f.name)}</h3>${media}
      <p style="color:var(--muted);font-weight:600">${fmtSize(f.size)} • ${esc(folderMeta(f.folderId).name)} • ${fmtDate(f.date)}</p>
      <a class="btn" style="text-align:center;text-decoration:none" href="${url}" download="${esc(f.name)}" target="_blank" rel="noopener">⬇ Download করুন</a>
      <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
    $('#closeSheet').onclick = hideSheet;
  } catch (e) { hideSheet(); setStatus(e.message, true); }
}
function fileMenu(id) {
  const f = index.files.find(x => x.id === id);
  if (!f) return;
  showSheet(`<h3>${esc(f.name)}</h3>
    <button class="menu-item" data-act="fav">${f.fav ? '★ Favourite থেকে সরান' : '☆ Favourite করুন'}</button>
    <button class="menu-item" data-act="rename">✎ নাম বদলান</button>
    <button class="menu-item" data-act="move">▦ অন্য folder-এ নিন</button>
    <button class="menu-item" data-act="download">⬇ Download করুন</button>
    <button class="menu-item" data-act="delete" style="color:#fb7185">🗑 Delete করুন</button>
    <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
  $('#closeSheet').onclick = hideSheet;
  $('#sheet').querySelectorAll('[data-act]').forEach(el => el.onclick = async () => {
    const act = el.dataset.act; hideSheet();
    if (act === 'fav') { f.fav = !f.fav; render(); saveIndexQuiet(); }
    if (act === 'rename') {
      const name = await askText('নতুন নাম লিখুন', f.name);
      if (name) { f.name = name; render(); saveIndexQuiet(); }
    }
    if (act === 'move') {
      const dest = await pickFolder('কোন folder-এ নেবেন?', f.folderId);
      if (dest) { f.folderId = dest; render(); saveIndexQuiet(); toast('Folder বদলে গেছে ✓'); }
    }
    if (act === 'download') openFile(id);
    if (act === 'delete') {
      const ok = await askConfirm('Delete করবেন?',
        `"${f.name}" সব device থেকেই মুছে যাবে, Telegram channel থেকেও।`);
      if (!ok) return;
      index.files = index.files.filter(x => x.id !== id);
      index.deletedIds = [...(index.deletedIds || []), id];
      render();
      if (f.messageId) tg('deleteMessage', { chat_id: settings.chatId, message_id: f.messageId }).catch(() => {});
      saveIndexQuiet(); toast('Delete হয়ে গেছে।');
    }
  });
}
function folderMenu(id) {
  const f = index.folders.find(x => x.id === id);
  if (!f) return;
  showSheet(`<h3>${esc(f.name)}</h3>
    <button class="menu-item" data-act="rename">✎ নাম বদলান</button>
    <button class="menu-item" data-act="delete" style="color:#fb7185">🗑 Folder delete করুন</button>
    <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
  $('#closeSheet').onclick = hideSheet;
  $('#sheet').querySelectorAll('[data-act]').forEach(el => el.onclick = async () => {
    const act = el.dataset.act; hideSheet();
    if (act === 'rename') {
      const name = await askText('নতুন নাম লিখুন', f.name);
      if (name) { f.name = name; render(); saveIndexQuiet(); }
    }
    if (act === 'delete') {
      const count = index.files.filter(x => x.folderId === id).length;
      const ok = await askConfirm('Folder delete করবেন?',
        count ? `এই folder-এ ${count} ফাইল আছে — ফাইলগুলো Documents folder-এ চলে যাবে, delete হবে না।`
              : 'খালি folder-টা মুছে যাবে।');
      if (!ok) return;
      index.files.forEach(x => { if (x.folderId === id) x.folderId = 'documents'; });
      index.folders = index.folders.filter(x => x.id !== id);
      if (currentFolder === id) currentFolder = null;
      render(); saveIndexQuiet();
    }
  });
}

/* ---------------- Upload ---------------- */
async function handleFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  if (!settings.token || !settings.chatId) {
    view = 'settings'; render();
    setStatus('আগে Settings-এ bot token বসিয়ে channel connect করুন।', true);
    return;
  }
  for (const file of files) {
    if (file.size > MAX_UPLOAD) {
      toast(`"${file.name}" 50MB-এর বড়, তাই upload হবে না।`, 5000);
      continue;
    }
    const suggested = currentFolder || typeOf(file.type, file.name);
    const dest = files.length === 1
      ? await pickFolder(`"${file.name}" কোন folder-এ রাখবেন?`, suggested)
      : suggested;
    if (!dest) continue;
    showSheet(`<h3>Upload হচ্ছে…</h3>
      <p style="font-weight:800">${esc(file.name)}</p>
      <p style="color:var(--muted);font-weight:600">${fmtSize(file.size)} • ${esc(folderMeta(dest).name)} folder • Telegram-এ যাচ্ছে</p>
      <div class="progress"><i id="upBar"></i></div>
      <p id="upPct" style="color:var(--muted);font-weight:800">0%</p>`);
    try {
      const msg = await tgUpload('sendDocument',
        { chat_id: settings.chatId, caption: `📁 ${folderMeta(dest).name}\n${file.name}` },
        'document', file, file.name,
        (p) => {
          const bar = $('#upBar'), pct = $('#upPct');
          if (bar) bar.style.width = Math.round(p * 100) + '%';
          if (pct) pct.textContent = Math.round(p * 100) + '%';
        });
      const doc = msg.document || {};
      index.files.push({ id: uid(), name: file.name, folderId: dest,
        size: file.size, mime: file.type || '', date: Date.now(),
        fileId: doc.file_id, messageId: msg.message_id, fav: false });
      hideSheet(); render();
      toast('Upload হয়ে গেছে, Telegram-এ saved ✓');
      await pushIndex();   // sync the shared index for other devices
      render();
    } catch (e) {
      hideSheet(); setStatus('Upload হয়নি: ' + e.message, true);
    }
  }
}

/* ---------------- Init ---------------- */
function toggleTheme() {
  applyTheme(document.body.className === 'dark' ? 'light' : 'dark');
}
applyTheme(localStorage.getItem(LS_THEME) ||
  (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
$('#themeBtn').onclick = toggleTheme;
$('#syncBtn').onclick = async () => {
  if (busy) return; busy = true;
  setStatus('Sync করছি…');
  try { await syncFromChannel(false); setStatus(''); render(); }
  catch (e) { setStatus(e.message, true); }
  busy = false;
};
document.querySelectorAll('#bottomNav [data-nav]').forEach(b =>
  b.onclick = () => { view = b.dataset.nav; setStatus(''); render(); });
$('#fab').onclick = () => $('#filePicker').click();
$('#filePicker').addEventListener('change', (e) => {
  handleFiles(e.target.files); e.target.value = '';
});
$('#searchInput').addEventListener('input', (e) => {
  searchText = e.target.value.trim().toLowerCase();
  if (view === 'settings' || view === 'folders') view = 'home';
  render();
});
render();
if (settings.token && settings.chatId) {
  setStatus('ফাইলের তালিকা sync করছি…');
  syncFromChannel(true)
    .then(() => { setStatus(''); render(); })
    .catch((e) => setStatus(e.message, true));
}
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
