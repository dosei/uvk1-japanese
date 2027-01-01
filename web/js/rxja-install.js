// RxJa Tools: stepped installer -- firmware, Japanese data and the RxJaFM
// overlay app in one run. Added by the RxJa project; not part of UV Studio.
//
// Step 1 (firmware) drives flash.js's own bootloader pipeline through
// window.UVStudioFlash.loadFirmwareFromURL() + flashNow() (which asks for the
// serial port itself). Step 2 (Japanese data) waits for the radio to come
// back and uploads ja_res.bin with the Radio class of rxja.js (0x0744).
// Step 3 (FM app) installs the .app blob into the v8 app pool over the
// runtime UART commands, a port of App/apps/install_app.py:
//     0x0730 info     -> 0x0731  slot, then status, then the 64 B header
//     0x0732 erase    -> 0x0733  slot, flags (0 keep / 2 erase listed pages), timestamp
//     0x0734 write    -> 0x0735  slot, pad, offset u32, len u16, timestamp, bytes
//     0x0736 validate -> 0x0737  slot
//     0x0760 read     -> 0x0761  slot, pad, offset u32, len u16, timestamp
// The pool constants mirror App/apps/app_overlay.h (pack_app.py reads them
// from there; keep them in step when the firmware header changes).
//
// The version list comes from firmware/index.json (bundled by pages.yml);
// releases from v4.1.0 on also carry the FM app. "Without the firmware"
// runs steps 2-3 only, for a radio already flashed.

import { Radio, RadioError, checkImage, sha256hex } from './rxja.js?v=3';

const MANIFEST_URL = 'firmware/index.json';
const APP_FILE = 'RxJaFM.app';

// ---- app pool protocol constants (App/apps/app_overlay.h) ----
const HDR_SIZE = 64, CODE_OFFSET = 0x1000, ASSET_OFFSET = 0x100, MAP_OFFSET = 0x64;
const READ_MAX = 128, MAP_MAX = 64, POOL_PAGES = 192, SLOTS = 96, SECTOR = 0x1000;
const ASSET_MAX = 0xF00, LOG_MASK = 0x00F0, LOG_SHIFT = 4;
const CHUNK = 128;                 // UV-Studio's APP_WRITE_CHUNK: fits the 256 B ring
const ERASE_KEEP = 0, ERASE_PAGES = 2;
const MSG_INFO = 0x0730, MSG_INFO_RESP = 0x0731;
const MSG_ERASE = 0x0732, MSG_ERASE_RESP = 0x0733;
const MSG_WRITE = 0x0734, MSG_WRITE_RESP = 0x0735;
const MSG_VALIDATE = 0x0736, MSG_VALIDATE_RESP = 0x0737;
const MSG_READ = 0x0760, MSG_READ_RESP = 0x0761;
const PROBE_TIMEOUT_MS = 90000, PROBE_INTERVAL_MS = 1000, SLOW_HINT_MS = 10000;

const STATUS = ['OK', 'スロット番号が範囲外です', 'アプリがありません', 'ABI/APIレベルが合いません',
  '未確定のアプリです', 'サイズが範囲外です', 'CRCが一致しません', 'オーバーレイVMAが合いません',
  'タイムスタンプが拒否されました', '必要な機能がありません', 'ハンドオフ連鎖が中止されました'];
const statusText = st => STATUS[st] ?? `ステータス ${st}`;

const $ = id => document.getElementById(id);
const serial = window.UVStudioSerial.register('rxja-install', { disconnect: () => cleanup() });

const state = {
  releases: [],           // index.json entries, newest first
  entry: null,            // selected release
  radio: null,            // open Radio while a run holds the port
  running: false,
  step: null,             // { el, status } per step row, set in init()
};

// ---------- small helpers ----------

