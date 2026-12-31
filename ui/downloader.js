import { parseM3u8 } from '../lib/m3u8-parser.js';
import { HlsDownloadEngine } from '../lib/hls-downloader.js';
import {
  formatBytes,
  formatDuration,
  formatSpeed,
  sanitizeFilename,
  buildYtDlpCommand
} from '../lib/media-utils.js';
import { injectLiquidGlassFilters } from './glass-filters.js';

injectLiquidGlassFilters();

const playlistUrlInput = document.getElementById('playlistUrlInput');
const refererInput = document.getElementById('refererInput');
const filenameInput = document.getElementById('filenameInput');
const parseBtn = document.getElementById('parseBtn');
const copyCliBtn = document.getElementById('copyCliBtn');
const statusBanner = document.getElementById('statusBanner');

const variantSection = document.getElementById('variantSection');
const variantCount = document.getElementById('variantCount');
const variantList = document.getElementById('variantList');

const streamSection = document.getElementById('streamSection');
const streamBadges = document.getElementById('streamBadges');
const statSegments = document.getElementById('statSegments');
const statDuration = document.getElementById('statDuration');
const statFormat = document.getElementById('statFormat');
const concurrencySelect = document.getElementById('concurrencySelect');

const progressStatus = document.getElementById('progressStatus');
const progressNumbers = document.getElementById('progressNumbers');
const progressBar = document.getElementById('progressBar');
const progressEta = document.getElementById('progressEta');

const startStreamBtn = document.getElementById('startStreamBtn');
const startBlobBtn = document.getElementById('startBlobBtn');
const pauseBtn = document.getElementById('pauseBtn');
const cancelBtn = document.getElementById('cancelBtn');
const segmentMap = document.getElementById('segmentMap');
const toastEl = document.getElementById('toast');

let currentJob = null;
let currentPlaylist = null;
let activeRuleIds = [];
let activeEngine = null;
let segCells = [];

let toastTimer = null;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2400);
}

function showBanner(msg, type = 'ok') {
  statusBanner.textContent = msg;
  statusBanner.className = `status-banner ${type}`;
  statusBanner.hidden = false;
}

function hideBanner() {
  statusBanner.hidden = true;
}

async function applyHeaderRuleForUrl(urlStr) {
  const referer = refererInput.value.trim();
  if (!referer || !urlStr) return;
  try {
    const u = new URL(urlStr);
    const origin = (() => {
      try { return new URL(referer).origin; } catch { return ''; }
    })();
    const res = await chrome.runtime.sendMessage({
      type: 'APPLY_HEADER_RULE',
      host: u.hostname,
      referer,
      origin
    });
    if (res?.ok && res.ruleId && !activeRuleIds.includes(res.ruleId)) {
      activeRuleIds.push(res.ruleId);
    }
  } catch {
    // invalid URL
  }
}

async function cleanupHeaderRules() {
  for (const id of activeRuleIds) {
    try {
      await chrome.runtime.sendMessage({ type: 'CLEAR_HEADER_RULE', ruleId: id });
    } catch {
      // ignore
    }
  }
  activeRuleIds = [];
}

window.addEventListener('beforeunload', () => {
  cleanupHeaderRules();
});

async function fetchPlaylistText(url) {
  await applyHeaderRuleForUrl(url);
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    throw new Error(`Gagal memuat playlist (HTTP ${res.status})`);
  }
  return await res.text();
}

function renderVariants(master) {
  variantSection.hidden = false;
  variantCount.textContent = `${master.variants.length} varian`;

  variantList.innerHTML = master.variants.map((v, idx) => {
    const bps = v.bandwidth ? `${Math.round(v.bandwidth / 1000)} kbps` : '';
    const resText = v.resolution || v.label;
    return `
      <button type="button" class="variant-card glass-card" data-idx="${idx}">
        <div class="variant-res">${v.label}</div>
        <div class="variant-meta">${[resText, bps].filter(Boolean).join(' • ')}</div>
      </button>
    `;
  }).join('');

  variantList.querySelectorAll('.variant-card').forEach((card) => {
    card.addEventListener('click', async () => {
      variantList.querySelectorAll('.variant-card').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      const v = master.variants[parseInt(card.dataset.idx, 10)];
      if (v) await loadMediaPlaylist(v.url);
    });
  });

  // Auto-select highest quality
  const first = variantList.querySelector('.variant-card');
  if (first) first.click();
}

function renderSegmentMap(total) {
  const capped = Math.min(total, 600);
  segCells = [];
  segmentMap.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < capped; i++) {
    const div = document.createElement('div');
    div.className = 'seg-cell';
    segCells.push(div);
    frag.appendChild(div);
  }
  segmentMap.appendChild(frag);
}

