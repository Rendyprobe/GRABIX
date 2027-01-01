import {
  formatBytes,
  formatDuration,
  formatSpeed,
  getHostname,
  cleanVideoTitle,
  sanitizeFilename,
  suggestFilename,
  buildYtDlpCommand,
  computeMainScore,
  isLikelyPreviewUrl
} from '../lib/media-utils.js';
import { parseM3u8 } from '../lib/m3u8-parser.js';
import { injectLiquidGlassFilters } from './glass-filters.js';

injectLiquidGlassFilters();

let activeTab = null;
let allItems = [];
let videoHint = null;
let currentFilter = 'all';
let searchQuery = '';
let mainOnly = true;
let probeRefreshTimer = null;

// Inline HLS Drawer state
let currentJob = null;
let currentPlaylist = null;
let activeRuleIds = [];

// Background queue state
let bgJobs = [];

// List view refs
const listViewEl = document.getElementById('listView');
const tabStatusEl = document.getElementById('tabStatus');
const mediaListEl = document.getElementById('mediaList');
const mediaCountEl = document.getElementById('mediaCount');
const searchInputEl = document.getElementById('searchInput');
const mainOnlyToggleEl = document.getElementById('mainOnlyToggle');
const filterTabsEl = document.getElementById('filterTabs');
const openQueueBtnEl = document.getElementById('openQueueBtn');
const queueBadgeEl = document.getElementById('queueBadge');
const activeJobBarEl = document.getElementById('activeJobBar');
const activeJobTextEl = document.getElementById('activeJobText');
const refreshBtnEl = document.getElementById('refreshBtn');
const clearBtnEl = document.getElementById('clearBtn');
const openCustomHlsBtnEl = document.getElementById('openCustomHlsBtn');
const youtubePanelEl = document.getElementById('youtubePanel');
const youtubeStatusEl = document.getElementById('youtubeStatus');
const youtubeDownloadBtnEl = document.getElementById('youtubeDownloadBtn');

// Drawer view refs
const hlsDrawerEl = document.getElementById('hlsDrawer');
const backToListBtnEl = document.getElementById('backToListBtn');
const popOutTabBtnEl = document.getElementById('popOutTabBtn');
const drawerCopyCliBtnEl = document.getElementById('drawerCopyCliBtn');
const playlistUrlInput = document.getElementById('playlistUrlInput');
const filenameInput = document.getElementById('filenameInput');
const concurrencySelect = document.getElementById('concurrencySelect');
const parseBtn = document.getElementById('parseBtn');
const statusBanner = document.getElementById('statusBanner');

const variantSection = document.getElementById('variantSection');
const variantCount = document.getElementById('variantCount');
const variantList = document.getElementById('variantList');

const streamSection = document.getElementById('streamSection');
const streamMetaLine = document.getElementById('streamMetaLine');
const streamBadges = document.getElementById('streamBadges');
const startBgDownloadBtn = document.getElementById('startBgDownloadBtn');

// Queue view refs
const queueViewEl = document.getElementById('queueView');
const queueBackBtnEl = document.getElementById('queueBackBtn');
const queueSubEl = document.getElementById('queueSub');
const queueListEl = document.getElementById('queueList');
const clearFinishedBtnEl = document.getElementById('clearFinishedBtn');

const toastEl = document.getElementById('toast');

let toastTimer = null;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ================= View Navigation ================= */

function showView(name) {
  listViewEl.classList.toggle('hidden-left', name !== 'list');
  hlsDrawerEl.classList.toggle('open', name === 'hls');
  hlsDrawerEl.setAttribute('aria-hidden', name === 'hls' ? 'false' : 'true');
  queueViewEl.classList.toggle('open', name === 'queue');
  queueViewEl.setAttribute('aria-hidden', name === 'queue' ? 'false' : 'true');
}

/* ================= Sniffed Media List ================= */

