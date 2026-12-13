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
/* Big files are split into parts. Part size must stay under the 20MB
   getFile download limit (not just the 50MB upload limit), otherwise
   parts could never be downloaded back through the bot. 19MB parts
   keep a 2GB video (~108 parts) fully downloadable and reassemblable. */
const PART_SIZE = 19 * 1024 * 1024;
const CHUNK_THRESHOLD = 45 * 1024 * 1024; // above this, always chunk
const PACE_MS = 1200;                     // pause between sendDocument calls
const LS_QUEUE = 'td_queue_v2';           // persisted upload queue metadata
const LS_PARTS = 'td_parts_v2';           // persisted uploaded-parts progress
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

/* Upload queue: jobs run one at a time. A job holds the File object
   (memory only); its metadata + uploaded parts persist in localStorage
   so an interrupted upload resumes when the same file is picked again. */
let uploadQueue = [];           // {id,file,dest,state,progress,partsDone,totalParts,error,startedAt,bytesSent}
let queueRunning = false;
let indexDirty = false;         // index needs pushIndex() (batched)
let filesSinceIndexPush = 0;
let wakeLock = null;
const nativeBridge = () => window.AndroidDrive || null;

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

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
/* Split plan for a file: [{i, start, end, size}] — pure, unit-testable. */
function partPlan(size) {
  const parts = [];
  if (size <= CHUNK_THRESHOLD) return [{ i: 0, start: 0, end: size, size }];
  let i = 0;
  for (let start = 0; start < size; start += PART_SIZE, i++) {
    const end = Math.min(size, start + PART_SIZE);
    parts.push({ i, start, end, size: end - start });
  }
  return parts;
}
function fmtEta(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `আর প্রায় ${Math.ceil(sec)} সেকেন্ড`;
  if (sec < 3600) return `আর প্রায় ${Math.ceil(sec / 60)} মিনিট`;
  return `আর প্রায় ${(sec / 3600).toFixed(1)} ঘণ্টা`;
}
/* Run fn(); on Telegram 429 wait retry_after seconds (counting down via
   onWait) and retry automatically. Other errors pass through. */
async function withRateLimitRetry(fn, onWait, maxRetries = 10) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (!e || !e.retryAfter || attempt >= maxRetries) throw e;
      let left = Math.min(e.retryAfter, 300);
      while (left > 0) {
        if (onWait) onWait(left);
        await sleep(Math.min(1000, left * 1000));
        left -= 1;
      }
      if (onWait) onWait(0);
    }
  }
}

