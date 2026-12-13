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
const LS_INDEX_CACHE = 'td_index_cache_v1';
const LS_DIAG = 'td_diag_v1';
const LS_THUMB_CACHE = 'td_thumb_cache_v1'; // fileId -> {path, at} for thumbnails
const APP_VERSION = '2.7';
const APP_VERSION_CODE = 9; // must match AndroidManifest versionCode
/* v2.7: in-app update for the Android APK. version.json + the APK
   (as base64 text, TelegramDrive.apk.b64) live on GitHub Pages — the
   connector that publishes this repo can only push text files and
   cannot create GitHub releases, so base64 text is the hosting path.
   The app checks on open; tapping Update downloads natively and opens
   Android's installer (one Install tap — silent update is impossible
   for sideloaded apps). iOS PWA keeps the service-worker banner. */
const UPDATE_JSON_URL =
  'https://mojahidrobi21-ctrl.github.io/telegram-drive/version.json';
const MAX_UPLOAD = 50 * 1024 * 1024;      // Telegram Bot API sendDocument limit
const MAX_DOWNLOAD = 20 * 1024 * 1024;    // Telegram Bot API getFile limit
/* Big files are split into parts. Part size must stay under the 20MB
   getFile download limit (not just the 50MB upload limit), otherwise
   parts could never be downloaded back through the bot. 19MB parts
   keep a 2GB video (~108 parts) fully downloadable and reassemblable. */
const PART_SIZE = 19 * 1024 * 1024;
/* v2.5: chunk anything above 19MB. Before, the threshold was 45MB, so a
   33MB video was uploaded as ONE message — and since Bot API getFile
   caps downloads at 20MB, such a file could never be downloaded or
   previewed through the bot again. Now every file >19MB is split into
   19MB parts, so every future file is fully downloadable/reassemblable. */
const CHUNK_THRESHOLD = PART_SIZE; // above this, always chunk
/* v2.6: uploads run in parallel (up to 3 sendDocument calls at once)
   instead of one-at-a-time with a fixed 1.2s pause between every file
   and part — that pause alone cost ~1.2s per photo. The limiter below
   backs off automatically if Telegram answers 429. Index writes/pins
   keep their own pacing (they are what triggered 429s originally). */
const MAX_PARALLEL_UPLOADS = 3;
const LS_QUEUE = 'td_queue_v2';           // persisted upload queue metadata
const LS_PARTS = 'td_parts_v2';           // persisted uploaded-parts progress
const INDEX_NAME = 'telegram-drive-index.json';
const BUILTIN = [
  { id: 'photos', name: 'Photos', cls: 'photos', icon: '🖼' },
  { id: 'videos', name: 'Videos', cls: 'videos', icon: '▶' },
  { id: 'music', name: 'Music', cls: 'music', icon: '♪' },
  { id: 'documents', name: 'Documents', cls: 'documents', icon: '▤' },
];

let settings = { token:'', chatId:'', chatTitle:'', botUsername:'', chatType:'',
  ...loadJSON(LS_SETTINGS, {}) };
let index = loadCachedIndex();  // last known index, rendered instantly
let syncState = 'idle';         // idle | syncing | ok | error
let syncError = '';
let diag = loadJSON(LS_DIAG, {}); // last sync diagnostic (never contains token)
function saveDiag(patch) {
  diag = { ...diag, ...patch, version: APP_VERSION, at: Date.now() };
  try { localStorage.setItem(LS_DIAG, JSON.stringify(diag)); } catch {}
}
/* Real error details for diagnostics: which step failed + the raw
   browser/Telegram error, token always scrubbed. Before v2.3 every
   index-download failure was mislabelled "internet খুব ধীর". */
function cleanErrText(x) {
  let t = String(x || '');
  if (settings.token) t = t.split(settings.token).join('***');
  return t.slice(0, 240);
}
function stepError(step, err, bnMessage) {
  const e = new Error(bnMessage);
  e.step = step;
  e.rawName = (err && err.name) || '';
  e.rawMessage = cleanErrText((err && err.message) || err);
  return e;
}
function diagFromError(e) {
  return { lastError: e ? e.message : '', lastStep: (e && e.step) || '',
    lastRawError: e ? cleanErrText(((e.rawName ? e.rawName + ': ' : '') + (e.rawMessage || ''))) : '' };
}
const STEP_LABEL = { getChat: 'channel খোঁজা (getChat)', getFile: 'sync file-এর ঠিকানা নেওয়া (getFile)',
  download: 'sync file নামানো (download)', parse: 'sync file পড়া (parse)',
  'text-chunks': 'backup তালিকা পড়া (text-chunks)', getUpdates: 'channel-এর সাম্প্রতিক post খোঁজা (getUpdates)',
  getMe: 'bot check (getMe)' };
function isStandalone() {
  return !!(window.navigator.standalone ||
    (window.matchMedia && matchMedia('(display-mode: standalone)').matches) ||
    nativeBridge());
}
let lastSyncAt = 0;
let indexMsgId = Number(localStorage.getItem(LS_INDEX_MSG) || 0) || null;
let view = 'home';              // home | folders | fav | settings
let currentFolder = null;       // folder id filter on home
let searchText = '';
let busy = false;

/* Upload queue: up to MAX_PARALLEL_UPLOADS sendDocument calls run at
   once — across different files and across parts of one chunked file —
   capped by the adaptive limiter below. A job holds the File object
   (memory only); its metadata + uploaded parts persist in localStorage
   so an interrupted upload resumes when the same file is picked again. */
let uploadQueue = [];           // {id,file,dest,state,progress,partsDone,totalParts,error,startedAt,bytesSent,rateBps}
let queueRunning = false;
let indexFlushing = false;      // an index push is in flight (batched)
let indexFlushPromise = null;   // serializes index pushes
let lastQueueUiAt = 0;          // throttle queue UI repaints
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
function normalizeIndex(data) {
  if (!data || !Array.isArray(data.files) || !Array.isArray(data.folders)) return null;
  data.deletedIds = Array.isArray(data.deletedIds) ? data.deletedIds : [];
  data.backupMsgIds = Array.isArray(data.backupMsgIds) ? data.backupMsgIds : [];
  for (const b of BUILTIN)
    if (!data.folders.some(f => f.id === b.id)) data.folders.push({ id: b.id, name: b.name, builtin: true });
  return data;
}
/* The index is cached on-device (per channel) so the drive renders
   instantly on open and never flashes "0 files" while syncing. */
function loadCachedIndex() {
  const c = loadJSON(LS_INDEX_CACHE, null);
  if (c && String(c.chatId || '') === String(settings.chatId || '')) {
    const idx = normalizeIndex(c.index);
    if (idx) return idx;
  }
  return freshIndex();
}
function cacheIndex() {
  try { localStorage.setItem(LS_INDEX_CACHE,
    JSON.stringify({ chatId: String(settings.chatId || ''), savedAt: Date.now(), index })); } catch {}
}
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
/* Deep link to a message in the private channel, for the Telegram app.
   Channel ids look like -1001234567890; t.me/c/ wants the part after
   the -100 prefix. Returns null if the id format is unexpected. */
function channelMessageUrl(messageId, chatId) {
  const m = String(chatId ?? settings.chatId ?? '').trim().match(/^-100(\d+)$/);
  if (!m || !messageId) return null;
  return `https://t.me/c/${m[1]}/${messageId}`;
}
/* How a file can be downloaded on this platform — pure, unit-testable.
   Android APK (native bridge): everything downloads natively to
   Downloads/TelegramDrive/, chunked parts reassembled by native code.
   iOS/browser PWA: JS fetch of the /file/ URL is CORS-blocked, so a
   single <=20MB file opens via its direct URL (share/save from there),
   and chunked or >20MB-single files deep-link into the Telegram app at
   the exact channel message. A single >20MB file (uploaded before
   v2.5) can never come through the Bot API — deep link only. */
function downloadPlan(f, isNative) {
  if (f.chunked && f.parts && f.parts.length)
    return isNative ? 'native-parts' : 'telegram-parts';
  if (f.size > MAX_DOWNLOAD) return 'telegram-single';
  return isNative ? 'native-single' : 'file-url';
}
function fmtEta(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `আর প্রায় ${Math.ceil(sec)} সেকেন্ড`;
  if (sec < 3600) return `আর প্রায় ${Math.ceil(sec / 60)} মিনিট`;
  return `আর প্রায় ${(sec / 3600).toFixed(1)} ঘণ্টা`;
}
function fmtSpeed(bps) {
  if (!bps || !isFinite(bps) || bps <= 0) return '';
  if (bps < 1024) return Math.round(bps) + ' B/s';
  if (bps < 1048576) return (bps / 1024).toFixed(bps < 10240 ? 1 : 0) + ' KB/s';
  return (bps / 1048576).toFixed(2) + ' MB/s';
}
/* Adaptive upload limiter: at most `max` sendDocument calls in flight.
   A Telegram 429 lowers the limit (3→2→1) and pauses new starts for
   retry_after; every 5 clean successes raise it back by one, up to max.
   Pure logic (sleep injected) so it can be simulated in tests. */
function makeUploadLimiter(max, sleepFn) {
  let limit = max, active = 0, waitUntil = 0, successes = 0;
  const waiters = [];
  const wake = () => { while (waiters.length) waiters.shift()(); };
  return {
    get limit() { return limit; },
    get active() { return active; },
    async acquire() {
      for (;;) {
        const wait = waitUntil - Date.now();
        if (wait > 0) { await sleepFn(Math.min(wait, 1000)); continue; }
        if (active < limit) { active++; return; }
        await new Promise(r => waiters.push(r));
      }
    },
    release() { active = Math.max(0, active - 1); wake(); },
    onRateLimit(retryAfterMs) {
      limit = Math.max(1, limit - 1);
      successes = 0;
      waitUntil = Math.max(waitUntil, Date.now() + Math.max(0, retryAfterMs || 0));
    },
    onSuccess() {
      successes++;
      if (successes >= 5 && limit < max) { limit++; successes = 0; wake(); }
    },
  };
}
const uploadLimiter = makeUploadLimiter(MAX_PARALLEL_UPLOADS, sleep);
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
    throw stepError(method, e, e.name === 'AbortError'
      ? 'Internet খুব ধীর, সময় শেষ হয়ে গেছে। আবার চেষ্টা করুন।'
      : 'Telegram-এর সাথে যোগাযোগ হয়নি। Internet দেখে আবার চেষ্টা করুন।');
  } finally { clearTimeout(timer); }
  const data = await res.json().catch(() => null);
  if (!data || !data.ok) {
    const e = tgError(data, res.status);
    e.step = method;
    e.rawMessage = cleanErrText((data && data.description) || ('HTTP ' + res.status));
    throw e;
  }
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
/* Returns {state:'found', index, msgId} when the pinned index was read,
   {state:'none'} only when getChat succeeded and there is definitely no
   Drive index pinned. Any read/network failure THROWS — callers must
   never treat a failed read as "empty drive" (that clobbered data). */