function getScoredAndFilteredItems() {
  const hasHls = allItems.some((i) => i.kind === 'hls');

  const scored = allItems
    .filter((item) => !(hasHls && item.kind === 'segment'))
    .map((item) => ({ ...item, _score: computeMainScore(item, videoHint) }))
    .sort((a, b) => {
      if (b._score !== a._score) return b._score - a._score;
      return b.timestamp - a.timestamp;
    });

  const topScore = scored[0]?._score ?? 0;
  const topId = scored[0] && topScore >= 20 ? scored[0].id : null;

  return scored.filter((item) => {
    if (currentFilter !== 'all' && item.kind !== currentFilter) return false;

    if (mainOnly) {
      if (item.isChildPlaylist) return false;
      if (isLikelyPreviewUrl(item.url)) return false;

      if (item.kind === 'hls') {
        if (!item.isLive && item.totalDuration > 0 && item.totalDuration < 15) return false;
        if (!item.isLive && item.segmentCount > 0 && item.segmentCount <= 3) return false;
      } else if (item.kind !== 'dash') {
        if (item.size > 0 && item.size < 300 * 1024) return false;
        if (item.duration > 0 && item.duration < 10) return false;
        if (item.width > 0 && item.height > 0 && item.width * item.height < 280 * 180) return false;
      }

      if (topScore >= 120 && item.id !== topId && item._score < topScore - 90) {
        return false;
      }
    }

    if (searchQuery) {
      const hay = `${item.filename} ${item.pageTitle} ${item.url}`.toLowerCase();
      if (!hay.includes(searchQuery)) return false;
    }
    return true;
  }).map((item) => ({ ...item, _isTop: item.id === topId }));
}

function renderBadge(item) {
  if (item.kind === 'hls' && item.hlsRole === 'master') {
    return '<span class="glass-badge glass-badge--master">KEPALA HLS</span>';
  }
  const map = {
    hls: ['HLS', 'glass-badge--hls'],
    dash: ['DASH', 'glass-badge--dash'],
    video: ['VIDEO', 'glass-badge--video'],
    audio: ['AUDIO', 'glass-badge--audio'],
    segment: ['SEG', '']
  };
  const [label, cls] = map[item.kind] || ['MEDIA', ''];
  return `<span class="glass-badge ${cls}">${label}</span>`;
}

function render() {
  const youtubePage = isYouTubePage(activeTab?.url);
  youtubePanelEl.hidden = !youtubePage;
  const items = getScoredAndFilteredItems();
  mediaCountEl.textContent = `${items.length}`;

  if (items.length === 0) {
    mediaListEl.innerHTML = `
      <div class="empty-state glass-card">
        <div class="empty-icon">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="4" width="20" height="16" rx="3" />
            <polygon points="10 9 15 12 10 15 10 9" />
          </svg>
        </div>
        <div class="empty-title">Belum ada video utama</div>
        <div class="empty-desc">
          Putar video utama di halaman ini, atau matikan filter <strong>Utama</strong> untuk melihat semua media.
        </div>
      </div>
    `;
    return;
  }

  mediaListEl.innerHTML = items.map((item) => {
    const title = item.pageTitle && item._isTop ? item.pageTitle : (item.filename || item.pageTitle || 'media');
    const host = getHostname(item.url);
    const metaParts = [];
    if (host) metaParts.push(escapeHtml(host));
    if (item.variantCount > 0) metaParts.push(`${item.variantCount} kualitas`);
    const maxW = item.maxWidth || item.width || 0;
    const maxH = item.maxHeight || item.height || 0;
    if (maxW > 0 && maxH > 0) metaParts.push(`${maxH}p`);
    const dur = item.totalDuration || item.duration || 0;
    if (dur > 0) metaParts.push(formatDuration(dur));
    if (item.segmentCount > 0) metaParts.push(`${item.segmentCount} seg`);
    if (item.size > 0 && item.kind !== 'hls') metaParts.push(formatBytes(item.size));
    if (item.isChildPlaylist) metaParts.push('varian anak');
    if (item.probeState === 'probing') metaParts.push('menganalisis…');

    const isHls = item.kind === 'hls';
    const primaryLabel = isHls ? 'Urai & Unduh' : 'Unduh';

    return `
      <article class="media-item glass-card ${item._isTop ? 'media-item--main' : ''}" data-id="${escapeHtml(item.id)}">
        <div class="media-info">
          <div class="media-name" title="${escapeHtml(item.url)}">${escapeHtml(title)}</div>
          <div class="media-meta">
            ${item._isTop ? '<span class="glass-badge glass-badge--main">UTAMA</span>' : ''}
            ${renderBadge(item)}
            ${item.isLive ? '<span class="glass-badge glass-badge--dash">LIVE</span>' : ''}
            <span>${metaParts.join(' • ') || 'siap diunduh'}</span>
          </div>
        </div>
        <div class="media-actions">
          <button class="glass-btn glass-btn--primary glass-btn--sm" data-action="${isHls ? 'hls' : 'download'}" data-id="${escapeHtml(item.id)}">
            ${primaryLabel}
          </button>
          <button class="glass-btn glass-btn--sm" data-action="copy-url" data-id="${escapeHtml(item.id)}" title="Salin URL">URL</button>
          <button class="glass-btn glass-btn--sm" data-action="copy-cli" data-id="${escapeHtml(item.id)}" title="Salin perintah yt-dlp">CLI</button>
        </div>
      </article>
    `;
  }).join('');
}