function renderMediaPlaylist(playlist) {
  currentPlaylist = playlist;
  streamSection.hidden = false;

  const outExt = playlist.isFmp4 ? '.mp4' : '.ts';
  statSegments.textContent = `${playlist.segments.length}`;
  statDuration.textContent = formatDuration(playlist.totalDuration);
  statFormat.textContent = outExt;

  const badges = [];
  badges.push(`<span class="glass-badge glass-badge--hls">${playlist.isFmp4 ? 'fMP4 → MP4' : 'MPEG-TS → TS'}</span>`);
  if (playlist.isLive) {
    badges.push(`<span class="glass-badge glass-badge--dash">LIVE</span>`);
  }
  if (playlist.unsupportedDrm) {
    badges.push(`<span class="glass-badge glass-badge--warn">DRM (Tidak Didukung)</span>`);
  } else if (playlist.encrypted) {
    badges.push(`<span class="glass-badge glass-badge--video">AES-128</span>`);
  }
  streamBadges.innerHTML = badges.join('');

  progressBar.style.width = '0%';
  progressStatus.textContent = playlist.unsupportedDrm ? 'Tidak dapat diunduh' : 'Siap mengunduh';
  progressNumbers.textContent = `0% • 0 B • 0 KB/s`;
  progressEta.textContent = 'Estimasi sisa waktu: —';

  startStreamBtn.disabled = playlist.unsupportedDrm || playlist.segments.length === 0;
  startBlobBtn.disabled = playlist.unsupportedDrm || playlist.segments.length === 0;

  if (playlist.unsupportedDrm) {
    showBanner(playlist.drmReason || 'Stream dilindungi DRM dan tidak didukung.', 'error');
  } else if (playlist.isLive) {
    showBanner('Terdeteksi sebagai live stream (tanpa #EXT-X-ENDLIST). Yang akan diunduh adalah segmen yang tersedia saat ini.', 'warn');
  } else {
    showBanner(`Playlist berhasil diurai: ${playlist.segments.length} segmen (${formatDuration(playlist.totalDuration)}).`, 'ok');
  }

  renderSegmentMap(playlist.segments.length);
}

async function loadMediaPlaylist(url) {
  try {
    showBanner('Memuat daftar segmen…', 'ok');
    const text = await fetchPlaylistText(url);
    const parsed = parseM3u8(text, url);
    if (parsed.type === 'media') {
      // Pre-apply header rule for first segment host as well
      if (parsed.segments[0]?.url) {
        await applyHeaderRuleForUrl(parsed.segments[0].url);
      }
      renderMediaPlaylist(parsed);
    } else if (parsed.type === 'master') {
      renderVariants(parsed);
    }
  } catch (err) {
    showBanner(err.message || 'Gagal memuat media playlist.', 'error');
  }
}

async function handleParse() {
  const url = playlistUrlInput.value.trim();
  if (!url) {
    showBanner('Masukkan URL .m3u8 terlebih dahulu.', 'warn');
    return;
  }

  variantSection.hidden = true;
  streamSection.hidden = true;
  parseBtn.disabled = true;
  parseBtn.textContent = 'Mengurai…';

  try {
    const text = await fetchPlaylistText(url);
    const parsed = parseM3u8(text, url);
    if (parsed.type === 'master') {
      if (parsed.variants.length === 0) {
        throw new Error('Master playlist tidak memiliki varian stream.');
      }
      renderVariants(parsed);
    } else {
      if (parsed.segments[0]?.url) {
        await applyHeaderRuleForUrl(parsed.segments[0].url);
      }
      renderMediaPlaylist(parsed);
    }
  } catch (err) {
    showBanner(err.message || 'Gagal mengurai playlist HLS.', 'error');
  } finally {
    parseBtn.disabled = false;
    parseBtn.textContent = 'Urai Playlist';
  }
}

function setRunningUi(running) {
  startStreamBtn.disabled = running;
  startBlobBtn.disabled = running;
  parseBtn.disabled = running;
  pauseBtn.hidden = !running;
  cancelBtn.hidden = !running;
  pauseBtn.textContent = 'Jeda';
}