/* Download the index document text. Safari (iOS home-screen app) can
   fail this fetch even when Bot API methods work, so try three
   mechanics in turn: fetch no-store, fetch default cache, then XHR.
   Never a third-party proxy — the URL contains the bot token. */
async function downloadTextOnce(url, mode) {
  if (mode === 2) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.responseType = 'text';
      xhr.timeout = 120000;
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.responseText);
        else reject(stepError('download', new Error('HTTP ' + xhr.status),
          'Sync file নামানো যাচ্ছে না (HTTP ' + xhr.status + ')। আবার চেষ্টা করুন।'));
      };
      xhr.onerror = () => reject(stepError('download', new Error('XHR error'),
        'Sync file নামানো যায়নি (download আটকে গেছে)। আবার চেষ্টা করুন।'));
      xhr.ontimeout = () => reject(stepError('download', new Error('XHR timeout'),
        'Sync file নামাতে সময় শেষ হয়ে গেছে। Internet দেখে আবার চেষ্টা করুন।'));
      xhr.send();
    });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  let res;
  try {
    res = await fetch(url, mode === 0
      ? { signal: ctrl.signal, cache: 'no-store' }
      : { signal: ctrl.signal });
  } catch (e) {
    throw stepError('download', e, e.name === 'AbortError'
      ? 'Sync file নামাতে সময় শেষ হয়ে গেছে। Internet দেখে আবার চেষ্টা করুন।'
      : 'Sync file নামানো যায়নি (download আটকে গেছে)। আবার চেষ্টা করুন।');
  } finally { clearTimeout(timer); }
  if (!res.ok)
    throw stepError('download', new Error('HTTP ' + res.status),
      'Sync file নামানো যাচ্ছে না (HTTP ' + res.status + ')। আবার চেষ্টা করুন।');
  try { return await res.text(); }
  catch (e) {
    throw stepError('download', e,
      'Sync file নামানো যায়নি (download মাঝপথে থেমে গেছে)। আবার চেষ্টা করুন।');
  }
}
async function downloadIndexDoc(fileId) {
  let lastErr = null;
  const attemptErrors = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const f = await tg('getFile', { file_id: fileId }, 90000);
      const url = `https://api.telegram.org/file/bot${settings.token}/${f.file_path}`;
      const text = await downloadTextOnce(url, attempt);
      let data = null;
      try { data = JSON.parse(text); } catch (e) {
        throw stepError('parse', e, 'Sync file-টা পড়া যাচ্ছে না। আবার চেষ্টা করুন।');
      }
      const idx = normalizeIndex(data);
      if (!idx)
        throw stepError('parse', new Error('index shape invalid'),
          'Sync file-টা পড়া যাচ্ছে না। আবার চেষ্টা করুন।');
      return idx;
    } catch (e) {
      lastErr = e;
      attemptErrors.push(['fetch', 'fetch', 'XHR'][attempt] + ': ' +
        cleanErrText(((e.rawName ? e.rawName + ' ' : '') + (e.rawMessage || e.message))));
      saveDiag({ downloadAttempt: attempt + 1, ...diagFromError(e) });
      if (attempt < 2) await sleep(1500);
    }
  }
  if (lastErr) lastErr.rawMessage = attemptErrors.join(' | ');
  throw lastErr;
}
/* ---- Text-chunk index fallback ----
   The pinned index DOCUMENT stays the primary transport (old apps keep
   working). But some browser/WebView contexts cannot fetch the
   /file/ download, so v2.2 also stores the same index as base64 text
   chunks in channel messages; their ids ride in the pinned document's
   caption as a small manifest: TDIDX2 <updatedAt> <hash> <id,id,...>.
   Reading chunks uses only Bot API methods (forwardMessage), which
   work from any origin. Writing reuses/edits the same chunk messages. */
function idxHash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
function b64encodeUtf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192)
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin);
}
function b64decodeUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function parseIndexManifest(caption) {
  const m = String(caption || '').match(/TDIDX2\s+(\d+)\s+(\S+)\s+([0-9,]+)/);
  if (!m) return null;
  return { updatedAt: Number(m[1]), hash: m[2],
    chunkIds: m[3].split(',').map(Number).filter(Boolean) };
}
async function readIndexTextChunks(manifest) {
  const parts = [];
  for (const cid of manifest.chunkIds) {
    const fwd = await tg('forwardMessage',
      { chat_id: settings.chatId, from_chat_id: settings.chatId, message_id: cid }, 60000, () => {});
    const text = fwd.text || '';
    tg('deleteMessage', { chat_id: settings.chatId, message_id: fwd.message_id }, 30000, () => {}).catch(() => {});
    const nl = text.indexOf('\n');
    if (!text.startsWith('TDIDX1') || nl < 0) throw stepError('text-chunks', new Error('chunk header missing'), 'Sync-এর backup অংশ পড়া যায়নি।');
    parts.push(text.slice(nl + 1));
    await sleep(400);
  }
  const json = b64decodeUtf8(parts.join(''));
  if (idxHash(json) !== manifest.hash) throw stepError('text-chunks', new Error('chunk hash mismatch'), 'Sync-এর backup অংশ মিলছে না।');
  let idx = null;
  try { idx = normalizeIndex(JSON.parse(json)); } catch (e) {
    throw stepError('text-chunks', e, 'Sync-এর backup অংশ পড়া যায়নি।');
  }
  if (!idx) throw stepError('text-chunks', new Error('chunk index invalid'), 'Sync-এর backup অংশ পড়া যায়নি।');
  return idx;
}
/* Write/refresh text chunks for `json`; returns manifest string or null.
   Best-effort: failure never blocks the document index write. */
async function writeIndexTextChunks(json, oldManifest) {
  try {
    const b64 = b64encodeUtf8(json);
    const CH = 3000;
    const chunks = [];
    for (let i = 0; i < b64.length; i += CH) chunks.push(b64.slice(i, i + CH));
    if (chunks.length > 80) return null; // huge index: document only
    const oldIds = (oldManifest && oldManifest.chunkIds) || [];
    const ids = [];
    for (let i = 0; i < chunks.length; i++) {
      const text = `TDIDX1 ${i + 1}/${chunks.length}\n${chunks[i]}`;
      if (oldIds[i]) {
        try {
          await tg('editMessageText', { chat_id: settings.chatId, message_id: oldIds[i], text }, 60000, () => {});
          ids.push(oldIds[i]); await sleep(400); continue;
        } catch (e) { if (/not modified/i.test(e.message)) { ids.push(oldIds[i]); continue; } }
      }
      const msg = await tg('sendMessage', { chat_id: settings.chatId, text, disable_notification: true }, 60000, () => {});
      ids.push(msg.message_id);
      await sleep(600);
    }
    for (const extra of oldIds.slice(chunks.length))
      tg('deleteMessage', { chat_id: settings.chatId, message_id: extra }, 30000, () => {}).catch(() => {});
    return { updatedAt: index.updatedAt, hash: idxHash(json), chunkIds: ids };
  } catch { return null; }
}
async function fetchRemoteIndex() {
  const chat = await tg('getChat', { chat_id: settings.chatId }, 90000);
  saveDiag({ chatTitle: chat.title || settings.chatTitle || '', chatType: chat.type });
  const pinned = chat.pinned_message;
  const isIndexDoc = pinned && pinned.document &&
    (pinned.document.file_name === INDEX_NAME ||
     /telegram-drive-index/i.test(pinned.document.file_name || '') ||
     /Telegram Drive sync file/.test(pinned.caption || ''));
  if (!isIndexDoc) {
    saveDiag({ pinnedFound: false });
    return { state: 'none', unknownPin: !!pinned, chatType: chat.type };
  }
  saveDiag({ pinnedFound: true });
  const manifest = parseIndexManifest(pinned.caption);
  let chunkErr = null;
  if (manifest) {
    // Text chunks are the PRIMARY read path when present: they use only
    // Bot API methods, so they work even where the /file/ download
    // fetch is blocked (iOS Safari home-screen app).
    try {
      const idx = await readIndexTextChunks(manifest);
      saveDiag({ indexVia: 'text-chunks', pinnedFiles: idx.files.length });
      return { state: 'found', index: idx, msgId: pinned.message_id, chatType: chat.type, manifest };
    } catch (e) { chunkErr = e; saveDiag(diagFromError(e)); }
  }
  try {
    const idx = await downloadIndexDoc(pinned.document.file_id);
    saveDiag({ indexVia: 'document', pinnedFiles: idx.files.length });
    return { state: 'found', index: idx, msgId: pinned.message_id, chatType: chat.type, manifest };
  } catch (docErr) {
    // Tag it so sync can auto-heal via recovery scan instead of just
    // erroring (the v2.2 iOS screenshot: pinned found, download failed,
    // no manifest yet because no v2.2 device had written a new index).
    docErr.indexDownloadFailed = true;
    docErr.pinnedMsgId = pinned.message_id;
    docErr.manifest = manifest;
    if (chunkErr) docErr.rawMessage = cleanErrText(
      (docErr.rawMessage || '') + ' | chunks: ' + (chunkErr.rawMessage || chunkErr.message));
    saveDiag(diagFromError(docErr));
    throw docErr;
  }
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
  const backups = [...new Set([...(remote.backupMsgIds || []), ...(local.backupMsgIds || [])])].slice(-5);
  return { version: 1, updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0),
    folders: [...folders.values()], files: [...files.values()],
    deletedIds: [...deleted].slice(-500), backupMsgIds: backups };
}
/* Scan recent updates for Drive posts missing from the index and import
   them (files incl. complete chunked groups, links, notes). Returns how
   many entries were added. Bot API has no channel history and bots may
   not see their own posts, so this is a healing path, not a guarantee. */