/* ================= Optional Local YouTube Helper ================= */

function isYouTubePage(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
  } catch {
    return false;
  }
}

async function startYouTubeDownload() {
  const url = activeTab?.url || '';
  if (!isYouTubePage(url)) return;

  youtubeDownloadBtnEl.disabled = true;
  youtubeStatusEl.textContent = 'Menyalakan helper YouTube…';
  try {
    await startYouTubeHelper();
    const response = await fetch('http://127.0.0.1:47813/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || 'Permintaan unduh gagal.');

    let job;
    do {
      const statusResponse = await fetch(`http://127.0.0.1:47813/job?id=${encodeURIComponent(result.id)}`);
      job = await statusResponse.json();
      if (!statusResponse.ok || !job.ok) throw new Error(job.error || 'Status unduhan tidak tersedia.');
      if (job.state === 'done') {
        youtubeStatusEl.textContent = `Tersimpan di Downloads/GRABIX: ${job.filename}`;
        return;
      }
      if (job.state === 'error') throw new Error(job.error || 'Unduhan gagal.');
      const progress = job.percent ? ` ${job.percent}` : '';
      const speed = job.speed ? ` • ${job.speed}` : '';
      youtubeStatusEl.textContent = `${job.state === 'queued' ? 'Menunggu' : 'Mengunduh'}${progress}${speed}`;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } while (true);
  } catch (error) {
    if (error instanceof TypeError) {
      youtubeStatusEl.textContent = 'Helper belum terpasang. Jalankan skrip setup di folder youtube-helper satu kali; HLS tidak memerlukan helper.';
    } else {
      youtubeStatusEl.textContent = error.message || 'Unduhan gagal.';
    }
  } finally {
    youtubeDownloadBtnEl.disabled = false;
  }
}

function startYouTubeHelper() {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutId;
    let port;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      try { port?.disconnect(); } catch { /* ignore */ }
      if (error) reject(error);
      else resolve();
    };

    try {
      port = chrome.runtime.connectNative('com.grabix.youtube_helper');
      timeoutId = setTimeout(() => finish(new Error('Helper lokal terlalu lama untuk menyala. Coba klik Unduh lagi.')), 8000);
      port.onMessage.addListener((message) => {
        if (message?.ok) finish();
        else finish(new Error(message?.error || 'Helper YouTube gagal dinyalakan.'));
      });
      port.onDisconnect.addListener(() => {
        if (!settled) {
          const reason = chrome.runtime.lastError?.message;
          const setupHint = 'Helper belum terpasang. Jalankan skrip setup di folder youtube-helper satu kali.';
          finish(new Error(reason ? `${setupHint} (${reason})` : setupHint));
        }
      });
      port.postMessage({ action: 'start' });
    } catch (error) {
      finish(new Error(error.message || 'Helper belum terpasang. Jalankan skrip setup di folder youtube-helper satu kali.'));
    }
  });
}

youtubeDownloadBtnEl.addEventListener('click', startYouTubeDownload);

async function loadMedia() {
  if (!activeTab?.id) return;
  const res = await chrome.runtime.sendMessage({
    type: 'GET_TAB_MEDIA',
    tabId: activeTab.id
  });
  if (res?.ok) {
    allItems = res.items || [];
    videoHint = res.videoHint || null;
    render();

    clearTimeout(probeRefreshTimer);
    if (allItems.some((i) => i.probeState === 'probing')) {
      probeRefreshTimer = setTimeout(loadMedia, 1200);
    }
  }
}

