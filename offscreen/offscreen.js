/**
 * GRABIX Offscreen Background Download Engine
 * Keeps HLS segment downloads and mux.js MP4 transmuxing alive even when
 * the extension popup is closed or the user switches tabs/videos.
 * Assembled files are streamed directly into OPFS (Origin Private File System)
 * so RAM stays low and the file manager only opens when the user clicks Simpan.
 */

import { parseM3u8 } from '../lib/m3u8-parser.js';
import { HlsDownloadEngine } from '../lib/hls-downloader.js';
import { sanitizeFilename } from '../lib/media-utils.js';

const OPFS_DIR_NAME = 'grabix-downloads';

// Map<jobId, { meta, engine, ruleIds, playlist }>
const activeJobs = new Map();
// Keep created blob URLs alive until Chrome confirms the download finished/failed
const activeBlobUrls = new Map(); // jobId -> blobUrl
let broadcastTimer = null;

async function getOpfsDir() {
  const root = await navigator.storage.getDirectory();
  return await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
}

async function deleteOpfsFile(opfsName) {
  if (!opfsName) return;
  try {
    const dir = await getOpfsDir();
    await dir.removeEntry(opfsName);
  } catch {
    // Already deleted or missing
  }
}

function getSerializableJobs() {
  return Array.from(activeJobs.values())
    .map(({ meta }) => ({ ...meta }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

function scheduleBroadcast(immediate = false) {
  const emit = () => {
    broadcastTimer = null;
    const jobs = getSerializableJobs();
    chrome.runtime.sendMessage({ type: 'BG_JOBS_UPDATED', jobs }).catch(() => {});
  };
  if (immediate) {
    clearTimeout(broadcastTimer);
    emit();
  } else if (!broadcastTimer) {
    broadcastTimer = setTimeout(emit, 180);
  }
}

async function applyHeaderRuleForUrl(urlStr, referer, ruleIds) {
  if (!referer || !urlStr) return;
  try {
    const u = new URL(urlStr);
    let origin = '';
    try { origin = new URL(referer).origin; } catch { /* ignore */ }
    const res = await chrome.runtime.sendMessage({
      type: 'APPLY_HEADER_RULE',
      host: u.hostname,
      referer,
      origin
    });
    if (res?.ok && res.ruleId && !ruleIds.includes(res.ruleId)) {
      ruleIds.push(res.ruleId);
    }
  } catch {
    // ignore
  }
}

async function cleanupHeaderRules(ruleIds) {
  for (const id of ruleIds) {
    try {
      await chrome.runtime.sendMessage({ type: 'CLEAR_HEADER_RULE', ruleId: id });
    } catch {
      // ignore
    }
  }
  ruleIds.length = 0;
}

async function runJob(jobInput) {
  const jobId = jobInput.id || `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const baseName = sanitizeFilename(jobInput.filename || jobInput.pageTitle || 'grabix-video')
    .replace(/\.(mp4|ts)$/i, '');
  const concurrency = Math.max(2, Math.min(10, parseInt(jobInput.concurrency, 10) || 6));
  const wantMp4 = jobInput.wantMp4 !== false;
  const referer = jobInput.referer || '';

  const opfsName = `${jobId}.bin`;
  const ruleIds = [];

  const meta = {
    id: jobId,
    url: jobInput.url || '',
    referer,
    pageTitle: jobInput.pageTitle || baseName,
    baseName,
    filename: `${baseName}.mp4`,
    ext: '.mp4',
    mimeType: 'video/mp4',
    opfsName,
    concurrency,
    wantMp4,
    state: 'preparing', // preparing | downloading | paused | ready | error | cancelled
    statusText: 'Menyiapkan playlist…',
    percent: 0,
    completed: 0,
    failed: 0,
    total: 0,
    bytes: 0,
    speed: 0,
    etaSec: 0,
    error: '',
    transmuxed: false,
    createdAt: Date.now(),
    finishedAt: 0
  };

  const entry = { meta, engine: null, ruleIds, playlist: jobInput.playlist || null };
  activeJobs.set(jobId, entry);
  scheduleBroadcast(true);

  let writable = null;
  try {
    let playlist = entry.playlist;
    if (!playlist) {
      if (!meta.url) throw new Error('URL playlist kosong.');
      await applyHeaderRuleForUrl(meta.url, referer, ruleIds);
      const res = await fetch(meta.url, { credentials: 'include' });
      if (!res.ok) throw new Error(`Gagal memuat playlist (HTTP ${res.status})`);
      const text = await res.text();
      playlist = parseM3u8(text, meta.url);
      if (playlist.type === 'master') {
        const first = playlist.variants?.[0];
        if (!first?.url) throw new Error('Master playlist tidak memiliki varian.');
        await applyHeaderRuleForUrl(first.url, referer, ruleIds);
        const childRes = await fetch(first.url, { credentials: 'include' });
        if (!childRes.ok) throw new Error(`Gagal memuat varian (HTTP ${childRes.status})`);
        playlist = parseM3u8(await childRes.text(), first.url);
      }
      entry.playlist = playlist;
    }

    if (playlist.unsupportedDrm) {
      throw new Error(playlist.drmReason || 'Stream DRM tidak didukung.');
    }

    // Register Referer/Origin header rules for EVERY unique host used by segments, keys, and initMap
    const hostSeen = new Set();
    const registerHost = async (uStr) => {
      if (!uStr) return;
      try {
        const h = new URL(uStr).hostname;
        if (hostSeen.has(h)) return;
        hostSeen.add(h);
        await applyHeaderRuleForUrl(uStr, referer, ruleIds);
      } catch {
        // ignore invalid URL
      }
    };
    if (playlist.initMap?.url) await registerHost(playlist.initMap.url);
    for (const seg of playlist.segments || []) {
      await registerHost(seg.url);
      if (seg.encryption?.uri) await registerHost(seg.encryption.uri);
    }

    meta.total = playlist.segments?.length || 0;
    meta.state = 'downloading';
    meta.statusText = 'Mengunduh…';

    const dir = await getOpfsDir();
    const fileHandle = await dir.getFileHandle(opfsName, { create: true });
    writable = await fileHandle.createWritable();

    const engine = new HlsDownloadEngine(playlist, {
      concurrency,
      transmuxToMp4: wantMp4,
      onStatus: (text) => {
        meta.statusText = text;
        scheduleBroadcast();
      },
      onProgress: ({ completed, failed, total, percent, bytes, speed, etaSec, ext }) => {
        meta.completed = completed;
        meta.failed = failed;
        meta.total = total;
        meta.percent = percent;
        meta.bytes = bytes;
        meta.speed = speed;
        meta.etaSec = etaSec;
        if (ext) {
          meta.ext = ext;
          meta.filename = `${baseName}${ext}`;
          meta.mimeType = ext === '.mp4' ? 'video/mp4' : 'video/mp2t';
        }
        scheduleBroadcast();
      }
    });

    entry.engine = engine;
    scheduleBroadcast(true);

    const result = await engine.start({ writable, filename: meta.filename, autoDownload: false });
    writable = null; // closed or aborted inside engine

    if (result?.cancelled) {
      meta.state = 'cancelled';
      meta.statusText = 'Dibatalkan';
      await deleteOpfsFile(opfsName);
      meta.opfsName = '';
    } else {
      // Verify the actual OPFS file written to disk is non-empty
      const writtenFile = await fileHandle.getFile();
      if (!writtenFile || writtenFile.size <= 0) {
        throw new Error('File hasil rakitan kosong (0 byte). Coba unduh ulang.');
      }
      meta.state = 'ready';
      meta.percent = 100;
      meta.completed = typeof result.completed === 'number' ? result.completed : meta.completed;
      meta.failed = typeof result.failed === 'number' ? result.failed : meta.failed;
      meta.bytes = writtenFile.size;
      meta.ext = result.ext || meta.ext;
      meta.mimeType = result.mimeType || (meta.ext === '.mp4' ? 'video/mp4' : 'video/mp2t');
      meta.filename = `${baseName}${meta.ext}`;
      meta.transmuxed = Boolean(result.transmuxed);
      meta.finishedAt = Date.now();
      meta.statusText = meta.failed > 0
        ? `Siap disimpan (${meta.failed} segmen gagal)`
        : (meta.ext === '.mp4' ? 'Siap disimpan (MP4)' : 'Siap disimpan (TS cadangan)');
    }
  } catch (err) {
    if (writable) {
      try { await writable.abort(); } catch { /* ignore */ }
    }
    await deleteOpfsFile(opfsName);
    meta.opfsName = '';
    meta.state = 'error';
    meta.error = String(err?.message || err);
    meta.statusText = meta.error;
  } finally {
    entry.engine = null;
    await cleanupHeaderRules(ruleIds);
    scheduleBroadcast(true);
  }
}

// Re-hydrate metadata is handled by service-worker (offscreen only has chrome.runtime).

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message?.target || message.target !== 'offscreen') return false;

  (async () => {
    switch (message.type) {
      case 'BG_HYDRATE_JOBS': {
        const list = Array.isArray(message.jobs) ? message.jobs : [];
        const dir = await getOpfsDir();
        for (const item of list) {
          if (item.state === 'ready' && item.opfsName && !activeJobs.has(item.id)) {
            try {
              await dir.getFileHandle(item.opfsName);
              activeJobs.set(item.id, { meta: item, engine: null, ruleIds: [], playlist: null });
            } catch {
              // file no longer in OPFS
            }
          }
        }
        sendResponse({ ok: true, jobs: getSerializableJobs() });
        break;
      }

      case 'BG_START_HLS_JOB': {
        runJob(message.job);
        sendResponse({ ok: true });
        break;
      }

      case 'BG_GET_JOBS': {
        sendResponse({ ok: true, jobs: getSerializableJobs() });
        break;
      }

      case 'BG_PAUSE_JOB': {
        const entry = activeJobs.get(message.jobId);
        if (entry?.engine) {
          entry.engine.pause();
          entry.meta.state = 'paused';
          entry.meta.statusText = 'Dijeda';
          scheduleBroadcast(true);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'BG_RESUME_JOB': {
        const entry = activeJobs.get(message.jobId);
        if (entry?.engine) {
          entry.engine.resume();
          entry.meta.state = 'downloading';
          entry.meta.statusText = 'Mengunduh…';
          scheduleBroadcast(true);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'BG_CANCEL_JOB': {
        const entry = activeJobs.get(message.jobId);
        if (entry?.engine) {
          entry.engine.cancel();
        }
        sendResponse({ ok: true });
        break;
      }

      case 'BG_PREPARE_SAVE_URL': {
        const entry = activeJobs.get(message.jobId);
        if (!entry || !entry.meta.opfsName) {
          sendResponse({ ok: false, error: 'File sementara tidak ditemukan.' });
          break;
        }
        const dir = await getOpfsDir();
        const fileHandle = await dir.getFileHandle(entry.meta.opfsName);
        const rawFile = await fileHandle.getFile();
        if (!rawFile || rawFile.size <= 0) {
          entry.meta.state = 'error';
          entry.meta.error = 'File hasil unduhan kosong (0 byte).';
          entry.meta.statusText = entry.meta.error;
          scheduleBroadcast(true);
          sendResponse({ ok: false, error: entry.meta.error });
          break;
        }

        // Release any previous blob URL for this job
        const prevUrl = activeBlobUrls.get(message.jobId);
        if (prevUrl) {
          try { URL.revokeObjectURL(prevUrl); } catch { /* ignore */ }
        }

        // Wrap with explicit video MIME type so Chrome downloads with proper type
        const mimeType = entry.meta.mimeType || (entry.meta.ext === '.mp4' ? 'video/mp4' : 'video/mp2t');
        const typedBlob = new Blob([rawFile], { type: mimeType });
        const blobUrl = URL.createObjectURL(typedBlob);
        activeBlobUrls.set(message.jobId, blobUrl);

        entry.meta.state = 'saving';
        entry.meta.bytes = rawFile.size;
        entry.meta.statusText = 'Menyimpan ke Downloads…';
        scheduleBroadcast(true);

        sendResponse({
          ok: true,
          blobUrl,
          filename: entry.meta.filename,
          expectedSize: rawFile.size
        });
        break;
      }

      case 'BG_FINISH_SAVE': {
        const { jobId, success, error } = message;
        const prevUrl = activeBlobUrls.get(jobId);
        if (prevUrl) {
          activeBlobUrls.delete(jobId);
          // Slight delay to be sure Chrome has closed the stream
          setTimeout(() => {
            try { URL.revokeObjectURL(prevUrl); } catch { /* ignore */ }
          }, 3000);
        }

        const entry = activeJobs.get(jobId);
        if (entry) {
          if (success) {
            if (entry.meta.opfsName) await deleteOpfsFile(entry.meta.opfsName);
            activeJobs.delete(jobId);
          } else {
            entry.meta.state = 'ready';
            entry.meta.error = error || 'Gagal menyimpan file. Coba lagi.';
            entry.meta.statusText = entry.meta.error;
          }
          scheduleBroadcast(true);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'BG_REMOVE_JOB': {
        const entry = activeJobs.get(message.jobId);
        const prevUrl = activeBlobUrls.get(message.jobId);
        if (prevUrl) {
          activeBlobUrls.delete(message.jobId);
          try { URL.revokeObjectURL(prevUrl); } catch { /* ignore */ }
        }
        if (entry) {
          if (entry.engine) entry.engine.cancel();
          if (entry.meta.opfsName) await deleteOpfsFile(entry.meta.opfsName);
          activeJobs.delete(message.jobId);
          scheduleBroadcast(true);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'BG_CLEAR_FINISHED': {
        for (const [id, entry] of activeJobs.entries()) {
          if (['ready', 'error', 'cancelled'].includes(entry.meta.state)) {
            if (entry.meta.opfsName) await deleteOpfsFile(entry.meta.opfsName);
            activeJobs.delete(id);
          }
        }
        scheduleBroadcast(true);
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown offscreen command' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: String(err?.message || err) });
  });

  return true;
});