async function scanUpdatesForDrivePosts() {
  const updates = await tg('getUpdates', { limit: 100, timeout: 0 }, 60000, () => {});
  const knownMsg = new Set();
  for (const f of index.files) {
    if (f.messageId) knownMsg.add(f.messageId);
    for (const p of (f.parts || [])) if (p.messageId) knownMsg.add(p.messageId);
  }
  const partGroups = new Map();
  let added = 0;
  const folderByName = (name) => {
    let folder = index.folders.find(f => f.name === name);
    if (!folder) {
      folder = { id: uid(), name: name || 'Documents', builtin: false };
      index.folders.push(folder);
    }
    return folder;
  };
  for (const u of updates) {
    const m = u.channel_post || u.message;
    if (!m || String(m.chat.id) !== String(settings.chatId)) continue;
    if (knownMsg.has(m.message_id)) continue;
    const date = (m.date || 0) * 1000 || Date.now();
    const text = m.text || '';
    if (text.startsWith('🔗 ') || text.startsWith('📝 ')) {
      const lines = text.split('\n');
      const folder = folderByName(lines[0].replace(/^[🔗📝]\s*/, '').trim());
      const isLink = text.startsWith('🔗 ');
      index.files.push({ id: uid(), kind: isLink ? 'link' : 'note',
        name: (lines[1] || (isLink ? 'Link' : 'Note')).trim(), folderId: folder.id,
        url: isLink ? (lines[2] || '').trim() : '',
        text: isLink ? '' : lines.slice(2).join('\n').trim(),
        size: 0, mime: '', date, fileId: '', messageId: m.message_id,
        fav: false, chunked: false });
      added++;
      continue;
    }
    const cap = m.caption || '';
    if (!cap.startsWith('📁')) continue;
    const doc = m.document || (m.photo ? m.photo[m.photo.length - 1] : null) || m.video || m.audio;
    if (!doc || doc.file_name === INDEX_NAME) continue;
    const lines = cap.split('\n').map(x => x.trim());
    const folder = folderByName(lines[0].replace(/^📁\s*/, ''));
    const fileName = lines[1] || doc.file_name || 'ফাইল';
    const partMatch = (lines[2] || '').match(/Part (\d+)\/(\d+)\s*•\s*(\S+)/);
    if (partMatch) {
      const key = partMatch[3];
      if (!partGroups.has(key)) partGroups.set(key,
        { name: fileName, folderId: folder.id, total: Number(partMatch[2]), parts: [], date,
          thumbFileId: (doc.thumbnail && doc.thumbnail.file_id) || '' });
      partGroups.get(key).parts.push({ i: Number(partMatch[1]) - 1,
        fileId: doc.file_id, messageId: m.message_id, size: doc.file_size || 0 });
    } else {
      index.files.push({ id: uid(), name: fileName, folderId: folder.id,
        size: doc.file_size || 0, mime: doc.mime_type || '', date,
        fileId: doc.file_id, messageId: m.message_id, fav: false, chunked: false,
        thumbFileId: (doc.thumbnail && doc.thumbnail.file_id) || undefined });
      added++;
    }
  }
  for (const g of partGroups.values()) {
    if (g.parts.length !== g.total) continue; // incomplete — skip
    g.parts.sort((a, b) => a.i - b.i);
    index.files.push({ id: uid(), name: g.name, folderId: g.folderId,
      size: g.parts.reduce((sum, p) => sum + p.size, 0), mime: '',
      date: g.date, fileId: g.parts[0].fileId,
      messageId: g.parts[0].messageId, fav: false, chunked: true, parts: g.parts,
      thumbFileId: g.thumbFileId || undefined });
    added++;
  }
  return added;
}
async function ensureBotUsername() {
  if (settings.botUsername) return;
  try {
    const me = await tg('getMe', {}, 60000, () => {});
    if (me.username) {
      settings.botUsername = me.username;
      localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
      saveDiag({ botUsername: me.username });
    }
  } catch { /* diagnostics only — never block sync */ }
}
/* Auto-sync on open + on connect, with backoff for slow connections.
   Same bot + same channel on any device => previous data comes back. */
async function syncFromChannel(silent) {
  if (!settings.token || !settings.chatId) return;
  syncState = 'syncing'; syncError = ''; render();
  ensureBotUsername();
  let lastErr = null;
  let healTried = false;
  for (const wait of [0, 2000, 5000, 12000]) {
    if (wait) await sleep(wait);
    try {
      const remote = await fetchRemoteIndex();
      if (remote.state === 'found') {
        index = mergeIndex(index, remote.index);   // empty local adopts pinned wholesale
        indexMsgId = remote.msgId;
        localStorage.setItem(LS_INDEX_MSG, String(indexMsgId));
      } else if (index.files.length) {
        // Local/cache has files but no pinned index (unpinned/deleted):
        // restore the pin from what we have instead of showing empty.
        await pushIndex();
      }
      cacheIndex();
      syncState = 'ok'; lastSyncAt = Date.now();
      saveDiag({ syncOk: true, fileCount: index.files.length, lastError: '', lastStep: '', lastRawError: '' });
      render();
      if (!silent) toast(remote.state === 'found'
        ? 'সব device-এর ফাইল sync হয়ে গেছে ✓'
        : 'এখনো কোনো sync file নেই — প্রথম upload-এর পর তৈরি হবে।');
      return;
    } catch (e) {
      lastErr = e;
      saveDiag({ syncOk: false, ...diagFromError(e), fileCount: index.files.length });
      if (e.indexDownloadFailed && !healTried) {
        // Pinned index exists but its document won't download on this
        // device (iOS screenshot case) and there is no text-chunk
        // manifest yet. Don't just error: auto-heal by scanning recent
        // channel posts, and if entries come back, write a fresh index
        // (document + text chunks + manifest) so every device heals.
        // The old pinned index message is kept as a backup, never lost.
        healTried = true;
        try {
          setStatus('তালিকা নামানো যায়নি — channel থেকে আগের ফাইল খুঁজছি…');
          const recovered = await scanUpdatesForDrivePosts();
          /* Healing write (v2.4): the /file/ download also fails in the
             Android WebView, so the device that HAS the complete local
             index (e.g. Android, 14 files) could never write text chunks
             for iOS — a permanent deadlock. If local state is non-empty
             it is trustworthy enough to heal from: write a fresh index
             (document + text chunks + manifest) from local state. The
             unreadable pinned index message is kept as a recorded
             backup, never deleted, so even if local were a subset
             (another device added files since), nothing is destroyed.
             Only an EMPTY local state must never write (clobber). */
          if (recovered > 0 || index.files.length > 0) {
            indexMsgId = e.pinnedMsgId || indexMsgId;
            if (indexMsgId) localStorage.setItem(LS_INDEX_MSG, String(indexMsgId));
            await pushIndex({ skipRemoteRead: true, oldIndexMsgId: e.pinnedMsgId,
              manifest: e.manifest || null });
            cacheIndex();
            syncState = 'ok'; lastSyncAt = Date.now();
            saveDiag({ syncOk: true,
              indexVia: recovered > 0 ? 'recovery-scan' : 'healing-write', recovered,
              fileCount: index.files.length, lastError: '', lastStep: '', lastRawError: '' });
            render();
            toast(recovered > 0
              ? `✅ আগের ${recovered}টা ফাইল ফিরে এসেছে। এখন মোট ${index.files.length} ফাইল।`
              : `✅ তালিকা ঠিক করে দেওয়া হয়েছে — এখন মোট ${index.files.length} ফাইল সব device-এ দেখা যাবে।`, 6000);
            return;
          }
          lastErr = stepError(e.step || 'download', new Error(e.rawMessage || e.message),
            'তালিকা নামানো যায়নি, আর channel-এর সাম্প্রতিক post থেকেও আগের ফাইল পাওয়া যায়নি। ' +
            'ফাইলগুলো channel-এই আছে। যে device-এ ফাইলগুলো দেখা যাচ্ছে, সেই device-এ ' +
            'একবার app খুললেই তালিকা ঠিক হয়ে যাবে, অথবা Settings-এর "আগের ফাইল ফিরিয়ে আনুন" চাপুন।');
          lastErr.indexDownloadFailed = true;
          break; // download mechanics already retried — don't loop 4x
        } catch (healErr) {
          lastErr = healErr.indexDownloadFailed ? healErr : stepError(
            healErr.step || 'getUpdates', healErr,
            'তালিকা নামানো যায়নি, আগের ফাইল খোঁজাও হয়নি। Internet দেখে আবার sync চাপুন।');
          break;
        }
      }
      if (e.indexDownloadFailed) break;
    }
  }
  syncState = 'error'; syncError = lastErr ? lastErr.message : '';
  saveDiag({ syncOk: false, ...diagFromError(lastErr), fileCount: index.files.length });
  render();
  throw lastErr || new Error('Sync হয়নি। আবার চেষ্টা করুন।');
}
/* Re-read, merge, then send + pin the new index. Old index messages are
   kept as backups (unpinned, not deleted). If the pinned index cannot
   be READ and local state is empty, the write is aborted — never
   clobber what we couldn't read. But if local state is non-empty and
   only the pinned DOCUMENT download failed (no CORS on /file/ in
   Android WebView / iOS Safari), aborting forever deadlocks sync:
   the device holding the complete index could never create the text
   chunks other devices need. So then we heal: merge anything the
   recent-post scan finds, write a fresh index + text chunks +
   manifest from local state, and keep the unreadable pinned message
   as a recorded backup (never deleted) — even if local were a subset,
   nothing is destroyed. Returns {healed:true} on a healing write. */
async function pushIndex(opts = {}) {
  let remote = { state: 'none', manifest: opts.manifest || null };
  let healed = false;
  if (!opts.skipRemoteRead) {
    try { remote = await fetchRemoteIndex(); }
    catch (e) {
      if (!(e.indexDownloadFailed && index.files.length > 0)) {
        throw new Error('আগের তালিকা পড়া যায়নি বলে save বন্ধ রাখা হয়েছে, ' +
          'যাতে আগের ফাইল হারিয়ে না যায়। Internet দেখে ⟳ sync চাপুন। (' + e.message + ')');
      }
      // Healing write from trustworthy local state (see above).
      healed = true;
      remote = { state: 'healing', manifest: e.manifest || null };
      indexMsgId = e.pinnedMsgId || indexMsgId;
      try { await scanUpdatesForDrivePosts(); }
      catch (scanErr) { saveDiag(diagFromError(scanErr)); }
    }
  } else if (opts.oldIndexMsgId) {
    // Healing write after recovery scan: the unreadable pinned index
    // message becomes a recorded backup (kept, unpinned), never deleted.
    indexMsgId = opts.oldIndexMsgId;
  }
  if (remote.state === 'found') {
    const merged = mergeIndex(index, remote.index);
    const deleted = new Set(merged.deletedIds || []);
    const lost = remote.index.files.filter(f => !deleted.has(f.id) &&
      !merged.files.some(m => m.id === f.id));
    if (lost.length) throw new Error('তালিকা মেলাতে সমস্যা হয়েছে, save বন্ধ রাখা হয়েছে। ⟳ sync চাপুন।');
    index = merged;
    indexMsgId = remote.msgId;
  }
  // Record the previous index message as a backup inside the new index
  // (computed before sending, so one write carries it — no extra calls).
  const oldId = indexMsgId;
  const allBackups = [...new Set([...(index.backupMsgIds || []),
    ...(oldId ? [oldId] : [])])];
  const droppedBackups = allBackups.slice(0, Math.max(0, allBackups.length - 5));
  index.backupMsgIds = allBackups.slice(-5);
  index.updatedAt = Date.now();
  const json = JSON.stringify(index);
  const manifest = await writeIndexTextChunks(json, remote.manifest || null);
  const caption = '📁 Telegram Drive sync file — এটা delete করবেন না, এতেই সব folder-এর তালিকা থাকে।' +
    (manifest ? `\nTDIDX2 ${manifest.updatedAt} ${manifest.hash} ${manifest.chunkIds.join(',')}` : '');
  const blob = new Blob([json], { type: 'application/json' });
  const msg = await tgUpload('sendDocument',
    { chat_id: settings.chatId, caption },
    'document', blob, INDEX_NAME, null,
    (s) => { if (s > 0) setStatus(`Telegram একটু অপেক্ষা করতে বলছে… ${s} সেকেন্ড (sync file)`); });
  indexMsgId = msg.message_id;
  localStorage.setItem(LS_INDEX_MSG, String(indexMsgId));
  cacheIndex();
  try { await tg('pinChatMessage', { chat_id: settings.chatId, message_id: indexMsgId, disable_notification: true }); }
  catch { toast('সতর্কতা: sync file pin করা যায়নি। Bot-কে admin করে pin permission দিন, নাহলে অন্য device-এ ফাইল দেখা যাবে না।', 6000); }
  if (oldId && oldId !== indexMsgId)
    tg('unpinChatMessage', { chat_id: settings.chatId, message_id: oldId }, 30000, () => {}).catch(() => {});
  for (const bid of droppedBackups)
    tg('deleteMessage', { chat_id: settings.chatId, message_id: bid }, 30000, () => {}).catch(() => {});
  if (healed) saveDiag({ syncOk: true, indexVia: 'healing-write',
    fileCount: index.files.length, lastError: '', lastStep: '', lastRawError: '' });
  return { healed };
}
/* Recovery: re-read pinned + backup index messages (via forward, since
   Bot API cannot fetch a message by id), merge everything, then scan
   recent updates for Drive file posts missing from the index.
   Honest limit: Bot API has no channel history, so very old posts
   that were never in any index cannot be found automatically. */