/* ================= Background Queue (Offscreen + OPFS) ================= */

function renderQueue() {
  const activeCount = bgJobs.filter((j) => ['preparing', 'downloading', 'paused', 'saving'].includes(j.state)).length;
  const readyCount = bgJobs.filter((j) => j.state === 'ready').length;
  const badgeTotal = activeCount + readyCount;

  if (badgeTotal > 0) {
    queueBadgeEl.hidden = false;
    queueBadgeEl.textContent = badgeTotal > 9 ? '9+' : String(badgeTotal);
  } else {
    queueBadgeEl.hidden = true;
  }

  // Subtle floating bar inside main list view
  if (activeCount > 0 || readyCount > 0) {
    activeJobBarEl.hidden = false;
    const firstActive = bgJobs.find((j) => ['preparing', 'downloading'].includes(j.state));
    if (firstActive) {
      activeJobTextEl.textContent = `${activeCount} mengunduh • ${firstActive.percent || 0}%`;
    } else if (readyCount > 0) {
      activeJobTextEl.textContent = `${readyCount} video siap disimpan`;
    } else {
      activeJobTextEl.textContent = `${activeCount} unduhan dijeda`;
    }
  } else {
    activeJobBarEl.hidden = true;
  }

  queueSubEl.textContent = bgJobs.length > 0
    ? `${activeCount} aktif • ${readyCount} siap disimpan`
    : 'Antrean latar belakang';

  if (bgJobs.length === 0) {
    queueListEl.innerHTML = `
      <div class="empty-state glass-card">
        <div class="empty-title">Belum ada unduhan</div>
        <div class="empty-desc">
          Pilih aliran HLS lalu klik <strong>Mulai Unduh (.mp4)</strong>. Unduhan tetap berjalan meski popup ditutup.
        </div>
      </div>
    `;
    return;
  }

  queueListEl.innerHTML = bgJobs.map((job) => {
    const isRunning = job.state === 'downloading' || job.state === 'preparing';
    const isPaused = job.state === 'paused';
    const isSaving = job.state === 'saving';
    const isReady = job.state === 'ready';

    let badge = '<span class="glass-badge glass-badge--hls">PROSES</span>';
    if (isPaused) badge = '<span class="glass-badge glass-badge--dash">JEDA</span>';
    else if (isSaving) badge = '<span class="glass-badge glass-badge--hls">MENYIMPAN</span>';
    else if (isReady) badge = `<span class="glass-badge glass-badge--ready">SIAP ${escapeHtml((job.ext || '.mp4').toUpperCase().replace('.', ''))}</span>`;
    else if (job.state === 'error') badge = '<span class="glass-badge glass-badge--warn">GAGAL</span>';
    else if (job.state === 'cancelled') badge = '<span class="glass-badge">BATAL</span>';

    const metaLine = isReady
      ? `${escapeHtml(job.statusText)} • ${formatBytes(job.bytes)}`
      : isSaving
        ? `Memverifikasi penyimpanan • ${formatBytes(job.bytes)}`
        : isRunning || isPaused
          ? `${job.completed || 0}/${job.total || 0} seg • ${formatBytes(job.bytes)} • ${formatSpeed(job.speed)} • ETA ${formatDuration(job.etaSec)}`
          : escapeHtml(job.statusText || job.error || '');

    let actions = '';
    if (isRunning) {
      actions = `
        <button class="glass-btn glass-btn--sm" data-job-action="pause" data-id="${escapeHtml(job.id)}">Jeda</button>
        <button class="glass-btn glass-btn--danger glass-btn--sm" data-job-action="cancel" data-id="${escapeHtml(job.id)}">Batal</button>
      `;
    } else if (isPaused) {
      actions = `
        <button class="glass-btn glass-btn--primary glass-btn--sm" data-job-action="resume" data-id="${escapeHtml(job.id)}">Lanjut</button>
        <button class="glass-btn glass-btn--danger glass-btn--sm" data-job-action="cancel" data-id="${escapeHtml(job.id)}">Batal</button>
      `;
    } else if (isSaving) {
      actions = `
        <button class="glass-btn glass-btn--primary glass-btn--sm" disabled>Menyimpan…</button>
      `;
    } else if (isReady) {
      actions = `
        <button class="glass-btn glass-btn--primary glass-btn--sm" data-job-action="save" data-id="${escapeHtml(job.id)}">Simpan (${escapeHtml(job.ext || '.mp4')})</button>
        <button class="glass-btn glass-btn--sm" data-job-action="remove" data-id="${escapeHtml(job.id)}">Hapus</button>
      `;
    } else {
      actions = `
        <button class="glass-btn glass-btn--sm" data-job-action="retry" data-id="${escapeHtml(job.id)}">Coba Lagi</button>
        <button class="glass-btn glass-btn--sm" data-job-action="remove" data-id="${escapeHtml(job.id)}">Hapus</button>
      `;
    }

    return `
      <article class="job-card glass-card ${isReady ? 'job-card--ready' : ''}">
        <div class="job-head">
          <div class="job-title" title="${escapeHtml(job.filename)}">${escapeHtml(job.filename)}</div>
          ${badge}
        </div>
        ${(isRunning || isPaused || isReady || isSaving) ? `
          <div class="progress-track">
            <div class="progress-fill" style="width: ${Math.max(0, Math.min(100, job.percent || 0))}%"></div>
          </div>
        ` : ''}
        <div class="job-meta">${metaLine}</div>
        <div class="action-bar">${actions}</div>
      </article>
    `;
  }).join('');
}