async function startDownload(useDiskStream) {
  if (!currentPlaylist || currentPlaylist.unsupportedDrm) return;

  const canTransmux = !currentPlaylist.isFmp4 && typeof globalThis.muxjs?.mp4?.Transmuxer === 'function';
  const ext = (currentPlaylist.isFmp4 || canTransmux) ? '.mp4' : '.ts';
  const baseName = sanitizeFilename(filenameInput.value || currentJob?.pageTitle || 'grabix-video')
    .replace(/\.(mp4|ts)$/i, '');
  const fullFilename = `${baseName}${ext}`;

  let writable = null;
  if (useDiskStream) {
    if (typeof window.showSaveFilePicker !== 'function') {
      showToast('Browser tidak mendukung SaveFilePicker, beralih ke Blob.');
    } else {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: fullFilename,
          types: [{
            description: ext === '.mp4' ? 'MP4 Video' : 'MPEG-TS Video',
            accept: {
              [ext === '.mp4' ? 'video/mp4' : 'video/mp2t']: [ext]
            }
          }]
        });
        writable = await handle.createWritable();
      } catch (err) {
        if (err.name === 'AbortError') return; // user cancelled picker
        showToast('Gagal membuka dialog simpan, beralih ke Blob.');
      }
    }
  }

  // Reset segment map
  segCells.forEach((c) => { c.className = 'seg-cell'; });
  setRunningUi(true);

  const engine = new HlsDownloadEngine(currentPlaylist, {
    concurrency: parseInt(concurrencySelect.value, 10) || 6,
    transmuxToMp4: true,
    onStatus: (text) => {
      progressStatus.textContent = text;
    },
    onSegmentState: (idx, state) => {
      const cell = segCells[idx];
      if (!cell) return;
      cell.className = `seg-cell ${state}`;
    },
    onProgress: ({ completed, failed, total, percent, bytes, speed, etaSec }) => {
      progressBar.style.width = `${percent}%`;
      progressNumbers.textContent = `${percent}% (${completed}/${total}${failed ? `, ${failed} gagal` : ''}) • ${formatBytes(bytes)} • ${formatSpeed(speed)}`;
      progressEta.textContent = `Estimasi sisa waktu: ${formatDuration(etaSec)}`;
    }
  });

  activeEngine = engine;
  try {
    const result = await engine.start({ writable, filename: fullFilename, autoDownload: false });
    if (result?.cancelled) {
      showBanner('Unduhan dibatalkan.', 'warn');
    } else if (result?.blob) {
      const outExt = result.ext || ext;
      const outName = `${baseName}${outExt}`;
      const existingSave = document.getElementById('manualSaveBlobBtn');
      if (existingSave) existingSave.remove();
      const saveBtn = document.createElement('button');
      saveBtn.id = 'manualSaveBlobBtn';
      saveBtn.className = 'glass-btn glass-btn--primary';
      saveBtn.textContent = `Simpan ${outExt} (${formatBytes(result.bytes)})`;
      saveBtn.addEventListener('click', () => {
        const blobUrl = URL.createObjectURL(result.blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = outName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
        showToast('Menyimpan file…');
      });
      startBlobBtn.parentElement.prepend(saveBtn);
      showBanner(
        `Selesai! ${result.completed}/${result.total} segmen dirakit (${formatBytes(result.bytes)}). Klik tombol Simpan untuk mengunduh ke file.`,
        result.failed ? 'warn' : 'ok'
      );
      showToast('Siap disimpan!');
    } else {
      showBanner(
        `Selesai! ${result.completed}/${result.total} segmen dirakit (${formatBytes(result.bytes)})${result.failed ? ` — ${result.failed} segmen gagal.` : '.'}`,
        result.failed ? 'warn' : 'ok'
      );
      showToast('Video berhasil dirakit!');
    }
  } catch (err) {
    showBanner(err.message || 'Terjadi kesalahan saat mengunduh segmen.', 'error');
  } finally {
    activeEngine = null;
    setRunningUi(false);
  }
}

parseBtn.addEventListener('click', handleParse);
playlistUrlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') handleParse();
});

startStreamBtn.addEventListener('click', () => startDownload(true));
startBlobBtn.addEventListener('click', () => startDownload(false));

pauseBtn.addEventListener('click', () => {
  if (!activeEngine) return;
  if (activeEngine.paused) {
    activeEngine.resume();
    pauseBtn.textContent = 'Jeda';
  } else {
    activeEngine.pause();
    pauseBtn.textContent = 'Lanjutkan';
  }
});

cancelBtn.addEventListener('click', () => {
  if (activeEngine) activeEngine.cancel();
});

copyCliBtn.addEventListener('click', async () => {
  const url = currentPlaylist?.url || playlistUrlInput.value.trim();
  if (!url) {
    showToast('Belum ada URL playlist.');
    return;
  }
  const cmd = buildYtDlpCommand({
    url,
    referer: refererInput.value.trim(),
    pageTitle: filenameInput.value.trim() || 'video'
  });
  await navigator.clipboard.writeText(cmd);
  showToast('Perintah yt-dlp disalin!');
});

async function init() {
  const params = new URLSearchParams(location.search);
  const jobKey = params.get('job');
  if (jobKey) {
    const data = await chrome.storage.session.get(jobKey);
    currentJob = data[jobKey] || null;
    await chrome.storage.session.remove(jobKey).catch(() => {});
  }

  if (currentJob) {
    playlistUrlInput.value = currentJob.url || '';
    refererInput.value = currentJob.referer || currentJob.pageUrl || '';
    filenameInput.value = sanitizeFilename(currentJob.pageTitle || 'grabix-video');
    if (currentJob.url) {
      await handleParse();
    }
  }
}

init();