async function recoverFiles() {
  if (!settings.token || !settings.chatId)
    return setStatus('আগে Settings-এ bot token বসিয়ে channel connect করুন।', true);
  setStatus('আগের ফাইল খুঁজছি… একটু অপেক্ষা করুন।');
  ensureBotUsername();
  const before = index.files.length;
  let remoteFailed = null;
  try {
    let remote = null;
    try {
      remote = await fetchRemoteIndex();
    } catch (e) {
      if (!e.indexDownloadFailed) throw e;
      remoteFailed = e; // pinned document won't download — scan still can heal
    }
    if (remote && remote.state === 'found') {
      index = mergeIndex(index, remote.index);
      indexMsgId = remote.msgId;
      localStorage.setItem(LS_INDEX_MSG, String(indexMsgId));
    }
    const backupIds = [...new Set([...(index.backupMsgIds || []),
      Number(localStorage.getItem(LS_INDEX_MSG) || 0)])]
      .filter(id => id && id !== indexMsgId);
    for (const bid of backupIds) {
      try {
        const fwd = await tg('forwardMessage',
          { chat_id: settings.chatId, from_chat_id: settings.chatId, message_id: bid }, 60000, () => {});
        if (fwd.document && fwd.document.file_name === INDEX_NAME) {
          const idx = await downloadIndexDoc(fwd.document.file_id);
          index = mergeIndex(index, idx);
        }
        await tg('deleteMessage', { chat_id: settings.chatId, message_id: fwd.message_id }, 30000, () => {}).catch(() => {});
      } catch { /* backup gone or unreadable — keep going */ }
      await sleep(600);
    }
    try { await scanUpdatesForDrivePosts(); }
    catch (e) { saveDiag(diagFromError(e)); }
    cacheIndex(); render();
    const recovered = index.files.length - before;
    if (index.files.length) {
      if (remoteFailed) {
        indexMsgId = remoteFailed.pinnedMsgId || indexMsgId;
        await pushIndex({ skipRemoteRead: true,
          oldIndexMsgId: remoteFailed.pinnedMsgId, manifest: remoteFailed.manifest || null });
      } else {
        await pushIndex();
      }
    }
    cacheIndex(); render();
    if (remoteFailed && !index.files.length) {
      // Download blocked and nothing recovered: this is NOT a successful
      // sync — diagnostics must not say "শেষ sync: সফল" (v2.3 screenshot).
      syncState = 'error';
      syncError = 'তালিকা নামানো যায়নি, আগের ফাইলও ফিরে আসেনি। ফাইলগুলো channel-এই আছে। ' +
        'যে device-এ ফাইলগুলো দেখা যাচ্ছে, সেই device-এ একবার app খুললেই তালিকা ঠিক হয়ে যাবে।';
      saveDiag({ syncOk: false, ...diagFromError(remoteFailed),
        recovered, fileCount: 0 });
      render();
      setStatus('খোঁজা শেষ, কিন্তু আগের ফাইল ফিরে আসেনি — তালিকা নামানো আটকে গেছে। ' +
        'ফাইলগুলো channel-এই আছে। যে device-এ ফাইলগুলো দেখা যাচ্ছে, সেই device-এ ' +
        'একবার app খুলুন, তারপর এখানে আবার sync চাপুন।', true);
      return;
    }
    syncState = 'ok'; syncError = '';
    saveDiag({ syncOk: true,
      indexVia: remoteFailed ? (recovered > 0 ? 'recovery-scan' : 'healing-write') : (diag.indexVia || ''),
      recovered, fileCount: index.files.length, lastError: '', lastStep: '', lastRawError: '' });
    setStatus(recovered > 0
      ? `✅ ${recovered}টা ফাইল ফিরে এসেছে। এখন মোট ${index.files.length} ফাইল।`
      : `খোঁজা শেষ। এখন মোট ${index.files.length} ফাইল আছে। ` +
        'Bot channel-এর পুরনো ইতিহাস পড়তে পারে না, তাই তালিকার বাইরের খুব পুরনো ফাইল ' +
        'automatic ফিরে নাও আসতে পারে — ফাইলগুলো channel-এই আছে।');
  } catch (e) {
    saveDiag({ syncOk: false, ...diagFromError(e) });
    setStatus('ফিরিয়ে আনা যায়নি: ' + e.message, true);
  }
}

/* ---------------- Thumbnails ----------------
   Lists used to show only generic icons, so the user could not tell
   IMG_0153.jpeg from IMG_0154.jpeg. Photos now show the actual image:
   an <img> can display the Telegram /file/ URL cross-origin even
   though JS fetch of it is CORS-blocked. file_path results are cached
   per file_id in localStorage (paths only, never the token) so opening
   a 33-photo grid does not fire 33 getFile calls every time; a broken
   image invalidates the cache entry and re-fetches once. Loading is
   lazy via IntersectionObserver, max 3 getFile calls at once. */