async function loadBgJobs() {
  const res = await chrome.runtime.sendMessage({ type: 'BG_GET_JOBS' }).catch(() => null);
  if (res?.ok && Array.isArray(res.jobs)) {
    bgJobs = res.jobs;
    renderQueue();
  }
}

async function saveJobFromOpfs(job) {
  if (!job?.id) return;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'BG_SAVE_JOB',
      jobId: job.id
    });
    if (!res?.ok) {
      showToast(res?.error || 'Gagal menyimpan file.');
    } else {
      showToast('Menyimpan ke Downloads…');
    }
  } catch (err) {
    showToast(err.message || 'Gagal menyimpan file.');
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'BG_JOBS_UPDATED' && Array.isArray(message.jobs)) {
    bgJobs = message.jobs;
    renderQueue();
  } else if (message?.type === 'BG_SAVE_RESULT') {
    if (message.success) {
      showToast(`Tersimpan: ${message.filename || 'video'}`);
    } else {
      showToast(message.error || 'Gagal menyimpan file.');
    }
  }
});

/* ================= Inline HLS Drawer Logic ================= */

function showBanner(msg, type = 'ok') {
  statusBanner.textContent = msg;
  statusBanner.className = `status-banner ${type}`;
  statusBanner.hidden = false;
}

async function applyHeaderRuleForUrl(urlStr) {
  const referer = currentJob?.referer || activeTab?.url || '';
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
    // ignore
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

function resolveBestTitle(item) {
  return cleanVideoTitle(item?.pageTitle) || cleanVideoTitle(activeTab?.title) || '';
}

function openHlsDrawer(item) {
  const bestTitle = resolveBestTitle(item);
  currentJob = {
    ...(item || {}),
    url: item?.url || '',
    pageTitle: bestTitle,
    referer: item?.referer || activeTab?.url || ''
  };
  currentPlaylist = null;
  playlistUrlInput.value = currentJob.url || '';
  filenameInput.value = sanitizeFilename(bestTitle || 'grabix-video').replace(/\.(mp4|ts)$/i, '');
  variantSection.hidden = true;
  streamSection.hidden = true;
  statusBanner.hidden = true;

  showView('hls');

  if (currentJob.url) {
    handleParse();
  }
}

function closeDrawerToList() {
  cleanupHeaderRules();
  showView('list');
}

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

  variantList.innerHTML = master.variants.map((v, idx) => `
    <button type="button" class="variant-chip" data-idx="${idx}">
      ${escapeHtml(v.label)}
    </button>
  `).join('');

  variantList.querySelectorAll('.variant-chip').forEach((chip) => {
    chip.addEventListener('click', async () => {
      variantList.querySelectorAll('.variant-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      const v = master.variants[parseInt(chip.dataset.idx, 10)];
      if (v) await loadMediaPlaylist(v.url);
    });
  });

  const first = variantList.querySelector('.variant-chip');
  if (first) first.click();
}

function renderMediaPlaylist(playlist) {
  currentPlaylist = playlist;
  streamSection.hidden = false;

  streamMetaLine.textContent = `${playlist.segments.length} segmen • ${formatDuration(playlist.totalDuration)}`;

  const badges = ['<span class="glass-badge glass-badge--hls">→ MP4</span>'];
  if (playlist.isLive) badges.push('<span class="glass-badge glass-badge--dash">LIVE</span>');
  if (playlist.unsupportedDrm) {
    badges.push('<span class="glass-badge glass-badge--warn">DRM</span>');
  } else if (playlist.encrypted) {
    badges.push('<span class="glass-badge glass-badge--video">AES-128</span>');
  }
  streamBadges.innerHTML = badges.join('');

  startBgDownloadBtn.disabled = playlist.unsupportedDrm || playlist.segments.length === 0;

  if (playlist.unsupportedDrm) {
    showBanner(playlist.drmReason || 'Stream DRM tidak didukung.', 'error');
  } else if (playlist.isLive) {
    showBanner('Live stream terdeteksi. Segmen saat ini yang akan dirakit ke .mp4.', 'warn');
  } else if (playlist.isFmp4) {
    showBanner(`Siap merakit ${playlist.segments.length} segmen fMP4 langsung ke .mp4.`, 'ok');
  } else {
    showBanner(`Siap mengunduh ${playlist.segments.length} segmen & transmux ke .mp4.`, 'ok');
  }
}

async function loadMediaPlaylist(url) {
  try {
    showBanner('Memuat segmen…', 'ok');
    const text = await fetchPlaylistText(url);
    const parsed = parseM3u8(text, url);
    if (parsed.type === 'media') {
      renderMediaPlaylist(parsed);
    } else if (parsed.type === 'master') {
      renderVariants(parsed);
    }
  } catch (err) {
    showBanner(err.message || 'Gagal memuat playlist.', 'error');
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
  parseBtn.textContent = '…';

  try {
    const text = await fetchPlaylistText(url);
    const parsed = parseM3u8(text, url);
    if (parsed.type === 'master') {
      if (parsed.variants.length === 0) throw new Error('Master playlist kosong.');
      renderVariants(parsed);
    } else {
      renderMediaPlaylist(parsed);
    }
  } catch (err) {
    showBanner(err.message || 'Gagal mengurai playlist HLS.', 'error');
  } finally {
    parseBtn.disabled = false;
    parseBtn.textContent = 'Urai';
  }
}

async function startBackgroundDownload() {
  if (!currentPlaylist || currentPlaylist.unsupportedDrm) return;

  const baseName = sanitizeFilename(
    filenameInput.value || resolveBestTitle(currentJob) || 'grabix-video'
  ).replace(/\.(mp4|ts)$/i, '');
  const job = {
    url: currentPlaylist.url || playlistUrlInput.value.trim(),
    referer: currentJob?.referer || activeTab?.url || '',
    pageTitle: baseName,
    filename: baseName,
    concurrency: parseInt(concurrencySelect.value, 10) || 6,
    wantMp4: true,
    playlist: currentPlaylist
  };

  startBgDownloadBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'BG_START_HLS_JOB', job });
    if (res?.ok) {
      showToast('Dimulai di latar belakang!');
      await loadBgJobs();
      showView('queue');
    } else {
      showBanner(res?.error || 'Gagal memulai unduhan.', 'error');
    }
  } finally {
    startBgDownloadBtn.disabled = false;
  }
}