function pack(...parts) {
  const size = parts.reduce((n, p) => n + (p instanceof Uint8Array ? p.length : {B: 1, H: 2, I: 4}[p[0]]), 0);
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  let o = 0;
  for (const p of parts) {
    if (p instanceof Uint8Array) { out.set(p, o); o += p.length; continue; }
    const [t, v] = p;
    if (t === 'B') dv.setUint8(o, v);
    else if (t === 'H') dv.setUint16(o, v, true);
    else dv.setUint32(o, v >>> 0, true);
    o += {B: 1, H: 2, I: 4}[t];
  }
  return out;
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

// CRC-32 (zlib) for the page map; the map's CRC is its low 16 bits.
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (const b of bytes) c = CRC32_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

async function fetchAsset(meta, what) {
  const r = await fetch(meta.path, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${what} (${meta.path}) を取得できません: HTTP ${r.status}`);
  const data = new Uint8Array(await r.arrayBuffer());
  const sum = await sha256hex(data);
  if (sum !== meta.sha256) throw new Error(`${what} の SHA-256 が合いません（転送が壊れた可能性）`);
  return data;
}

// ---------- app-pool client (a port of install_app.py's Radio app commands) ----------

class AppPool {
  constructor(radio) { this.r = radio; }

  // data is padded to a whole half-word, as UV Studio does; the inner length
  // field keeps the unpadded size, exactly like install_app.py's make_packet.
  async cmd(id, data, respId, { timeoutMs } = {}) {
    const body = data.length & 1 ? (() => { const b = new Uint8Array(data.length + 1); b.set(data); return b; })() : data;
    const r = await this.r.call(pack(['H', id], ['H', data.length], body), respId, { timeoutMs });
    return r;
  }

  async info(slot) {
    const d = await this.cmd(MSG_INFO, new Uint8Array([slot]), MSG_INFO_RESP, { timeoutMs: 3000 });
    return { status: d[1], header: d.slice(2, 2 + HDR_SIZE) };
  }

  async erase(slot, flags) {
    const d = await this.cmd(MSG_ERASE, pack(['B', slot], ['B', flags], ['I', this.r.ts]), MSG_ERASE_RESP, { timeoutMs: 30000 });
    return d[1];
  }

  async write(slot, offset, chunk) {
    const data = pack(['B', slot], ['B', 0], ['I', offset], ['H', chunk.length], ['I', this.r.ts], chunk);
    const d = await this.cmd(MSG_WRITE, data, MSG_WRITE_RESP);
    return d[1];
  }

  async validate(slot) {
    const d = await this.cmd(MSG_VALIDATE, new Uint8Array([slot]), MSG_VALIDATE_RESP, { timeoutMs: 20000 });
    return d[1];
  }

  async read(slot, offset, length) {
    const data = pack(['B', slot], ['B', 0], ['I', offset], ['H', length], ['I', this.r.ts]);
    const d = await this.cmd(MSG_READ, data, MSG_READ_RESP, { timeoutMs: 3000 });
    if (d[1] !== 0) throw new RadioError(`スロット ${slot} +0x${offset.toString(16)} の読み出し: ${statusText(d[1])}`);
    return d.slice(8, 8 + length);
  }
}

// app_map_t: CRC (low 16 bits of the CRC-32 over count, reserved, pages),
// count, reserved, pages
function makeMap(pages) {
  const body = pack(['B', pages.length], ['B', 0], ...pages.map(p => ['H', p]));
  const out = new Uint8Array(2 + body.length);
  out[0] = crc32(body) & 0xFF; out[1] = (crc32(body) >> 8) & 0xFF;
  out.set(body, 2);
  return out;
}

async function readMap(pool, slot) {
  const size = 4 + 2 * MAP_MAX;
  const parts = [];
  for (let off = 0; off < size; off += READ_MAX)
    parts.push(await pool.read(slot, MAP_OFFSET + off, Math.min(READ_MAX, size - off)));
  const raw = parts.reduce((a, p) => { const b = new Uint8Array(a.length + p.length); b.set(a); b.set(p, a.length); return b; }, new Uint8Array(0));
  const count = raw[2];
  if (count > MAP_MAX) return null;
  if ((crc32(raw.slice(2, 4 + 2 * count)) & 0xFFFF) !== u16(raw, 0)) return null;
  const pages = [];
  for (let i = 0; i < count; i++) pages.push(u16(raw, 4 + 2 * i));
  return pages;
}

// Every installed app: Map(slot -> {header, pages|null}), the firmware's own
// rule (APP_SlotInfo): the magic and this header version.
async function scan(pool) {
  const apps = new Map();
  for (let slot = 0; slot < SLOTS; slot++) {
    const { header } = await pool.info(slot);
    if (String.fromCharCode(...header.slice(0, 4)) === 'FAP1' && u16(header, 4) === 2)
      apps.set(slot, { header, pages: await readMap(pool, slot) });
  }
  return apps;
}

const sectors = n => Math.ceil(n / SECTOR);

// Sectors past the header page a header asks for: the map's count.
function needs(header) {
  const codeSize = u32(header, 8), flags = u16(header, 18), assetSize = u16(header, 60);
  return sectors(codeSize) + sectors(Math.max(0, assetSize - ASSET_MAX)) + ((flags & LOG_MASK) >> LOG_SHIFT);
}

function splitBlob(blob) {
  if (blob.length < HDR_SIZE || String.fromCharCode(...blob.slice(0, 4)) !== 'FAP1')
    throw new Error('オーバーレイアプリのブロブではありません（FAP1 ヘッダがありません）');
  if (u16(blob, 4) !== 2) throw new Error('別のヘッダ版でパックされています: 作り直してください');
  const codeSize = u32(blob, 8), assetSize = u16(blob, 60);
  const code = blob.slice(HDR_SIZE, HDR_SIZE + codeSize);
  const assets = blob.slice(HDR_SIZE + codeSize);
  if (!code.length || code.length !== codeSize || assets.length !== assetSize)
    throw new Error('ブロブのサイズがヘッダと合いません');
  return { header: blob.slice(0, HDR_SIZE), code, assets };
}

async function writeSpan(pool, slot, base, data, onProgress) {
  for (let off = 0; off < data.length; off += CHUNK) {
    const chunk = data.slice(off, off + CHUNK);
    const st = await pool.write(slot, base + off, chunk);
    if (st) throw new RadioError(`書き込み +0x${(base + off).toString(16)}: ${statusText(st)}`);
    onProgress(chunk.length);
  }
}

// Install one .app blob (the algorithm of install_app.py: same-name slot or
// the first free one, pages past the slots first, header last).
async function installApp(pool, blob, { onProgress = () => {}, label = 'FMアプリ' } = {}) {
  const { header, code, assets } = splitBlob(blob);
  const apps = await scan(pool);

  const taken = new Set(apps.keys());
  for (const { pages } of apps.values()) (pages || []).forEach(p => taken.add(p));
  const name = (h) => String.fromCharCode(...h.slice(20, 36)).replace(/\0.*$/, '');
  let slot = null;
  for (const [s, a] of [...apps.entries()].sort((a, b) => a[0] - b[0]))
    if (name(a.header) === name(header)) { slot = s; break; }
  if (slot === null) {
    for (let s = 0; s < SLOTS; s++) if (!taken.has(s)) { slot = s; break; }
    if (slot === null) throw new Error('空きスロットがありません: アプリを削除してください');
  }
  const old = apps.get(slot);
  if (old) (old.pages || []).forEach(p => taken.delete(p));
  taken.add(slot);

  const count = needs(header);
  const order = [...Array(POOL_PAGES - SLOTS).keys()].map(i => i + SLOTS)
    .concat([...Array(SLOTS).keys()].reverse());
  const pages = order.filter(p => !taken.has(p)).slice(0, count);
  if (pages.length < count)
    throw new Error(`${1 + count} ページ必要ですが ${1 + pages.length} ページしか空いていません`);

  let st = await pool.erase(slot, ERASE_KEEP);
  if (st) throw new RadioError(`消去: ${statusText(st)}`);
  await writeSpan(pool, slot, MAP_OFFSET, makeMap(pages), () => {});
  st = await pool.erase(slot, ERASE_PAGES);
  if (st === 5)
    throw new Error('ページ地図の消去が拒否されました。アプリプールに対応しないファームです: 先にファームを書き込んでください');
  if (st) throw new RadioError(`ページの消去: ${statusText(st)}`);

  const parts = [
    [code, CODE_OFFSET],
    [assets.slice(0, ASSET_MAX), ASSET_OFFSET],
    [assets.slice(ASSET_MAX), (1 + sectors(code.length)) * SECTOR],
  ];
  const total = code.length + assets.length;
  let done = 0;
  for (const [part, base] of parts)
    await writeSpan(pool, slot, base, part, n => { done += n; onProgress(done, total); });

  // Read the app back before validating, then the header last: it carries the
  // committed state, so a partial install never validates.
  for (const [part, base] of parts) {
    let back = new Uint8Array(0);
    for (let off = 0; off < part.length; off += READ_MAX) {
      const got = await pool.read(slot, base + off, Math.min(READ_MAX, part.length - off));
      const b = new Uint8Array(back.length + got.length); b.set(back); b.set(got, back.length); back = b;
    }
    if (back.length !== part.length || back.some((b, i) => b !== part[i]))
      throw new Error(`読み戻し照合に失敗しました（スロット ${slot}）`);
  }
  st = await pool.write(slot, 0, header);
  if (st) throw new RadioError(`ヘッダ: ${statusText(st)}`);
  st = await pool.validate(slot);
  if (st !== 0) throw new RadioError(`${label}の導入確認: ${statusText(st)}`);
  return { slot, pages };
}

// ---------- radio reconnect (a compact port of rxja-ja.js's chain) ----------

async function probe(port) {
  let radio = null;
  try {
    radio = new Radio(port);
    await radio.open();
    const v = await radio.ping(600);
    if (v) return radio;
  } catch { /* not the radio (or still booting) */ }
  try { await radio?.close(); } catch { /* already closed */ }
  return null;
}

// Wait for the radio to re-enumerate after a firmware flash: the port the
// user picked for this run first, then ports that look like the flashed one,
// then every granted port (some adapters keep the same port object).
async function waitForRadio({ flashedPort, onSlow, signal }) {
  const started = performance.now();
  let slow = false;
  for (;;) {
    signal?.throwIfAborted();
    const elapsed = performance.now() - started;
    if (!slow && elapsed > SLOW_HINT_MS) { slow = true; onSlow?.(); }
    if (elapsed > PROBE_TIMEOUT_MS) throw new Error('ラジオの再起動を待ちましたが応答がありません');

    let ports = [];
    try { ports = await navigator.serial.getPorts(); } catch { /* keep the flashed port */ }
    const candidates = [];
    const add = p => { if (p && !candidates.includes(p)) candidates.push(p); };
    add(state.pickedPort);
    if (flashedPort) {
      const fu = flashedPort.getInfo?.() || {};
      ports.filter(p => { const u = p.getInfo?.() || {}; return u.usbVendorId === fu.usbVendorId && u.usbProductId === fu.usbProductId; }).forEach(add);
      add(flashedPort);
    }
    ports.forEach(add);
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      const radio = await probe(candidate);
      if (radio) return radio;
    }
    await new Promise(resolve => setTimeout(resolve, PROBE_INTERVAL_MS));
  }
}

// ---------- UI ----------

function setStep(id, phase, text) {
  const el = $(id);
  el.dataset.state = phase;
  if (text !== undefined) el.querySelector('.rxja-step-status').textContent = text;
}

function busy(on) {
  state.running = on;
  $('rxjaInstallStart').disabled = on;
  $('rxjaInstallNoFw').disabled = on || !state.entry?.app;
  $('rxjaInstallVersion').disabled = on;
}

async function openOwnRadio() {
  const port = await navigator.serial.requestPort();
  state.pickedPort = port;
  const radio = await probe(port);
  if (!radio) throw new Error('ラジオに応答がありません（RxJa ファームが動いている本体を選んでください）');
  return radio;
}

async function runJaStep(radio, entry, stepId) {
  setStep(stepId, 'active', '書き込み中…');
  const image = await fetchAsset(entry.ja, '日本語データ');
  const problem = checkImage(image);
  if (problem) throw new Error(problem);
  await radio.upload(image, {
    verify: true,
    onProgress: (phase, done, total) => {
      setStep(stepId, 'active', `${phase === 'write' ? '書き込み' : '照合'} ${done}/${total} バイト`);
    },
  });
  setStep(stepId, 'done', '書き込み済み（照合 OK）');
}

async function runAppStep(radio, entry, stepId) {
  if (!entry.app) { setStep(stepId, 'skip', 'このリリースに FM アプリはありません'); return; }
  setStep(stepId, 'active', '導入中…');
  const blob = await fetchAsset(entry.app, 'FMアプリ');
  const pool = new AppPool(radio);
  const { slot, pages } = await installApp(pool, blob, {
    onProgress: (done, total) => setStep(stepId, 'active', `導入中… ${done}/${total} バイト`),
  });
  setStep(stepId, 'done', `スロット ${slot} に導入（ページ ${pages.join(',')}）`);
}

// Show what the connected radio has: firmware version, Japanese data flags,
// and whether an app advertises the FM shortcut.
async function describeRadio(radio) {
  const info = await radio.rxjaInfo();
  if (!info) return 'RxJa ではないファームが動いています';
  const bits = [];
  if (info.flags & 0x01) bits.push('日本語CH名');
  if (info.flags & 0x02) bits.push('日本語データ');
  if (info.flags & 0x04) bits.push('FM局名');
  return `${info.version || '?'}（${bits.join('・') || '機能フラグなし'}）`;
}

async function startRun({ withFirmware }) {
  if (state.running || !state.entry) return;
  const entry = state.entry;
  if (withFirmware && !entry.firmware) return;
  if (!withFirmware && !entry.ja) return;
  busy(true);
  ['rxjaStepFw', 'rxjaStepJa', 'rxjaStepApp'].forEach(id => setStep(id, 'idle', ''));
  $('rxjaInstallSummary').textContent = '';
  let ok = false;
  let flashedPort = null;
  try {
    if (withFirmware) {
      // flash.js owns the serial port during this step (it asks for the port
      // itself); hold no claim of our own until it is done.
      setStep('rxjaStepFw', 'active', 'ファームを取得中…');
      // flash.js resolves its URLs with new URL(): hand it an absolute one
      await window.UVStudioFlash.loadFirmwareFromURL(new URL(entry.firmware.path, location.href).href);
      // Take over flash.js's post-flash chain for this run only.
      window.RxJaInstall = { afterFlash: p => { flashedPort = p.port; } };
      setStep('rxjaStepFw', 'active', '書き込み中…（ブートローダの待ち受けはブートローダ画面の指示に従ってください）');
      let flashed = false;
      try {
        flashed = await window.UVStudioFlash.flashNow();
        if (flashed && !flashedPort) flashed = false;
      } finally {
        delete window.RxJaInstall;
      }
      if (!flashed) throw new Error('ファームの書き込みに失敗しました（ファーム書き込み画面のログを確認してください）');
      setStep('rxjaStepFw', 'done', '書き込み完了');
    }

    await serial.acquire({ reason: 'rxja-install' });
    const token = serial.beginOperation('rxja-install', { critical: true });
    try {
      if (withFirmware) {
        setStep('rxjaStepJa', 'active', 'ラジオの再起動を待っています…');
        state.radio = await waitForRadio({
          flashedPort,
          onSlow: () => setStep('rxjaStepJa', 'active', '再接続できません: ケーブルを挿し直してしばらくお待ちください'),
        });
      } else {
        setStep('rxjaStepJa', 'active', 'ポートを選んでください');
        state.radio = await openOwnRadio();
      }

      const desc = await describeRadio(state.radio);
      $('rxjaInstallSummary').textContent = `ラジオ: ${desc}`;
      await runJaStep(state.radio, entry, 'rxjaStepJa');
      await runAppStep(state.radio, entry, 'rxjaStepApp');
      ok = true;
      $('rxjaInstallSummary').textContent = `${desc} — すべての工程が完了しました。F→0 で FM ラジオを開いてください`;
    } finally {
      try { await state.radio?.close(); } catch { /* already closed */ }
      state.radio = null;
      serial.endOperation(token);
      await serial.release('operation-complete');
    }
  } catch (e) {
    const msg = e instanceof RadioError || e instanceof Error ? e.message : String(e);
    ['rxjaStepFw', 'rxjaStepJa', 'rxjaStepApp'].forEach(id => {
      if ($(id).dataset.state === 'active') setStep(id, 'error', msg);
    });
    $('rxjaInstallSummary').textContent = `失敗: ${msg}`;
  } finally {
    busy(false);
    if (!ok) $('rxjaInstallStart').focus();
  }
}

function cleanup() {
  state.radio = null;
  state.pickedPort = null;
}

// ---------- init ----------

async function loadManifest() {
  const sel = $('rxjaInstallVersion');
  try {
    const r = await fetch(MANIFEST_URL, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const index = await r.json();
    state.releases = index.releases || [];
  } catch (e) {
    sel.innerHTML = `<option value="">版の一覧を取得できません (${e.message})</option>`;
    return;
  }
  sel.innerHTML = '';
  for (const rel of state.releases) {
    const opt = document.createElement('option');
    opt.value = rel.tag;
    opt.textContent = `RxJa v${rel.version}${rel.prerelease ? ' (prerelease)' : ''}${rel.app ? ' ・ FMアプリ付き' : ''}`;
    sel.appendChild(opt);
  }
  if (state.releases.length) {
    sel.selectedIndex = 0;
    state.entry = state.releases[0];
    $('rxjaInstallNoFw').disabled = !state.entry.app;
  } else {
    sel.innerHTML = '<option value="">リリースがありません</option>';
  }
}

$('rxjaInstallVersion')?.addEventListener('change', e => {
  state.entry = state.releases.find(r => r.tag === e.target.value) || null;
  $('rxjaInstallNoFw').disabled = !state.entry?.app;
});
$('rxjaInstallStart')?.addEventListener('click', () => startRun({ withFirmware: true }));
$('rxjaInstallNoFw')?.addEventListener('click', () => startRun({ withFirmware: false }));

loadManifest();