/* ---------------- Telegram API ---------------- */
function tgError(data, httpStatus) {
  const desc = (data && data.description) || '';
  const retryAfter = (data && data.parameters && data.parameters.retry_after) ||
    (desc.match(/retry after (\d+)/i) || [])[1];
  if (httpStatus === 429 || retryAfter) {
    const e = new Error(`Telegram একটু অপেক্ষা করতে বলছে… ${retryAfter || 10} সেকেন্ড`);
    e.retryAfter = Number(retryAfter) || 10;
    return e;
  }
  if (httpStatus === 401 || /unauthorized/i.test(desc))
    return new Error('Token ঠিক নেই। BotFather থেকে token আবার copy করে বসান।');
  if (/chat not found/i.test(desc))
    return new Error('Channel পাওয়া যাচ্ছে না। Channel বেছে নিন বা আবার "Channel খুঁজুন" চাপুন।');
  if (/not enough rights|CHAT_ADMIN_REQUIRED|need administrator/i.test(desc))
    return new Error('Bot-এর permission কম আছে। Channel-এ bot-কে admin করে "Manage Messages" চালু করুন।');
  if (/file is too big/i.test(desc))
    return new Error('ফাইলের এই অংশটা বেশি বড় হয়ে গেছে। আবার চেষ্টা করুন।');
  return new Error('Telegram error: ' + (desc || ('HTTP ' + httpStatus)));
}
async function tg(method, params, timeoutMs = 30000, onWait) {
  return withRateLimitRetry(() => tgOnce(method, params, timeoutMs),
    onWait || ((s) => { if (s > 0) setStatus(`Telegram একটু অপেক্ষা করতে বলছে… ${s} সেকেন্ড`); }));
}
async function tgOnce(method, params, timeoutMs = 30000) {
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
/* Multipart upload with progress (XHR — fetch has no upload progress).
   429s wait retry_after and re-send automatically. */
function tgUpload(method, fields, fileField, blob, filename, onProgress, onWait) {
  return withRateLimitRetry(
    () => tgUploadOnce(method, fields, fileField, blob, filename, onProgress), onWait);
}
function tgUploadOnce(method, fields, fileField, blob, filename, onProgress) {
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
    'document', blob, INDEX_NAME, null,
    (s) => { if (s > 0) setStatus(`Telegram একটু অপেক্ষা করতে বলছে… ${s} সেকেন্ড (sync file)`); });
  const oldId = indexMsgId;
  indexMsgId = msg.message_id;
  localStorage.setItem(LS_INDEX_MSG, String(indexMsgId));
  try { await tg('pinChatMessage', { chat_id: settings.chatId, message_id: indexMsgId, disable_notification: true }); }
  catch { toast('সতর্কতা: sync file pin করা যায়নি। Bot-কে admin করে pin permission দিন, নাহলে অন্য device-এ ফাইল দেখা যাবে না।', 6000); }
  if (oldId && oldId !== indexMsgId) {
    tg('unpinChatMessage', { chat_id: settings.chatId, message_id: oldId }, 30000, () => {}).catch(() => {});
    tg('deleteMessage', { chat_id: settings.chatId, message_id: oldId }, 30000, () => {}).catch(() => {});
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
  const isLink = f.kind === 'link', isNote = f.kind === 'note';
  const chip = isLink ? '🔗' : isNote ? '📝' : m.icon;
  const sub = isLink ? esc(f.url || '')
    : isNote ? esc((f.text || '').slice(0, 60))
    : `${fmtSize(f.size)} • ${esc(m.name)} • ${fmtDate(f.date)}`;
  return `<div class="file">
    <div class="chip ${isLink || isNote ? 'custom' : m.cls}">${chip}</div>
    <div class="fmain" data-open="${f.id}">
      <div class="fname">${f.fav ? '★ ' : ''}${esc(f.name)}</div>
      <div class="fmeta">${sub}${isLink || isNote ? ` • ${esc(m.name)} • ${fmtDate(f.date)}` : ''}</div>
    </div>
    <span class="saved">Saved ✓</span>
    <button class="dots" data-menu="${f.id}" aria-label="আরো">⋮</button>
  </div>`;
}
function visibleFiles() {
  let list = [...index.files].sort((a, b) => b.date - a.date);
  if (view === 'fav') list = list.filter(f => f.fav);
  if (view === 'home' && currentFolder) list = list.filter(f => f.folderId === currentFolder);
  if (searchText) list = list.filter(f => (f.name + ' ' + (f.url || '') + ' ' + (f.text || '')).toLowerCase().includes(searchText));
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
    <h3>বড় ফাইল আর background upload</h3>
    <p><b>2GB বা তার বড় ভিডিওও upload করা যাবে।</b> Telegram bot একবারে 50MB-এর
    বেশি নেয় না, তাই বড় ফাইল app নিজে ছোট ছোট অংশে ভাগ করে পাঠায়, আর
    download-এর সময় আবার জোড়া লাগিয়ে পুরো ফাইলটাই দেয়। Folder-এ ফাইলটা
    একটাই দেখাবে — অংশগুলো শুধু channel-এর ভেতরে থাকে।</p>
    <p><b>Android app:</b> upload শুরু করে app থেকে বের হয়ে গেলেও, screen বন্ধ
    করলেও upload চলতে থাকবে — ওপরে notification-এ progress দেখা যাবে।
    তবে app-টা recent থেকে swipe করে পুরোপুরি বন্ধ করলে upload থেমে যাবে;
    আবার app খুলে একই ফাইল বেছে নিলে যেখান থেকে থেমেছিল সেখান থেকেই শুরু হবে।</p>
    <p><b>iPhone:</b> Safari-র নিয়মে app বন্ধ করলে upload চলতে পারে না।
    বড় ফাইল upload-এর সময় app-টা খোলা রাখুন (screen জেগে থাকবে)।
    মাঝপথে থামলেও আবার একই ফাইল বেছে নিলে বাকি অংশ থেকেই শুরু হবে।</p>
    <p>Channel-এর pin করা sync file-টা delete করবেন না।</p>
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
  mirrorCredentials();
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
  if (f.kind === 'link' || f.kind === 'note') return openLinkNote(f);
  if (f.chunked && f.parts && f.parts.length) {
    showSheet(`<h3>${esc(f.name)}</h3>
      <p style="color:var(--muted);font-weight:600;line-height:1.6">
      ${fmtSize(f.size)} • ${esc(folderMeta(f.folderId).name)} • ${fmtDate(f.date)}<br>
      বড় ফাইল বলে ${f.parts.length} অংশে save আছে। Download চাপলে সব অংশ
      জোড়া লাগিয়ে পুরো ফাইলটা নেমে আসবে।${nativeBridge() ? ' ফাইলটা Downloads folder-এ যাবে।' : ''}</p>
      <button class="btn" id="dlChunked">⬇ Download করুন (${fmtSize(f.size)})</button>
      <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
    $('#closeSheet').onclick = hideSheet;
    $('#dlChunked').onclick = () => downloadChunked(f);
    return;
  }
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
/* Download a chunked file and reassemble its parts in order.
   Android APK: native code streams parts straight to Downloads, so a
   2GB file never sits in WebView memory. PWA: File System Access API
   streaming when available, else Blob assembly (warn on huge files). */
async function downloadChunked(f) {
  const parts = [...f.parts].sort((a, b) => a.i - b.i);
  const bridge = nativeBridge();
  if (bridge && bridge.downloadParts) {
    mirrorCredentials();
    bridge.downloadParts(f.name, f.mime || 'application/octet-stream',
      JSON.stringify(parts.map(p => ({ fileId: p.fileId, size: p.size }))));
    hideSheet();
    toast('Download শুরু হয়েছে — ওপরে notification-এ progress দেখুন। শেষ হলে Downloads folder-এ পাবেন।', 6000);
    return;
  }
  if (f.size > 500 * 1024 * 1024) {
    const ok = await askConfirm('বড় ফাইল download',
      `ফাইলটা ${fmtSize(f.size)}। iPhone-এ এত বড় ফাইল জোড়া লাগাতে গিয়ে ` +
      'app বন্ধ হয়ে যেতে পারে। Android app দিয়ে download করলে নিরাপদ। তবুও চেষ্টা করবেন?');
    if (!ok) return;
  }
  let writable = null;
  if (window.showSaveFilePicker) {
    try {
      const handle = await showSaveFilePicker({ suggestedName: f.name });
      writable = await handle.createWritable();
    } catch { return; } // user cancelled
  }
  const blobs = [];
  try {
    for (let n = 0; n < parts.length; n++) {
      showSheet(`<h3>Download হচ্ছে…</h3>
        <p style="font-weight:800">${esc(f.name)}</p>
        <p style="color:var(--muted);font-weight:700">Part ${n + 1}/${parts.length} নামছে… app-টা খোলা রাখুন।</p>
        <div class="progress"><i style="width:${Math.round(n / parts.length * 100)}%"></i></div>`);
      const url = await tgFileUrl(parts[n].fileId);
      const res = await fetch(url);
      if (!res.ok) throw new Error('Download হয়নি। Internet দেখে আবার চেষ্টা করুন।');
      if (writable) {
        const reader = res.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done) break; await writable.write(value); }
      } else {
        blobs.push(await res.blob());
      }
    }
    if (writable) { await writable.close(); }
    else {
      const blob = new Blob(blobs, { type: f.mime || 'application/octet-stream' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    hideSheet(); toast('Download হয়ে গেছে ✓');
  } catch (e) {
    if (writable) { try { await writable.abort(); } catch {} }
    hideSheet(); setStatus(e.message, true);
  }
}
function fileMenu(id) {
  const f = index.files.find(x => x.id === id);
  if (!f) return;
  const isKind = f.kind === 'link' || f.kind === 'note';
  showSheet(`<h3>${esc(f.name)}</h3>
    <button class="menu-item" data-act="fav">${f.fav ? '★ Favourite থেকে সরান' : '☆ Favourite করুন'}</button>
    ${isKind ? '<button class="menu-item" data-act="edit">✎ Edit করুন</button><button class="menu-item" data-act="copy">⧉ Copy করুন</button><button class="menu-item" data-act="share">↗ Share করুন</button>'
             : '<button class="menu-item" data-act="rename">✎ নাম বদলান</button>'}
    <button class="menu-item" data-act="move">▦ অন্য folder-এ নিন</button>
    ${isKind ? '' : '<button class="menu-item" data-act="download">⬇ Download করুন</button>'}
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
    if (act === 'edit') addLinkNote(f.kind, f);
    if (act === 'copy') copyText(f.kind === 'link' ? f.url : f.text);
    if (act === 'share') shareEntry(f);
    if (act === 'delete') {
      const ok = await askConfirm('Delete করবেন?',
        `"${f.name}" সব device থেকেই মুছে যাবে, Telegram channel থেকেও।`);
      if (!ok) return;
      index.files = index.files.filter(x => x.id !== id);
      index.deletedIds = [...(index.deletedIds || []), id];
      render();
      const msgIds = f.chunked && f.parts ? f.parts.map(p => p.messageId) : [f.messageId];
      (async () => {
        for (const mid of msgIds) {
          if (!mid) continue;
          await tg('deleteMessage', { chat_id: settings.chatId, message_id: mid }, 30000, () => {}).catch(() => {});
          await sleep(400);
        }
      })();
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


/* ---------------- Links & Notes (project documents) ----------------
   Saved as index entries AND posted as messages to the Telegram
   channel, so important links/notes live in Telegram organized by
   project folder, synced to every device via the pinned index. */
async function copyText(text) {
  try { await navigator.clipboard.writeText(text || ''); toast('Copy হয়ে গেছে ✓'); }
  catch { toast('Copy করা যায়নি — লেখাটা চেপে ধরে copy করুন।', 4500); }
}
async function shareEntry(f) {
  const payload = f.kind === 'link'
    ? { title: f.name, text: f.name, url: f.url }
    : { title: f.name, text: (f.name ? f.name + '\n' : '') + (f.text || '') };
  if (navigator.share) { try { await navigator.share(payload); return; } catch {} }
  copyText(f.kind === 'link' ? f.url : payload.text);
}
function linkNoteMessage(f) {
  const folder = folderMeta(f.folderId).name;
  return f.kind === 'link'
    ? `🔗 ${folder}\n${f.name}\n${f.url}`
    : `📝 ${folder}\n${f.name}\n\n${f.text || ''}`;
}
function openLinkNote(f) {
  const isLink = f.kind === 'link';
  showSheet(`<h3>${isLink ? '🔗' : '📝'} ${esc(f.name)}</h3>
    <p style="color:var(--muted);font-weight:700">${esc(folderMeta(f.folderId).name)} folder • ${fmtDate(f.date)}</p>
    ${isLink
      ? `<p style="word-break:break-all;font-weight:700">${esc(f.url)}</p>
         <a class="btn" style="text-align:center;text-decoration:none" href="${esc(f.url)}" target="_blank" rel="noopener">↗ Link খুলুন</a>`
      : `<p style="white-space:pre-wrap;line-height:1.65;font-weight:600">${esc(f.text || '')}</p>`}
    <button class="btn secondary" id="lnCopy">⧉ Copy করুন</button>
    <button class="btn secondary" id="lnShare">↗ Share করুন</button>
    <button class="btn secondary" id="lnEdit">✎ Edit করুন</button>
    <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
  $('#closeSheet').onclick = hideSheet;
  $('#lnCopy').onclick = () => copyText(isLink ? f.url : f.text);
  $('#lnShare').onclick = () => shareEntry(f);
  $('#lnEdit').onclick = () => addLinkNote(f.kind, f);
}
/* Add or edit a link/note. existing = entry being edited, or
   {url/title/text} prefill from share sheet / clipboard. */
function addLinkNote(kind, existing) {
  if (!settings.token || !settings.chatId) {
    view = 'settings'; render();
    setStatus('আগে Settings-এ bot token বসিয়ে channel connect করুন।', true);
    return;
  }
  const isLink = kind === 'link';
  const editing = existing && existing.id ? existing : null;
  const pre = existing || {};
  const dest0 = (editing && editing.folderId) || currentFolder || 'documents';
  showSheet(`<h3>${editing ? 'Edit করুন' : isLink ? '🔗 Link যোগ করুন' : '📝 Note যোগ করুন'}</h3>
    <label class="lbl">নাম / Title</label>
    <input class="txt" id="lnTitle" placeholder="${isLink ? 'যেমন: GitHub project link' : 'যেমন: গুরুত্বপূর্ণ তথ্য'}"
      value="${esc(pre.name || pre.title || '')}">
    ${isLink ? `<label class="lbl">Link (URL)</label>
    <input class="txt" id="lnUrl" inputmode="url" placeholder="https://…" value="${esc(pre.url || '')}">
    <button class="btn secondary" id="lnPaste">📋 Copy করা link বসান (Paste)</button>`
    : `<label class="lbl">Note</label>
    <textarea class="txt" id="lnText" rows="6" maxlength="3500"
      placeholder="এখানে লিখুন…">${esc(pre.text || '')}</textarea>
    <button class="btn secondary" id="lnPaste">📋 Copy করা লেখা বসান (Paste)</button>`}
    <label class="lbl">কোন project folder-এ রাখবেন?</label>
    <select class="txt" id="lnFolder">
      ${index.folders.map(f => `<option value="${f.id}" ${f.id === dest0 ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
    </select>
    <button class="btn" id="lnSave">${editing ? 'Save করুন' : 'Telegram-এ save করুন'}</button>
    <button class="btn secondary" id="lnCancel">বাতিল</button>`);
  $('#lnCancel').onclick = hideSheet;
  const pasteBtn = $('#lnPaste');
  if (pasteBtn) pasteBtn.onclick = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (!t) return toast('Clipboard খালি আছে। আগে link-টা copy করুন।', 4500);
      const urlMatch = t.match(/https?:\/\/\S+/);
      if (isLink) {
        $('#lnUrl').value = urlMatch ? urlMatch[0] : t.trim();
        if (!$('#lnTitle').value) $('#lnTitle').value = t.replace(urlMatch ? urlMatch[0] : '', '').trim().slice(0, 80);
      } else {
        $('#lnText').value = t;
      }
      toast('Paste হয়ে গেছে ✓');
    } catch { toast('Paste করা যায়নি — বাক্সে চেপে ধরে Paste করুন।', 4500); }
  };
  $('#lnSave').onclick = async () => {
    const title = $('#lnTitle').value.trim();
    const folderId = $('#lnFolder').value;
    let url = '', text = '';
    if (isLink) {
      url = $('#lnUrl').value.trim();
      if (!url) return toast('Link-টা বসান।', 4000);
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    } else {
      text = $('#lnText').value.trim();
      if (!text && !title) return toast('কিছু লিখুন।', 4000);
    }
    const entry = editing || { id: uid(), kind, size: 0, mime: '', date: Date.now(), fav: false };
    entry.name = title || (isLink ? url : 'Note');
    entry.folderId = folderId;
    if (isLink) entry.url = url; else entry.text = text;
    $('#lnSave').disabled = true;
    $('#lnSave').textContent = 'Telegram-এ save হচ্ছে…';
    try {
      if (editing && entry.messageId) {
        await tg('editMessageText', { chat_id: settings.chatId,
          message_id: entry.messageId, text: linkNoteMessage(entry) }).catch(() => {});
      } else {
        const msg = await tg('sendMessage', { chat_id: settings.chatId, text: linkNoteMessage(entry) });
        entry.messageId = msg.message_id;
      }
      if (!editing) index.files.push(entry);
      hideSheet(); render();
      toast('Telegram-এ save হয়ে গেছে ✓');
      await pushIndex();
      render();
    } catch (e) {
      hideSheet(); setStatus('Save হয়নি: ' + e.message, true);
    }
  };
}
/* Shared text from Android share sheet / PWA share target. */
window.__tdSharedText = function (shared) {
  const text = String(shared || '');
  const urlMatch = text.match(/https?:\/\/\S+/);
  if (urlMatch) {
    const title = text.replace(urlMatch[0], '').trim().slice(0, 80);
    addLinkNote('link', { url: urlMatch[0], title });
  } else if (text.trim()) {
    addLinkNote('note', { text: text.trim() });
  }
};
function fabMenu() {
  showSheet(`<h3>কী যোগ করবেন?</h3>
    <button class="menu-item" id="fabFile">⬆ ফাইল upload (ছবি / ভিডিও / গান / document)</button>
    <button class="menu-item" id="fabLink">🔗 Link যোগ করুন</button>
    <button class="menu-item" id="fabNote">📝 Note যোগ করুন</button>
    <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
  $('#closeSheet').onclick = hideSheet;
  $('#fabFile').onclick = () => { hideSheet(); $('#filePicker').click(); };
  $('#fabLink').onclick = () => addLinkNote('link');
  $('#fabNote').onclick = () => addLinkNote('note');
}

/* ---------------- Upload queue (sequential, resumable, chunked) ---------------- */
function partKey(file) { return `${file.name}|${file.size}|${file.lastModified || 0}`; }
function loadPartsProgress() { return loadJSON(LS_PARTS, {}); }
function savePartsProgress(map) { try { localStorage.setItem(LS_PARTS, JSON.stringify(map)); } catch {} }
function persistQueue() {
  const meta = uploadQueue
    .filter(j => j.state !== 'done')
    .map(j => ({ id: j.id, name: j.file.name, size: j.file.size,
      lastModified: j.file.lastModified || 0, dest: j.dest, state: j.state,
      partsDone: j.partsDone, totalParts: j.totalParts }));
  try { localStorage.setItem(LS_QUEUE, JSON.stringify(meta)); } catch {}
}
function mirrorCredentials() {
  const b = nativeBridge();
  if (b && b.saveCredentials && settings.token)
    try { b.saveCredentials(settings.token, String(settings.chatId || '')); } catch {}
}
async function acquireWakeLock() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
function releaseWakeLock() { try { if (wakeLock) wakeLock.release(); } catch {} wakeLock = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && queueRunning) acquireWakeLock();
});
window.addEventListener('beforeunload', (e) => {
  if (queueRunning && !nativeBridge()) { e.preventDefault(); e.returnValue = ''; }
});

function queueSheetHtml() {
  const rows = uploadQueue.map(j => {
    const pct = Math.round((j.progress || 0) * 100);
    let stateLine = '';
    if (j.state === 'waiting') stateLine = 'অপেক্ষা করছে…';
    else if (j.state === 'uploading') {
      const eta = j.bytesSent > 0 && j.startedAt
        ? fmtEta((j.file.size - j.bytesSent) / (j.bytesSent / ((Date.now() - j.startedAt) / 1000))) : '';
      stateLine = `${pct}% • ${j.totalParts > 1 ? `Part ${Math.min(j.partsDone + 1, j.totalParts)}/${j.totalParts} • ` : ''}${eta}`;
    }
    else if (j.state === 'ratewait') stateLine = j.waitText || 'Telegram একটু অপেক্ষা করতে বলছে…';
    else if (j.state === 'indexing') stateLine = 'সব device-এর জন্য তালিকা save হচ্ছে…';
    else if (j.state === 'done') stateLine = 'হয়ে গেছে ✓ Telegram-এ saved';
    else if (j.state === 'failed') stateLine = 'হয়নি: ' + (j.error || '');
    return `<div style="margin-top:14px">
      <p style="font-weight:800;margin:0">${esc(j.file.name)}</p>
      <p style="color:var(--muted);font-weight:600;margin:2px 0">${fmtSize(j.file.size)} • ${esc(folderMeta(j.dest).name)} folder</p>
      <div class="progress"><i style="width:${j.state === 'done' ? 100 : pct}%"></i></div>
      <p style="color:${j.state === 'failed' ? '#fb7185' : 'var(--muted)'};font-weight:800;margin:6px 0">${esc(stateLine)}</p>
      ${j.state === 'failed' ? `<button class="btn secondary" data-retry="${j.id}">আবার চেষ্টা করুন</button>` : ''}
    </div>`;
  }).join('');
  const bgNote = nativeBridge()
    ? 'Upload চলার সময় app থেকে বের হয়ে গেলেও, screen বন্ধ করলেও upload চলতে থাকবে — ওপরে notification দেখুন।'
    : 'বড় ফাইলের সময় app-টা খোলা রাখুন। মাঝপথে থামলে আবার একই ফাইল বেছে নিলে বাকি অংশ থেকে শুরু হবে।';
  return `<h3>Upload</h3>${rows}
    <p style="color:var(--muted);font-weight:600;line-height:1.6">${bgNote}</p>
    <button class="btn secondary" id="queueClose">বন্ধ করুন (upload চলতে থাকবে)</button>`;
}
function showQueueSheet() {
  showSheet(queueSheetHtml());
  const c = $('#queueClose'); if (c) c.onclick = hideSheet;
  $('#sheet').querySelectorAll('[data-retry]').forEach(el => el.onclick = () => {
    const job = uploadQueue.find(j => j.id === el.dataset.retry);
    if (job) { job.state = 'waiting'; job.error = ''; persistQueue(); runQueue(); showQueueSheet(); }
  });
}
function refreshQueueUi() {
  const active = uploadQueue.some(j => ['waiting', 'uploading', 'ratewait', 'indexing'].includes(j.state));
  const bar = $('#queueBar');
  if (bar) {
    bar.classList.toggle('hidden', !uploadQueue.length);
    const cur = uploadQueue.find(j => ['uploading', 'ratewait', 'indexing'].includes(j.state));
    const done = uploadQueue.filter(j => j.state === 'done').length;
    bar.textContent = cur
      ? `⬆ ${cur.file.name} — ${cur.state === 'ratewait' ? (cur.waitText || 'অপেক্ষা…') : Math.round((cur.progress || 0) * 100) + '%'} (tap করে দেখুন)`
      : active ? `⬆ Upload অপেক্ষা করছে… (tap করে দেখুন)`
      : `⬆ ${done} ফাইল upload হয়ে গেছে (tap করে দেখুন)`;
  }
  if (!$('#modal').classList.contains('hidden') && $('#queueClose')) showQueueSheet();
  const b = nativeBridge();
  if (b && b.updateUploadProgress) {
    const cur = uploadQueue.find(j => ['uploading', 'ratewait', 'indexing'].includes(j.state));
    if (cur) try { b.updateUploadProgress(cur.file.name,
      Math.round((cur.progress || 0) * 100),
      cur.state === 'ratewait' ? (cur.waitText || '') : ''); } catch {}
  }
}

async function handleFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  if (!settings.token || !settings.chatId) {
    view = 'settings'; render();
    setStatus('আগে Settings-এ bot token বসিয়ে channel connect করুন।', true);
    return;
  }
  for (const file of files) {
    const suggested = currentFolder || typeOf(file.type, file.name);
    const dest = files.length === 1
      ? await pickFolder(`"${file.name}" কোন folder-এ রাখবেন?`, suggested)
      : suggested;
    if (!dest) continue;
    const plan = partPlan(file.size);
    uploadQueue.push({ id: uid(), file, dest, state: 'waiting', progress: 0,
      partsDone: 0, totalParts: plan.length, bytesSent: 0, startedAt: 0, error: '', waitText: '' });
  }
  if (!uploadQueue.length) return;
  persistQueue();
  showQueueSheet();
  runQueue();
}

async function runQueue() {
  if (queueRunning) return;
  queueRunning = true;
  acquireWakeLock();
  const b = nativeBridge();
  if (b && b.startUploadKeepAlive) try { b.startUploadKeepAlive(); } catch {}
  if ('serviceWorker' in navigator && navigator.serviceWorker.ready) {
    navigator.serviceWorker.ready.then(reg => {
      if (reg.sync) reg.sync.register('td-upload-queue').catch(() => {});
    }).catch(() => {});
  }
  try {
    for (;;) {
      const job = uploadQueue.find(j => j.state === 'waiting');
      if (!job) break;
      await uploadOne(job);
      persistQueue(); refreshQueueUi();
      // Batch index pushes: every 10 files, and once when the queue drains.
      if (indexDirty && filesSinceIndexPush >= 10) await flushIndex();
      if (uploadQueue.some(j => j.state === 'waiting')) await sleep(PACE_MS);
    }
    if (indexDirty) await flushIndex();
  } finally {
    queueRunning = false;
    releaseWakeLock();
    const bb = nativeBridge();
    if (bb && bb.stopUploadKeepAlive) try { bb.stopUploadKeepAlive(); } catch {}
    persistQueue(); refreshQueueUi();
  }
}
async function flushIndex() {
  const cur = uploadQueue.find(j => j.state === 'done');
  if (cur) { cur.state = 'indexing'; refreshQueueUi(); }
  try {
    await pushIndex();
    indexDirty = false; filesSinceIndexPush = 0;
    if (cur) cur.state = 'done';
  } catch (e) {
    if (cur) cur.state = 'done';
    setStatus('ফাইল upload হয়েছে, কিন্তু তালিকা sync হয়নি: ' + e.message + ' — ⟳ sync চাপুন।', true);
  }
  render(); refreshQueueUi();
}

async function uploadOne(job) {
  const file = job.file;
  const plan = partPlan(file.size);
  job.totalParts = plan.length;
  job.state = 'uploading';
  job.startedAt = Date.now();
  job.bytesSent = 0;
  const key = partKey(file);
  const progressMap = loadPartsProgress();
  let saved = progressMap[key];
  if (!saved || saved.totalParts !== plan.length) {
    saved = { uploadId: uid(), totalParts: plan.length, parts: {} };
    progressMap[key] = saved; savePartsProgress(progressMap);
  }
  job.partsDone = Object.keys(saved.parts).length;
  if (job.partsDone > 0)
    toast(`আগের upload থেকে আবার শুরু হচ্ছে — ${job.partsDone}/${plan.length} অংশ আগেই গেছে।`, 5000);
  refreshQueueUi();
  try {
    for (const part of plan) {
      if (saved.parts[part.i]) { job.bytesSent += part.size; continue; }
      const blob = file.slice(part.start, part.end);
      const partName = plan.length > 1
        ? `${file.name}.part${String(part.i + 1).padStart(3, '0')}` : file.name;
      const caption = plan.length > 1
        ? `📁 ${folderMeta(job.dest).name}\n${file.name}\nPart ${part.i + 1}/${plan.length} • ${saved.uploadId}`
        : `📁 ${folderMeta(job.dest).name}\n${file.name}`;
      const baseSent = job.bytesSent;
      const msg = await tgUpload('sendDocument',
        { chat_id: settings.chatId, caption }, 'document', blob, partName,
        (p) => {
          job.bytesSent = baseSent + p * part.size;
          job.progress = job.bytesSent / file.size;
          if (job.state === 'ratewait') job.state = 'uploading';
          refreshQueueUi();
        },
        (s) => {
          if (s > 0) {
            job.state = 'ratewait';
            job.waitText = `Telegram একটু অপেক্ষা করতে বলছে… ${s} সেকেন্ড`;
          } else if (job.state === 'ratewait') job.state = 'uploading';
          refreshQueueUi();
        });
      const doc = msg.document || {};
      saved.parts[part.i] = { i: part.i, fileId: doc.file_id, messageId: msg.message_id, size: part.size };
      progressMap[key] = saved; savePartsProgress(progressMap);
      job.partsDone = Object.keys(saved.parts).length;
      job.bytesSent = baseSent + part.size;
      job.progress = job.bytesSent / file.size;
      job.state = 'uploading';
      refreshQueueUi();
      if (part.i < plan.length - 1) await sleep(PACE_MS);
    }
    const parts = plan.map(p => saved.parts[p.i]);
    index.files.push({ id: uid(), name: file.name, folderId: job.dest,
      size: file.size, mime: file.type || '', date: Date.now(),
      fileId: parts[0].fileId, messageId: parts[0].messageId, fav: false,
      chunked: plan.length > 1, uploadId: saved.uploadId,
      parts: plan.length > 1 ? parts : undefined });
    delete progressMap[key]; savePartsProgress(progressMap);
    job.state = 'done'; job.progress = 1;
    indexDirty = true; filesSinceIndexPush++;
    render();
    toast(`"${file.name}" upload হয়ে গেছে, Telegram-এ saved ✓`);
  } catch (e) {
    job.state = 'failed';
    job.error = e.message;
    setStatus('Upload হয়নি: ' + e.message, true);
  }
  persistQueue(); refreshQueueUi();
}

/* On load: tell the user if a previous queue was interrupted. File
   objects don't survive reload, so resuming = picking the same file
   again; uploaded parts are remembered and skipped. */
function checkInterruptedQueue() {
  const meta = loadJSON(LS_QUEUE, []);
  const pending = meta.filter(m => m.state !== 'done');
  if (!pending.length) return;
  const names = pending.map(m => m.name).join(', ');
  setStatus(`আগের upload বাকি আছে: ${names} — + বাটনে tap করে একই ফাইল আবার বেছে নিলে ` +
    'যেখান থেকে থেমেছিল সেখান থেকেই শুরু হবে।', true);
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
$('#fab').onclick = fabMenu;
$('#filePicker').addEventListener('change', (e) => {
  handleFiles(e.target.files); e.target.value = '';
});
$('#searchInput').addEventListener('input', (e) => {
  searchText = e.target.value.trim().toLowerCase();
  if (view === 'settings' || view === 'folders') view = 'home';
  render();
});
const queueBarEl = $('#queueBar');
if (queueBarEl) queueBarEl.onclick = () => { if (uploadQueue.length) showQueueSheet(); };
mirrorCredentials();
render();
try {
  const q = new URLSearchParams(location.search);
  const shared = [q.get('title'), q.get('text'), q.get('url')].filter(Boolean).join(' ');
  if (shared) {
    history.replaceState(null, '', location.pathname);
    setTimeout(() => window.__tdSharedText(shared), 400);
  }
} catch {}
checkInterruptedQueue();
if (settings.token && settings.chatId) {
  setStatus('ফাইলের তালিকা sync করছি…');
  syncFromChannel(true)
    .then(() => { setStatus(''); render(); checkInterruptedQueue(); })
    .catch((e) => setStatus(e.message, true));
}
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'td-sync-queue' && uploadQueue.some(j => j.state === 'waiting'))
      runQueue();
  });
}