/* ================= Event Listeners ================= */

mediaListEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const id = btn.dataset.id;
  const action = btn.dataset.action;
  const item = allItems.find((i) => i.id === id);
  if (!item) return;

  if (action === 'hls') {
    openHlsDrawer(item);
  } else if (action === 'download') {
    const filename = suggestFilename(item);
    const res = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_DIRECT',
      url: item.url,
      filename
    });
    showToast(res?.ok ? 'Unduhan dimulai!' : (res?.error || 'Gagal mengunduh'));
  } else if (action === 'copy-url') {
    await navigator.clipboard.writeText(item.url);
    showToast('URL disalin');
  } else if (action === 'copy-cli') {
    await navigator.clipboard.writeText(buildYtDlpCommand(item));
    showToast('Perintah yt-dlp disalin');
  }
});

queueListEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-job-action]');
  if (!btn) return;
  const jobId = btn.dataset.id;
  const action = btn.dataset.jobAction;
  const job = bgJobs.find((j) => j.id === jobId);
  if (!job) return;

  if (action === 'pause') {
    await chrome.runtime.sendMessage({ type: 'BG_PAUSE_JOB', jobId });
  } else if (action === 'resume') {
    await chrome.runtime.sendMessage({ type: 'BG_RESUME_JOB', jobId });
  } else if (action === 'cancel') {
    await chrome.runtime.sendMessage({ type: 'BG_CANCEL_JOB', jobId });
  } else if (action === 'remove') {
    await chrome.runtime.sendMessage({ type: 'BG_REMOVE_JOB', jobId });
  } else if (action === 'save') {
    await saveJobFromOpfs(job);
  } else if (action === 'retry') {
    await chrome.runtime.sendMessage({ type: 'BG_REMOVE_JOB', jobId });
    await chrome.runtime.sendMessage({
      type: 'BG_START_HLS_JOB',
      job: {
        url: job.url,
        referer: job.referer,
        pageTitle: job.pageTitle,
        filename: job.baseName,
        concurrency: job.concurrency || 6,
        wantMp4: true
      }
    });
    showToast('Mengulang unduhan…');
  }
});

filterTabsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-filter]');
  if (!btn) return;
  filterTabsEl.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  currentFilter = btn.dataset.filter;
  render();
});

searchInputEl.addEventListener('input', (e) => {
  searchQuery = e.target.value.trim().toLowerCase();
  render();
});

mainOnlyToggleEl.addEventListener('change', (e) => {
  mainOnly = e.target.checked;
  render();
});

refreshBtnEl.addEventListener('click', () => {
  loadMedia();
  showToast('Daftar diperbarui');
});

clearBtnEl.addEventListener('click', async () => {
  if (!activeTab?.id) return;
  await chrome.runtime.sendMessage({ type: 'CLEAR_TAB_MEDIA', tabId: activeTab.id });
  allItems = [];
  render();
  showToast('Daftar dibersihkan');
});

openQueueBtnEl.addEventListener('click', async () => {
  await loadBgJobs();
  showView('queue');
});

activeJobBarEl.addEventListener('click', async () => {
  await loadBgJobs();
  showView('queue');
});

queueBackBtnEl.addEventListener('click', () => showView('list'));

clearFinishedBtnEl.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'BG_CLEAR_FINISHED' });
  showToast('Riwayat selesai dibersihkan');
});

openCustomHlsBtnEl.addEventListener('click', () => {
  openHlsDrawer({
    url: '',
    pageTitle: activeTab?.title || 'grabix-video',
    referer: activeTab?.url || ''
  });
});

backToListBtnEl.addEventListener('click', closeDrawerToList);
parseBtn.addEventListener('click', handleParse);
playlistUrlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') handleParse();
});
startBgDownloadBtn.addEventListener('click', startBackgroundDownload);

drawerCopyCliBtnEl.addEventListener('click', async () => {
  const url = currentPlaylist?.url || playlistUrlInput.value.trim();
  if (!url) return showToast('Belum ada URL');
  const cmd = buildYtDlpCommand({
    url,
    referer: currentJob?.referer || activeTab?.url || '',
    pageTitle: filenameInput.value.trim() || 'video'
  });
  await navigator.clipboard.writeText(cmd);
  showToast('Perintah yt-dlp disalin');
});

popOutTabBtnEl.addEventListener('click', async () => {
  const item = {
    ...(currentJob || {}),
    url: playlistUrlInput.value.trim() || currentJob?.url || '',
    pageTitle: filenameInput.value.trim() || currentJob?.pageTitle || 'grabix-video',
    referer: currentJob?.referer || activeTab?.url || ''
  };
  await chrome.runtime.sendMessage({ type: 'OPEN_HLS_DOWNLOADER', item });
  window.close();
});

window.addEventListener('beforeunload', () => {
  cleanupHeaderRules();
});

async function init() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tabs[0] || null;
  if (activeTab) {
    tabStatusEl.textContent = activeTab.title || getHostname(activeTab.url) || 'Tab aktif';
    await Promise.all([loadMedia(), loadBgJobs()]);
  } else {
    tabStatusEl.textContent = 'Tidak ada tab aktif';
    await loadBgJobs();
    render();
  }
}

init();