function thumbFileIdFor(f) {
  if (!f || f.kind) return null;
  if (f.thumbFileId) return f.thumbFileId;
  // Photo uploaded as a document: the file itself is the image.
  // Chunked or >20MB single files cannot come through getFile.
  if (typeOf(f.mime, f.name) === 'photos' && !f.chunked && f.fileId &&
      (f.size || 0) <= MAX_DOWNLOAD) return f.fileId;
  return null; // old videos without a stored thumbnail: play-icon tile
}
function loadThumbCache() { return loadJSON(LS_THUMB_CACHE, {}); }
function cachedThumbUrl(fileId) {
  const c = loadThumbCache()[fileId];
  if (!c || !c.path || !settings.token) return null;
  if (Date.now() - (c.at || 0) > 6 * 3600 * 1000) return null; // paths expire
  return `https://api.telegram.org/file/bot${settings.token}/${c.path}`;
}
function saveThumbPath(fileId, path) {
  const cache = loadThumbCache();
  cache[fileId] = { path, at: Date.now() };
  const keys = Object.keys(cache);
  if (keys.length > 500) // prune oldest, keep storage sane
    keys.sort((a, b) => (cache[a].at || 0) - (cache[b].at || 0))
      .slice(0, keys.length - 500).forEach(k => delete cache[k]);
  try { localStorage.setItem(LS_THUMB_CACHE, JSON.stringify(cache)); } catch {}
}
function dropThumbPath(fileId) {
  const cache = loadThumbCache();
  delete cache[fileId];
  try { localStorage.setItem(LS_THUMB_CACHE, JSON.stringify(cache)); } catch {}
}
let thumbActive = 0;
const thumbWaiters = [];
const thumbPending = new Map();
async function fetchThumbUrl(fileId, force) {
  if (!force) {
    const hit = cachedThumbUrl(fileId);
    if (hit) return hit;
    if (thumbPending.has(fileId)) return thumbPending.get(fileId);
  }
  const job = (async () => {
    while (thumbActive >= 3) await new Promise(r => thumbWaiters.push(r));
    thumbActive++;
    try {
      const f = await tg('getFile', { file_id: fileId }, 60000, () => {});
      saveThumbPath(fileId, f.file_path);
      return `https://api.telegram.org/file/bot${settings.token}/${f.file_path}`;
    } finally {
      thumbActive--;
      const w = thumbWaiters.shift(); if (w) w();
      thumbPending.delete(fileId);
    }
  })();
  thumbPending.set(fileId, job);
  return job;
}
function thumbHtml(f, cls) {
  const m = folderMeta(f.folderId);
  const fileId = thumbFileIdFor(f);
  const icon = typeOf(f.mime, f.name) === 'videos' ? '▶' : m.icon;
  if (!fileId) return cls
    ? `<div class="thumb ${cls}"><span class="thumb-icon ${m.cls}">${icon}</span>${typeOf(f.mime, f.name) === 'videos' ? '<span class="play-badge">▶</span>' : ''}</div>`
    : `<div class="chip ${m.cls}">${icon}</div>`;
  const url = cachedThumbUrl(fileId);
  if (url) return `<div class="thumb ${cls || ''}"><img src="${esc(url)}" alt="" loading="lazy" decoding="async" data-thumb-img="${esc(fileId)}">${typeOf(f.mime, f.name) === 'videos' ? '<span class="play-badge">▶</span>' : ''}</div>`;
  return `<div class="thumb ${cls || ''}" data-thumb="${esc(fileId)}"><span class="thumb-icon ${m.cls}">${icon}</span>${typeOf(f.mime, f.name) === 'videos' ? '<span class="play-badge">▶</span>' : ''}</div>`;
}
function setThumbImg(box, fileId, url, retried) {
  const img = document.createElement('img');
  img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
  img.dataset.thumbImg = fileId;
  if (retried) img.dataset.thumbRetried = '1';
  img.onerror = () => handleThumbError(img);
  img.src = url;
  const icon = box.querySelector('.thumb-icon');
  if (icon) icon.remove();
  box.prepend(img);
}
async function handleThumbError(img) {
  // Expired file_path: drop the cache entry and re-getFile once.
  const fileId = img.dataset.thumbImg;
  if (!fileId || img.dataset.thumbRetried) { img.remove(); return; }
  dropThumbPath(fileId);
  try {
    const url = await fetchThumbUrl(fileId, true);
    const box = img.parentElement;
    img.remove();
    if (box) setThumbImg(box, fileId, url, true);
  } catch { img.remove(); }
}
let thumbObserver = null;
function hydrateThumbs(root) {
  root.querySelectorAll('img[data-thumb-img]').forEach(img => {
    img.onerror = () => handleThumbError(img);
  });
  const boxes = [...root.querySelectorAll('[data-thumb]')];
  if (!boxes.length) return;
  const load = async (box) => {
    const fileId = box.dataset.thumb;
    delete box.dataset.thumb;
    try { setThumbImg(box, fileId, await fetchThumbUrl(fileId)); }
    catch { /* keep the icon tile */ }
  };
  if (!('IntersectionObserver' in window)) { boxes.forEach(load); return; }
  if (!thumbObserver) {
    thumbObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        thumbObserver.unobserve(e.target);
        if (e.target.dataset.thumb) e.target._thumbLoad();
      }
    }, { rootMargin: '300px' });
  }
  boxes.forEach(box => { box._thumbLoad = () => load(box); thumbObserver.observe(box); });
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
    ${isLink || isNote ? `<div class="chip custom">${chip}</div>` : thumbHtml(f)}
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

  const syncBanner = syncState === 'syncing'
    ? `<div class="card" style="margin-bottom:12px"><b>⟳ Sync হচ্ছে…</b>
       <p>Telegram থেকে আপনার ফাইলের তালিকা আনা হচ্ছে। Internet ধীর হলে একটু সময় লাগতে পারে — অপেক্ষা করুন, ফাইল হারায়নি।</p></div>`
    : syncState === 'error'
    ? `<div class="card warn" style="margin-bottom:12px"><b>⚠ Sync হয়নি</b>
       <p>${esc(syncError)} ফাইলগুলো channel-এই আছে, শুধু তালিকাটা আসেনি।</p>
       <button class="btn" id="syncRetry">আবার sync করুন</button></div>`
    : '';
  const totalSize = index.files.reduce((s, f) => s + (f.size || 0), 0);
  const pct = Math.min(100, Math.round(index.files.length / 5)); // visual only
  let html = syncBanner;
  if (view === 'home' && !searchText) {
    html += `<div class="storage"><div class="ring" style="--pct:${pct}%"><i>${index.files.length}</i></div>
      <div><div class="st-t">Telegram Storage</div>
      <div class="st-s">${syncState === 'syncing' && !index.files.length
        ? 'Sync হচ্ছে… আগের ফাইল আনা হচ্ছে'
        : `${index.files.length} ফাইল • ${fmtSize(totalSize)} নিরাপদে saved`}<br>Android ও iOS — সব device-এ একই folder</div></div></div>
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
  const isGrid = view === 'home' && !searchText &&
    (currentFolder === 'photos' || currentFolder === 'videos');
  html += list.length
    ? (isGrid ? `<div class="photo-grid">${list.map(gridTile).join('')}</div>`
              : list.map(fileRow).join(''))
    : `<div class="empty">${syncState === 'syncing'
        ? '⟳ Sync হচ্ছে…<br>আপনার আগের ফাইলগুলো আনা হচ্ছে, একটু অপেক্ষা করুন।'
        : syncState === 'error'
        ? 'তালিকা আসেনি বলে ফাইল দেখা যাচ্ছে না।<br>ওপরের "আবার sync করুন" বাটনে tap করুন।'
        : settings.token && settings.chatId
        ? 'এখানে এখনো কোনো ফাইল নেই।<br>নিচের + বাটনে tap করে প্রথম ফাইল upload করুন।'
        : 'আগে Settings-এ গিয়ে bot token বসিয়ে<br>channel connect করুন।'}</div>`;
  v.innerHTML = html;
  v.querySelectorAll('[data-cat]').forEach(el => el.onclick = () => {
    currentFolder = currentFolder === el.dataset.cat ? null : el.dataset.cat; render();
  });
  const cc = $('#clearCat'); if (cc) cc.onclick = () => { currentFolder = null; render(); };
  const sr = $('#syncRetry'); if (sr) sr.onclick = () => syncFromChannel(false).catch(() => {});
  bindFileRows(v);
  hydrateThumbs(v);
}
function gridTile(f) {
  const m = folderMeta(f.folderId);
  return `<div class="tile">
    <div class="tile-media" data-open="${f.id}">${thumbHtml(f, 'tile-thumb')}</div>
    <button class="dots tile-dots" data-menu="${f.id}" aria-label="আরো">⋮</button>
    <div class="tile-name" data-open="${f.id}">${f.fav ? '★ ' : ''}${esc(f.name)}</div>
    <div class="tile-meta">${fmtSize(f.size)} • ${fmtDate(f.date)}</div>
  </div>`;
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
      ? `এই device/app-এ connect আছে ✓<br>Bot: <b>@${esc(settings.botUsername || '—')}</b> • ` +
        `Channel: <b>${esc(settings.chatTitle || settings.chatId)}</b>` +
        `${settings.chatType && settings.chatType !== 'channel' ? ' <b>(⚠ এটা channel না!)</b>' : ''}<br>` +
        'এই device থেকে upload করলে সব device-এই দেখা যাবে।'
      : '⚠ <b>এই device/app-এ এখনো connect করা হয়নি।</b> Safari-তে token বসালে home screen-এর ' +
        'app-এ সেটা থাকে না — যেই app ব্যবহার করবেন, সেখানেই একবার বসাতে হবে।'}</p>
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
    <h3>আগের ফাইল দেখা যাচ্ছে না?</h3>
    <p>একই bot আর একই channel connect করলেই আগের সব ফাইল automatic
    ফিরে আসার কথা। তবুও না এলে এই বাটনে tap করুন — channel-এর তালিকা
    আর backup থেকে ফাইলগুলো ফিরিয়ে আনা হবে।</p>
    <button class="btn" id="recoverBtn">↩ আগের ফাইল ফিরিয়ে আনুন</button>
  </div>
  <div class="card">
    <h3>Sync-এর খবর (সমস্যা হলে এইটা দেখান)</h3>
    <p style="line-height:1.9">
    App version: <b>v${APP_VERSION}</b> • ${isStandalone() ? 'Home screen app' : 'Browser tab'}<br>
    Token এই device-এ save আছে: <b>${settings.token ? 'হ্যাঁ ✓' : 'না ✗'}</b><br>
    Bot: <b>@${esc(settings.botUsername || diag.botUsername || 'জানা নেই')}</b><br>
    Channel: <b>${esc(settings.chatTitle || diag.chatTitle || 'জানা নেই')}</b>
      (${esc(settings.chatType || diag.chatType || '?')})<br>
    Pin করা sync file: <b>${diag.pinnedFound === true ? 'পাওয়া গেছে ✓'
      : diag.pinnedFound === false ? 'পাওয়া যায়নি ✗' : 'এখনো check হয়নি'}</b><br>
    এখন ফাইল: <b>${index.files.length}টা</b><br>
    শেষ sync: <b>${diag.syncOk === true && !diag.lastError ? 'সফল ✓' : diag.syncOk === false || diag.lastError ? 'হয়নি ✗' : 'এখনো হয়নি'}</b>
    ${diag.lastError ? `<br>সমস্যা: <b>${esc(diag.lastError)}</b>` : ''}
    ${diag.lastStep ? `<br>কোন ধাপে আটকেছে: <b>${esc(STEP_LABEL[diag.lastStep] || diag.lastStep)}</b>` : ''}
    ${diag.lastRawError ? `<br>আসল error: <b>${esc(diag.lastRawError)}</b>` : ''}</p>
    <button class="btn secondary" id="diagCopy">📋 এই খবর copy করুন</button>
    <button class="btn secondary" id="updateBtn">🔄 App update আছে কিনা দেখুন</button>
  </div>
  <div class="card">
    <h3>Theme</h3>
    <button class="btn secondary" id="themeToggle">◐ Dark / Light বদলান</button>
  </div>
  <div class="card warn">
    <h3>বড় ফাইল আর background upload</h3>
    <p><b>2GB বা তার বড় ভিডিওও upload করা যাবে।</b> Telegram bot একবারে 50MB-এর
    বেশি নেয় না, আর download-এর সময় 20MB-এর বড় ফাইল দিতে পারে না। তাই
    19MB-এর বড় ফাইল app নিজে ছোট ছোট অংশে ভাগ করে পাঠায়, আর
    download-এর সময় আবার জোড়া লাগিয়ে পুরো ফাইলটাই দেয়। Folder-এ ফাইলটা
    একটাই দেখাবে — অংশগুলো শুধু channel-এর ভেতরে থাকে।</p>
    <p><b>Upload-এর গতি:</b> app এখন একসাথে ৩টা পর্যন্ত ফাইল/অংশ পাঠায়,
    তাই আগের চেয়ে দ্রুত upload হবে, আর upload-এর সময় আসল গতিটা
    (MB/s) দেখাও যাবে। তবে গতি শেষ পর্যন্ত আপনার internet
    connection-এর ওপরেই নির্ভর করে — connection ধীর হলে app চাইলেও
    এর বেশি গতি পাওয়া যাবে না। ভালো Wi-Fi বা শক্ত mobile network-এ
    সবচেয়ে দ্রুত হবে।</p>
    <p><b>Download:</b> প্রতিটা ফাইলে tap করলেই Download বাটন পাবেন।
    Android app-এ সব ফাইল সরাসরি Downloads folder-এ নেমে আসবে।
    iPhone-এ ছোট ফাইল নতুন page-এ খুলবে (সেখান থেকে save করুন), আর
    বড় ফাইলের জন্য "Telegram app-এ খুলুন" বাটন ঠিক ফাইলটার জায়গায়
    নিয়ে যাবে।</p>
    <p><b>Android app:</b> upload শুরু করে app থেকে বের হয়ে গেলেও, screen বন্ধ
    করলেও upload চলতে থাকবে — ওপরে notification-এ progress দেখা যাবে।
    তবে app-টা recent থেকে swipe করে পুরোপুরি বন্ধ করলে upload থেমে যাবে;
    আবার app খুলে একই ফাইল বেছে নিলে যেখান থেকে থেমেছিল সেখান থেকেই শুরু হবে।</p>
    <p><b>iPhone:</b> Safari-র নিয়মে app বন্ধ করলে upload চলতে পারে না।
    বড় ফাইল upload-এর সময় app-টা খোলা রাখুন (screen জেগে থাকবে)।
    মাঝপথে থামলেও আবার একই ফাইল বেছে নিলে বাকি অংশ থেকেই শুরু হবে।</p>
    <p>Channel-এর pin করা sync file-টা delete করবেন না।</p>
  </div>
  <div class="card">
    <h3>About / Developer</h3>
    <p><b>Telegram Drive</b> v${APP_VERSION}<br>
    Developer: <b>Mujahid</b><br>
    Telegram: <a href="https://t.me/Mrobidrive_bot" target="_blank" rel="noopener">@Mrobidrive_bot</a><br>
    GitHub: <a href="https://github.com/mojahidrobi21-ctrl/telegram-drive" target="_blank" rel="noopener">mojahidrobi21-ctrl/telegram-drive</a></p>
    <p><b>App update:</b> নতুন version এলে app খুললেই ওপরে
    "নতুন version এসেছে" লেখা আসবে। ওটায় tap করলেই download হয়ে
    Install-এর পর্দা আসবে — শুধু <b>Install</b> চাপলেই হবে, আর
    chat থেকে APK নামাতে হবে না। Android-এর নিরাপত্তার জন্য ওই
    একবার Install চাপাটা লাগবেই; পুরোপুরি automatic update হয় না।</p>
    <p>আপনার সব ফাইল আপনার নিজের Telegram channel-এই থাকে —
    অন্য কোনো server-এ যায় না। একই bot দিয়ে Android বা iPhone,
    যেখান থেকেই connect করুন, আগের সব ফাইল একই folder-এ ফিরে আসবে।</p>
  </div>`;
  $('#themeToggle').onclick = toggleTheme;
  const dc = $('#diagCopy'); if (dc) dc.onclick = async () => {
    const text = ['Telegram Drive v' + APP_VERSION,
      'জায়গা: ' + (isStandalone() ? 'Home screen app' : 'Browser tab'),
      'Token save আছে: ' + (settings.token ? 'হ্যাঁ' : 'না'),
      'Bot: @' + (settings.botUsername || diag.botUsername || 'জানা নেই'),
      'Channel: ' + (settings.chatTitle || diag.chatTitle || 'জানা নেই') +
        ' (' + (settings.chatType || diag.chatType || '?') + ')',
      'Pin করা sync file: ' + (diag.pinnedFound === true ? 'পাওয়া গেছে'
        : diag.pinnedFound === false ? 'পাওয়া যায়নি' : 'check হয়নি'),
      'তালিকা এসেছে: ' + (diag.indexVia || '—'),
      'ফাইল: ' + index.files.length + 'টা',
      'শেষ sync: ' + (diag.syncOk === true && !diag.lastError ? 'সফল' : diag.syncOk === false || diag.lastError ? 'হয়নি' : 'হয়নি এখনো'),
      diag.lastError ? 'সমস্যা: ' + diag.lastError : '',
      diag.lastStep ? 'কোন ধাপে আটকেছে: ' + (STEP_LABEL[diag.lastStep] || diag.lastStep) : '',
      diag.lastRawError ? 'আসল error: ' + diag.lastRawError : ''].filter(Boolean).join('\n');
    try { await navigator.clipboard.writeText(text); toast('Copy হয়েছে — chat-এ paste করে পাঠান।'); }
    catch { toast(text, 9000); }
  };
  const ub = $('#updateBtn'); if (ub) ub.onclick = () => checkForUpdate(true);
  const rb = $('#recoverBtn'); if (rb) rb.onclick = recoverFiles;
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
      setStatus('কোনো channel পাওয়া যায়নি। Telegram শুধু শেষ ২৪ ঘণ্টার খবর রাখে — ' +
        'channel-এ এখনই নতুন করে "test" লিখে message পাঠান, তারপর আবার "Channel খুঁজুন" চাপুন।', true);
      return;
    }
    setStatus('');
    const typeLabel = (t) => t === 'channel' ? 'Channel ✓'
      : t === 'private' ? '⚠ এটা আপনার নিজের chat, channel না'
      : t === 'group' || t === 'supergroup' ? 'Group' : t;
    const sorted = [...chats.values()].sort((a, b) =>
      (b.type === 'channel') - (a.type === 'channel'));
    list.innerHTML = sorted.map(c =>
      `<button class="pick" data-chat="${c.id}" data-type="${esc(c.type)}" data-title="${esc(c.title || c.first_name || c.id)}">
        ✈ <span>${esc(c.title || c.first_name || c.id)}<small>${esc(typeLabel(c.type))} • ID: ${c.id}</small></span></button>`).join('');
    list.querySelectorAll('[data-chat]').forEach(el => el.onclick = () => {
      $('#chatIdInput').value = el.dataset.chat;
      settings.chatTitle = el.dataset.title;
      list.querySelectorAll('.pick').forEach(p => p.classList.remove('sel'));
      el.classList.add('sel');
      if (el.dataset.type === 'private')
        toast('সতর্কতা: এটা channel না, আপনার নিজের chat। ফাইল channel-এ রাখতে চাইলে channel-টা বেছে নিন, নাহলে আগের ফাইল দেখা যাবে না।', 7000);
      else toast('Channel বেছে নেওয়া হয়েছে — এখন Save করুন।');
    });
    // Steer a fresh device straight to the right channel.
    const channels = sorted.filter(c => c.type === 'channel');
    const target = channels.find(c => /mrdrive storage/i.test(c.title || '')) ||
      (channels.length === 1 ? channels[0] : null);
    if (target) {
      const el = list.querySelector(`[data-chat="${target.id}"]`);
      if (el) el.click();
    }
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
    settings.botUsername = me.username || ''; settings.chatType = chat.type;
    if (chat.type === 'private')
      setStatus('সতর্কতা: এটা channel না, আপনার নিজের chat। আগের ফাইল channel-এ থাকলে এখানে দেখা যাবে না। Channel বেছে নেওয়াই ভালো।', true);
    await tg('sendMessage', { chat_id: form.chatId,
      text: '✅ Telegram Drive connect হয়েছে! এই channel-এই আপনার ফাইল save হবে।' });
    setStatus(`সফল! Bot: @${me.username} • Channel: ${chat.title || form.chatId} — এখন Save করুন।`);
  } catch (e) { setStatus(e.message, true); }
}
async function saveSettings() {
  const form = readSettingsForm();
  if (!form.token || !form.chatId) return setStatus('Token আর Channel ID দুটোই লাগবে।', true);
  if (String(form.chatId) !== String(settings.chatId || '')) {
    // Different channel: don't carry the old channel's list over.
    index = freshIndex(); indexMsgId = null;
    localStorage.removeItem(LS_INDEX_MSG);
  }
  settings = { ...settings, ...form };
  // Verify bot + chat and remember who/where we connected (for the
  // Settings status card + diagnostics). Failure here doesn't block
  // saving — sync below reports the real error in Bengali.
  try {
    const [me, chat] = await Promise.all([
      tg('getMe', {}, 60000, () => {}), tg('getChat', { chat_id: form.chatId }, 60000, () => {})]);
    settings.botUsername = me.username || '';
    settings.chatType = chat.type;
    if (chat.title) settings.chatTitle = chat.title;
    saveDiag({ botUsername: settings.botUsername, chatTitle: settings.chatTitle, chatType: chat.type });
  } catch {}
  localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
  mirrorCredentials();
  setStatus('Save হয়েছে। আগের ফাইলের তালিকা sync করছি…');
  try {
    await syncFromChannel(true);
    setStatus(index.files.length
      ? `✅ Connect হয়ে গেছে! আগের ${index.files.length} ফাইল ফিরে এসেছে।`
      : '✅ Connect হয়ে গেছে! এখন + বাটনে tap করে ফাইল upload করুন।');
    view = 'home'; render();
  } catch (e) {
    view = 'home'; render();
    setStatus('Connect save হয়েছে, কিন্তু তালিকা sync হয়নি: ' + e.message +
      ' ফাইল হারায়নি — internet ভালো হলে "আবার sync করুন" চাপুন।', true);
  }
}
async function saveIndexQuiet() {
  cacheIndex();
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
  const plan = downloadPlan(f, !!(nativeBridge() && nativeBridge().downloadParts));
  const meta = `${fmtSize(f.size)} • ${esc(folderMeta(f.folderId).name)} • ${fmtDate(f.date)}`;
  if (plan === 'native-parts') {
    showSheet(`<h3>${esc(f.name)}</h3>
      <p style="color:var(--muted);font-weight:600;line-height:1.6">
      ${meta}<br>
      বড় ফাইল বলে ${f.parts.length} অংশে save আছে। Download চাপলে সব অংশ
      জোড়া লাগিয়ে পুরো ফাইলটা Downloads folder-এ নেমে আসবে।</p>
      <button class="btn" id="dlChunked">⬇ Download করুন (${fmtSize(f.size)})</button>
      <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
    $('#closeSheet').onclick = hideSheet;
    $('#dlChunked').onclick = () => downloadChunked(f);
    return;
  }
  if (plan === 'telegram-parts') {
    // iOS/browser: parts can't be fetched+reassembled here (CORS), so
    // land the user on the first part inside the Telegram app instead
    // of a dead end. Parts are consecutive messages in the channel.
    const first = [...f.parts].sort((a, b) => a.i - b.i)[0];
    const link = channelMessageUrl(first && first.messageId);
    showSheet(`<h3>${esc(f.name)}</h3>
      <p style="color:var(--muted);font-weight:600;line-height:1.6">
      ${meta}<br>
      বড় ফাইল বলে ${f.parts.length} অংশে save আছে। iPhone-এ অংশগুলো
      জোড়া লাগানো যায় না — Android app-এ Download চাপলেই পুরো ফাইলটা
      একসাথে নেমে আসবে। এখান থেকে চাইলে Telegram app-এ ফাইলটার
      জায়গায় সরাসরি যেতে পারবেন, অংশগুলো পরপরই আছে।</p>
      ${link ? `<a class="btn" style="text-align:center;text-decoration:none" href="${link}" target="_blank" rel="noopener">✈ Telegram app-এ খুলুন</a>`
             : '<button class="btn" id="dlChunked">⬇ Download চেষ্টা করুন</button>'}
      <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
    $('#closeSheet').onclick = hideSheet;
    const dl = $('#dlChunked'); if (dl) dl.onclick = () => downloadChunked(f);
    return;
  }
  if (plan === 'telegram-single') {
    // Single file >20MB (uploaded before v2.5 chunked at 19MB): Bot API
    // getFile can never return it, on any platform. Deep-link straight
    // to the message in the Telegram app — one tap to download/save.
    const link = channelMessageUrl(f.messageId);
    showSheet(`<h3>${esc(f.name)}</h3>
      <p style="color:var(--muted);font-weight:600;line-height:1.6">
      ${meta}<br>
      এই ফাইলটা আগের version-এ একটানা upload হয়েছিল, আর Telegram bot
      20MB-এর বড় ফাইল app-কে দিতে পারে না — তাই এটা app-এর ভেতরে
      খোলা/download করা যাচ্ছে না। নিচের বাটনে tap করলেই Telegram
      app-এ ঠিক এই ফাইলটাই খুলবে, সেখান থেকে download/save করে নিন।
      এখন থেকে upload করা সব বড় ফাইল app থেকেই download হবে।</p>
      ${link ? `<a class="btn" style="text-align:center;text-decoration:none" href="${link}" target="_blank" rel="noopener">⬇ Telegram app-এ খুলে download করুন</a>`
             : '<p style="color:var(--muted);font-weight:600">Telegram app-এ আপনার channel খুলে ফাইলটা download করে নিন।</p>'}
      <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
    $('#closeSheet').onclick = hideSheet;
    return;
  }
  showSheet(`<h3>${esc(f.name)}</h3><p style="color:var(--muted);font-weight:700">খুলছি… একটু অপেক্ষা করুন।</p>`);
  try {
    const url = await tgFileUrl(f.fileId);
    const kind = typeOf(f.mime, f.name);
    let media = '';
    // Preview via img/video/audio src is fine (no CORS needed). But a JS
    // fetch or WebView anchor download of the /file/ URL is blocked, so
    // on Android the Download button uses the native bridge (streams to
    // Downloads/TelegramDrive/) even for small single files.
    if (kind === 'photos') media = `<img src="${url}" alt="">`;
    else if (kind === 'videos') media = `<video src="${url}" controls playsinline></video>`;
    else if (kind === 'music') media = `<audio src="${url}" controls></audio>`;
    const bridge = nativeBridge();
    const dlBtn = (bridge && bridge.downloadParts)
      ? '<button class="btn" id="dlNative">⬇ Download করুন</button>'
      : `<a class="btn" style="text-align:center;text-decoration:none" href="${url}" download="${esc(f.name)}" target="_blank" rel="noopener">⬇ Download করুন</a>
         <p style="color:var(--muted);font-weight:600">Download চাপলে ফাইলটা নতুন page-এ খুলবে — সেখান থেকে share/save করে নিন।</p>`;
    const tgLink = channelMessageUrl(f.messageId);
    showSheet(`<h3>${esc(f.name)}</h3>${media}
      <p style="color:var(--muted);font-weight:600">${meta}</p>
      ${dlBtn}
      ${tgLink ? `<a class="btn secondary" style="text-align:center;text-decoration:none" href="${tgLink}" target="_blank" rel="noopener">✈ Telegram app-এ খুলুন</a>` : ''}
      <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
    $('#closeSheet').onclick = hideSheet;
    const dlNative = $('#dlNative');
    if (dlNative) dlNative.onclick = () => {
      mirrorCredentials();
      bridge.downloadParts(f.name, f.mime || 'application/octet-stream',
        JSON.stringify([{ fileId: f.fileId, size: f.size }]));
      hideSheet();
      toast('Download শুরু হয়েছে — ওপরে notification-এ progress দেখুন। শেষ হলে Downloads folder-এ পাবেন।', 6000);
    };
  } catch (e) {
    const link = channelMessageUrl(f.messageId);
    if (link) {
      showSheet(`<h3>${esc(f.name)}</h3>
        <p style="color:var(--muted);font-weight:600;line-height:1.6">${esc(e.message)}</p>
        <a class="btn" style="text-align:center;text-decoration:none" href="${link}" target="_blank" rel="noopener">✈ Telegram app-এ খুলুন</a>
        <button class="btn secondary" id="closeSheet">বন্ধ করুন</button>`);
      $('#closeSheet').onclick = hideSheet;
    } else { hideSheet(); setStatus(e.message, true); }
  }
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
      let res;
      try { res = await fetch(url); }
      catch {
        // Same /file/ fetch block as the index download (no CORS):
        // say so honestly instead of blaming the internet.
        throw new Error('Download আটকে গেছে — এই browser থেকে সরাসরি ফাইল নামানো যাচ্ছে না। ' +
          'ফাইলটা Telegram channel থেকে download করে নিন, অথবা Android app ব্যবহার করুন।');
      }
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
      cacheIndex();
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

function queueTotals() {
  const activeJobs = uploadQueue.filter(j => ['uploading', 'ratewait', 'waiting'].includes(j.state));
  const rate = activeJobs.reduce((sum, j) => sum + (j.rateBps || 0), 0);
  const remaining = activeJobs.reduce((sum, j) => sum + Math.max(0, j.file.size - (j.bytesSent || 0)), 0);
  return { activeJobs, rate, remaining };
}
function queueSheetHtml() {
  const { activeJobs, rate, remaining } = queueTotals();
  const summary = activeJobs.length
    ? `<p style="font-weight:800;margin:6px 0">⬆ ${activeJobs.length} ফাইল upload হচ্ছে` +
      `${rate > 0 ? ` • গতি: ${fmtSpeed(rate)}` : ''}` +
      `${rate > 0 && remaining > 0 ? ` • ${fmtEta(remaining / rate)}` : ''}</p>` +
      `<p style="color:var(--muted);font-weight:600;line-height:1.6;margin:4px 0">` +
      `App একসাথে ${MAX_PARALLEL_UPLOADS}টা পর্যন্ত পাঠিয়ে আপনার internet-এর পুরো ` +
      `গতি ব্যবহারের চেষ্টা করে। তবে আসল গতি আপনার internet connection-এর ` +
      `ওপরেই নির্ভর করে — connection ধীর হলে upload-ও ধীর হবে।</p>`
    : '';
  const rows = uploadQueue.map(j => {
    const pct = Math.round((j.progress || 0) * 100);
    let stateLine = '';
    if (j.state === 'waiting') stateLine = 'অপেক্ষা করছে…';
    else if (j.state === 'uploading' || j.state === 'ratewait') {
      const eta = j.rateBps > 0
        ? fmtEta(Math.max(0, j.file.size - j.bytesSent) / j.rateBps) : '';
      stateLine = `${pct}%` +
        `${j.rateBps > 0 ? ` • গতি: ${fmtSpeed(j.rateBps)}` : ''}` +
        `${j.totalParts > 1 ? ` • Part ${j.partsDone}/${j.totalParts} হয়ে গেছে` : ''}` +
        `${eta ? ` • ${eta}` : ''}` +
        `${j.waitText ? ` • ${j.waitText}` : ''}`;
    }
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
  return `<h3>Upload</h3>${summary}${rows}
    ${indexFlushing ? '<p style="font-weight:800">সব device-এর জন্য তালিকা save হচ্ছে…</p>' : ''}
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
function refreshQueueUi(force) {
  const now = Date.now();
  if (!force && now - lastQueueUiAt < 250) return;
  lastQueueUiAt = now;
  const { activeJobs, rate } = queueTotals();
  const bar = $('#queueBar');
  if (bar) {
    bar.classList.toggle('hidden', !uploadQueue.length);
    const done = uploadQueue.filter(j => j.state === 'done').length;
    const uploading = activeJobs.filter(j => j.state !== 'waiting');
    bar.textContent = uploading.length
      ? `⬆ ${uploading.length} ফাইল upload হচ্ছে${rate > 0 ? ` — গতি: ${fmtSpeed(rate)}` : ''} (tap করে দেখুন)`
      : activeJobs.length ? `⬆ Upload অপেক্ষা করছে… (tap করে দেখুন)`
      : indexFlushing ? `⬆ তালিকা save হচ্ছে… (tap করে দেখুন)`
      : `⬆ ${done} ফাইল upload হয়ে গেছে (tap করে দেখুন)`;
  }
  if (!$('#modal').classList.contains('hidden') && $('#queueClose')) showQueueSheet();
  const b = nativeBridge();
  if (b && b.updateUploadProgress) {
    const uploading = activeJobs.filter(j => j.state !== 'waiting');
    if (uploading.length) {
      const total = uploading.reduce((sum, j) => sum + j.file.size, 0);
      const sent = uploading.reduce((sum, j) => sum + (j.bytesSent || 0), 0);
      try { b.updateUploadProgress(
        uploading.length === 1 ? uploading[0].file.name : `${uploading.length} ফাইল upload হচ্ছে`,
        total ? Math.round(sent / total * 100) : 0,
        rate > 0 ? `গতি: ${fmtSpeed(rate)}` : ''); } catch {}
    }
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
    const running = new Set();
    for (;;) {
      // Start waiting jobs up to the parallel cap. The limiter inside
      // uploadOne caps actual sendDocument calls across jobs AND parts,
      // so a single chunked file also uploads its parts in parallel.
      // No fixed pause between files any more (that was the old 1.2s).
      while (running.size < MAX_PARALLEL_UPLOADS) {
        const job = uploadQueue.find(j => j.state === 'waiting');
        if (!job) break;
        job.state = 'uploading';
        const pr = uploadOne(job)
          .catch(() => {})
          .then(() => { running.delete(pr); persistQueue(); refreshQueueUi(true); });
        running.add(pr);
      }
      // Batch index pushes: every 10 files, and once when the queue
      // drains. A mid-queue flush runs alongside uploads; flushIndex
      // serializes pushes and only clears what it actually wrote.
      if (indexDirty && filesSinceIndexPush >= 10 && !indexFlushPromise)
        flushIndex();
      if (!running.size && !indexFlushPromise) break;
      await Promise.race([...running, indexFlushPromise].filter(Boolean));
    }
    if (indexDirty) await flushIndex();
  } finally {
    queueRunning = false;
    releaseWakeLock();
    const bb = nativeBridge();
    if (bb && bb.stopUploadKeepAlive) try { bb.stopUploadKeepAlive(); } catch {}
    persistQueue(); refreshQueueUi(true);
  }
}
function flushIndex() {
  if (indexFlushPromise) return indexFlushPromise;
  const covered = filesSinceIndexPush;
  indexFlushing = true; refreshQueueUi(true);
  indexFlushPromise = (async () => {
    try {
      const res = await pushIndex();
      filesSinceIndexPush = Math.max(0, filesSinceIndexPush - covered);
      if (!filesSinceIndexPush) indexDirty = false;
      if (res && res.healed) {
        syncState = 'ok'; lastSyncAt = Date.now(); syncError = '';
        setStatus(`✅ তালিকা ঠিক করে দেওয়া হয়েছে — এখন মোট ${index.files.length} ফাইল সব device-এ দেখা যাবে।`);
      }
    } catch (e) {
      setStatus('ফাইল upload হয়েছে, কিন্তু তালিকা sync হয়নি: ' + e.message + ' — ⟳ sync চাপুন।', true);
    } finally {
      indexFlushing = false;
      indexFlushPromise = null;
      render(); refreshQueueUi(true);
    }
  })();
  return indexFlushPromise;
}
/* One sendDocument under the adaptive limiter. On 429 the slot is
   RELEASED while waiting retry_after (so other files keep moving),
   the limiter drops its parallel limit, and this part retries. */
async function uploadPartWithRetry(job, fields, blob, partName, onProgress) {
  for (let attempt = 0; ; attempt++) {
    await uploadLimiter.acquire();
    let released = false;
    try {
      const msg = await tgUploadOnce('sendDocument', fields, 'document', blob, partName, onProgress);
      uploadLimiter.onSuccess();
      return msg;
    } catch (e) {
      if (!e || !e.retryAfter || attempt >= 10) throw e;
      uploadLimiter.onRateLimit(e.retryAfter * 1000);
      uploadLimiter.release(); released = true;
      let left = Math.min(e.retryAfter, 300);
      job.rateWaits = (job.rateWaits || 0) + 1;
      while (left > 0) {
        job.waitText = `Telegram একটু অপেক্ষা করতে বলছে… ${left} সেকেন্ড`;
        refreshQueueUi(true);
        await sleep(Math.min(1000, left * 1000));
        left -= 1;
      }
      job.rateWaits--;
      if (!job.rateWaits) job.waitText = '';
      refreshQueueUi(true);
    } finally {
      if (!released) uploadLimiter.release();
    }
  }
}
function updateJobSpeed(job) {
  const now = Date.now();
  if (!job._sampleAt) { job._sampleAt = now; job._sampleBytes = job.bytesSent; return; }
  const dt = now - job._sampleAt;
  if (dt < 400) return;
  const instant = Math.max(0, (job.bytesSent - job._sampleBytes) / dt * 1000);
  job.rateBps = job.rateBps ? job.rateBps * 0.6 + instant * 0.4 : instant;
  job._sampleAt = now; job._sampleBytes = job.bytesSent;
}

async function uploadOne(job) {
  const file = job.file;
  const plan = partPlan(file.size);
  job.totalParts = plan.length;
  job.state = 'uploading';
  job.startedAt = Date.now();
  job.rateBps = 0; job._sampleAt = 0; job._sampleBytes = 0; job.waitText = ''; job.rateWaits = 0;
  const key = partKey(file);
  const progressMap = loadPartsProgress();
  let saved = progressMap[key];
  if (!saved || saved.totalParts !== plan.length) {
    saved = { uploadId: uid(), totalParts: plan.length, parts: {} };
    progressMap[key] = saved; savePartsProgress(progressMap);
  }
  job.partsDone = Object.keys(saved.parts).length;
  // Bytes already in Telegram from an interrupted upload (resume) count
  // toward progress but not toward the live speed.
  const baseBytes = plan.reduce((sum, part) => sum + (saved.parts[part.i] ? part.size : 0), 0);
  const partProgress = {};
  job.bytesSent = baseBytes;
  job.progress = file.size ? baseBytes / file.size : 0;
  const recount = () => {
    job.bytesSent = baseBytes +
      Object.values(partProgress).reduce((sum, n) => sum + n, 0);
    job.progress = file.size ? Math.min(1, job.bytesSent / file.size) : 1;
    updateJobSpeed(job);
  };
  if (job.partsDone > 0)
    toast(`আগের upload থেকে আবার শুরু হচ্ছে — ${job.partsDone}/${plan.length} অংশ আগেই গেছে।`, 5000);
  refreshQueueUi(true);
  try {
    const pending = plan.filter(part => !saved.parts[part.i]);
    const results = await Promise.allSettled(pending.map(async (part) => {
      const blob = file.slice(part.start, part.end);
      const partName = plan.length > 1
        ? `${file.name}.part${String(part.i + 1).padStart(3, '0')}` : file.name;
      const caption = plan.length > 1
        ? `📁 ${folderMeta(job.dest).name}\n${file.name}\nPart ${part.i + 1}/${plan.length} • ${saved.uploadId}`
        : `📁 ${folderMeta(job.dest).name}\n${file.name}`;
      const msg = await uploadPartWithRetry(job,
        { chat_id: settings.chatId, caption }, blob, partName,
        (p) => { partProgress[part.i] = p * part.size; recount(); refreshQueueUi(); });
      const doc = msg.document || {};
      if (doc.thumbnail && doc.thumbnail.file_id) saved.thumbFileId = doc.thumbnail.file_id;
      saved.parts[part.i] = { i: part.i, fileId: doc.file_id, messageId: msg.message_id, size: part.size };
      progressMap[key] = saved; savePartsProgress(progressMap);
      job.partsDone = Object.keys(saved.parts).length;
      partProgress[part.i] = part.size;
      recount(); refreshQueueUi(true);
    }));
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    const parts = plan.map(part => saved.parts[part.i]);
    index.files.push({ id: uid(), name: file.name, folderId: job.dest,
      size: file.size, mime: file.type || '', date: Date.now(),
      fileId: parts[0].fileId, messageId: parts[0].messageId, fav: false,
      chunked: plan.length > 1, uploadId: saved.uploadId,
      thumbFileId: saved.thumbFileId || undefined,
      parts: plan.length > 1 ? parts : undefined });
    delete progressMap[key]; savePartsProgress(progressMap);
    job.state = 'done'; job.progress = 1; job.bytesSent = file.size; job.rateBps = 0;
    cacheIndex();
    indexDirty = true; filesSinceIndexPush++;
    render();
    toast(`"${file.name}" upload হয়ে গেছে, Telegram-এ saved ✓`);
  } catch (e) {
    job.state = 'failed';
    job.error = e.message;
    job.rateBps = 0;
    setStatus('Upload হয়নি: ' + e.message, true);
  }
  persistQueue(); refreshQueueUi(true);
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
  try { await syncFromChannel(false); setStatus(''); }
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
  syncFromChannel(true)
    .then(() => { checkInterruptedQueue(); })
    .catch(() => { checkInterruptedQueue(); });
}
/* ---- In-app update (Android APK) ---- */
/* Pure, unit-testable: validate version.json shape + host. */
function parseUpdateInfo(data) {
  if (!data || typeof data !== 'object') return null;
  const versionCode = Number(data.versionCode);
  const apkUrl = String(data.apkUrl || '');
  if (!Number.isFinite(versionCode) || versionCode <= 0) return null;
  let u; try { u = new URL(apkUrl); } catch { return null; }
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.github.io')) return null;
  return { version: String(data.version || ''), versionCode,
           apkUrl, notes: String(data.notes || '') };
}
function isNewerVersion(remote, localVersionCode) {
  return !!remote && Number(remote.versionCode) > Number(localVersionCode || 0);
}
let pendingAndroidUpdate = null;
let androidUpdateChecking = false;
function localVersionCode() {
  const b = nativeBridge();
  try {
    const code = b && b.getVersionCode ? Number(b.getVersionCode()) : 0;
    if (code > 0) return code;
  } catch {}
  return APP_VERSION_CODE;
}
async function checkAndroidUpdate(manual) {
  const b = nativeBridge();
  if (!b || !b.downloadAppUpdate || androidUpdateChecking) return;
  androidUpdateChecking = true;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch(UPDATE_JSON_URL + '?t=' + Date.now(),
      { cache: 'no-store', signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const info = parseUpdateInfo(await res.json());
    if (!info) throw new Error('version.json ঠিক নেই');
    if (isNewerVersion(info, localVersionCode())) {
      pendingAndroidUpdate = info;
      const banner = $('#updateBanner');
      if (banner) {
        banner.textContent = '✨ নতুন version v' + info.version +
          ' এসেছে — tap করে Update করুন';
        banner.classList.remove('hidden');
        banner.onclick = () => startAndroidUpdate();
      }
      if (manual) toast('নতুন version v' + info.version + ' এসেছে — ওপরের লেখাটায় tap করুন।', 6000);
    } else {
      pendingAndroidUpdate = null;
      if (manual) toast('আপনি সবচেয়ে নতুন version-ই ব্যবহার করছেন ✓ (v' + APP_VERSION + ')');
    }
  } catch (e) {
    if (manual) toast('Update check হয়নি — internet দেখে আবার চেষ্টা করুন।', 5000);
  } finally { androidUpdateChecking = false; }
}
function startAndroidUpdate() {
  const b = nativeBridge();
  if (!b || !b.downloadAppUpdate || !pendingAndroidUpdate) return;
  let allowed = true;
  try { allowed = !b.canInstallPackages || b.canInstallPackages(); } catch {}
  if (!allowed) {
    showSheet(`<h3>একবার অনুমতি লাগবে</h3>
      <p style="line-height:1.8">App-এর ভেতর থেকে update install করতে
      Android একবার অনুমতি চায়। নিচের বাটনে tap করলে Settings খুলবে —
      সেখানে <b>"Allow from this source"</b> / <b>"এই app থেকে install
      করার অনুমতি"</b> চালু করে ফিরে আসুন। তারপর আবার
      <b>Update</b> চাপলেই download হয়ে Install-এর পর্দা আসবে।</p>
      <button class="btn" id="permBtn">Settings খুলুন</button>
      <button class="btn secondary" id="permCancel">পরে করব</button>`);
    $('#permBtn').onclick = () => {
      hideSheet();
      try { b.openInstallPermissionSettings(); } catch {}
      toast('অনুমতি চালু করে ফিরে এসে আবার Update চাপুন।', 7000);
    };
    $('#permCancel').onclick = hideSheet;
    return;
  }
  try {
    b.downloadAppUpdate(pendingAndroidUpdate.apkUrl, pendingAndroidUpdate.version);
    toast('নতুন version download হচ্ছে… শেষ হলে Install-এর পর্দা আসবে, সেখানে Install চাপুন।', 9000);
  } catch {
    toast('Update শুরু হয়নি — আবার চেষ্টা করুন।', 5000);
  }
}

/* Service worker: network-first shell (see sw.js) + active update
   checks, so an iOS home-screen app never stays stuck on an old
   version. When a new worker takes over, show a Bengali banner. */
let swReg = null, updateReloading = false;
function showUpdateBanner() {
  const b = $('#updateBanner');
  if (!b) return;
  b.classList.remove('hidden');
  b.onclick = () => location.reload();
}
async function checkForUpdate(manual) {
  const b = nativeBridge();
  if (b && b.downloadAppUpdate) { await checkAndroidUpdate(manual); return; }
  if (!swReg) { if (manual) toast('এই app-এ update check লাগে না (সবসময় নতুন)।'); return; }
  try {
    await swReg.update();
    if (manual && !swReg.installing && !swReg.waiting)
      toast('আপনি সবচেয়ে নতুন version-ই ব্যবহার করছেন ✓ (v' + APP_VERSION + ')');
  } catch { if (manual) toast('Update check হয়নি — internet দেখে আবার চেষ্টা করুন।', 5000); }
}
if (nativeBridge() && nativeBridge().downloadAppUpdate) {
  setTimeout(() => checkAndroidUpdate(false), 2500);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkAndroidUpdate(false);
  });
}
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    swReg = reg;
    reg.update().catch(() => {});
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller)
          showUpdateBanner();
      });
    });
  }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !updateReloading) { updateReloading = true; showUpdateBanner(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkForUpdate(false);
  });
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'td-sync-queue' && uploadQueue.some(j => j.state === 'waiting'))
      runQueue();
  });
}
