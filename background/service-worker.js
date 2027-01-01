import {
  classifyMedia,
  cleanVideoTitle,
  hashString,
  normalizeMediaUrl,
  getUrlFilename,
  getUrlDirPrefix
} from '../lib/media-utils.js';
import { parseM3u8 } from '../lib/m3u8-parser.js';

const STORAGE_PREFIX = 'tab_media_';
const HINT_PREFIX = 'tab_hint_';
const META_PREFIX = 'tab_meta_';
const MAX_ITEMS_PER_TAB = 150;
const MAX_PROBE_BYTES = 512 * 1024;
const PROBE_TIMEOUT_MS = 5000;
const REQUEST_HEADER_CACHE = new Map();

// In-memory caches synced with chrome.storage.session
const tabMediaCache = new Map();
const tabMetaCache = new Map();
const tabVideoHintCache = new Map();
const tabProbedUrls = new Map();       // tabId -> Set<normalizedUrl>
const tabChildToMaster = new Map();    // tabId -> Map<childUrl, masterItemId>
const tabSegmentActivity = new Map();  // tabId -> Map<dirPrefix, hitCount>
const tabHostSegmentHits = new Map();  // tabId -> Map<hostname, hitCount>

function storageKey(tabId) {
  return `${STORAGE_PREFIX}${tabId}`;
}

function hintKey(tabId) {
  return `${HINT_PREFIX}${tabId}`;
}

function metaKey(tabId) {
  return `${META_PREFIX}${tabId}`;
}

async function loadTabMeta(tabId) {
  if (tabMetaCache.has(tabId)) {
    return tabMetaCache.get(tabId);
  }
  try {
    const key = metaKey(tabId);
    const data = await chrome.storage.session.get(key);
    const meta = data[key] || { title: '', url: '' };
    tabMetaCache.set(tabId, meta);
    return meta;
  } catch {
    return { title: '', url: '' };
  }
}

async function saveTabMeta(tabId, meta) {
  const cleanedTitle = cleanVideoTitle(meta.title || '');
  const prev = await loadTabMeta(tabId);
  const next = {
    title: cleanedTitle || prev.title || '',
    url: meta.url || prev.url || ''
  };
  tabMetaCache.set(tabId, next);
  chrome.storage.session.set({ [metaKey(tabId)]: next }).catch(() => {});
  return next;
}

async function backfillTabTitles(tabId, title) {
  const cleaned = cleanVideoTitle(title);
  if (!cleaned) return;
  const map = await loadTabItems(tabId);
  let changed = false;
  for (const [id, item] of map.entries()) {
    if (!cleanVideoTitle(item.pageTitle)) {
      item.pageTitle = cleaned;
      map.set(id, item);
      changed = true;
    }
  }
  if (changed) {
    await saveTabItems(tabId, map);
  }
}

function getOrCreateMap(container, tabId) {
  let m = container.get(tabId);
  if (!m) {
    m = new Map();
    container.set(tabId, m);
  }
  return m;
}

function getOrCreateSet(container, tabId) {
  let s = container.get(tabId);
  if (!s) {
    s = new Set();
    container.set(tabId, s);
  }
  return s;
}

async function loadTabItems(tabId) {
  if (tabMediaCache.has(tabId)) {
    return tabMediaCache.get(tabId);
  }
  try {
    const key = storageKey(tabId);
    const data = await chrome.storage.session.get(key);
    const map = new Map();
    const list = Array.isArray(data[key]) ? data[key] : [];
    for (const item of list) {
      if (item && item.id) {
        map.set(item.id, item);
      }
    }
    tabMediaCache.set(tabId, map);
    return map;
  } catch {
    const map = new Map();
    tabMediaCache.set(tabId, map);
    return map;
  }
}

async function loadTabHint(tabId) {
  if (tabVideoHintCache.has(tabId)) {
    return tabVideoHintCache.get(tabId);
  }
  try {
    const key = hintKey(tabId);
    const data = await chrome.storage.session.get(key);
    const hint = data[key] || null;
    if (hint) tabVideoHintCache.set(tabId, hint);
    return hint;
  } catch {
    return null;
  }
}

function computeActiveSegmentHits(tabId, urlStr) {
  const dirMap = tabSegmentActivity.get(tabId);
  const hostMap = tabHostSegmentHits.get(tabId);
  let hits = 0;
  if (dirMap) {
    const dir = getUrlDirPrefix(urlStr);
    if (dir && dirMap.has(dir)) {
      hits += dirMap.get(dir);
    } else if (dir) {
      // Also check parent directory match (master playlist is often one folder above variants)
      for (const [segDir, count] of dirMap.entries()) {
        if (segDir.startsWith(dir)) hits += count;
      }
    }
  }
  if (hits === 0 && hostMap) {
    try {
      const host = new URL(urlStr).hostname;
      hits = Math.floor((hostMap.get(host) || 0) * 0.4);
    } catch {
      // ignore
    }
  }
  return hits;
}

function enrichItemWithRuntimeSignals(tabId, item) {
  const childMap = tabChildToMaster.get(tabId);
  const isChildPlaylist = Boolean(
    item.isChildPlaylist || (childMap && childMap.has(item.url))
  );
  const parentMasterId = item.parentMasterId || (childMap ? childMap.get(item.url) : null) || null;
  const activeSegmentHits = item.kind === 'hls'
    ? computeActiveSegmentHits(tabId, item.url)
    : 0;
  return {
    ...item,
    isChildPlaylist,
    parentMasterId,
    activeSegmentHits
  };
}

async function saveTabItems(tabId, map) {
  const list = Array.from(map.values())
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, MAX_ITEMS_PER_TAB);
  const key = storageKey(tabId);
  try {
    await chrome.storage.session.set({ [key]: list });
  } catch {
    // Ignore session storage errors if quota hit
  }
  updateBadge(tabId, list);
}

function updateBadge(tabId, list) {
  if (tabId < 0) return;
  const hasHls = list.some((i) => i.kind === 'hls');
  const visible = list.filter((i) => {
    if (hasHls && i.kind === 'segment') return false;
    if (i.isChildPlaylist) return false;
    return true;
  });
  const count = visible.length;
  chrome.action.setBadgeText({
    tabId,
    text: count > 0 ? (count > 99 ? '99+' : String(count)) : ''
  }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({
    tabId,
    color: hasHls ? '#0EA5E9' : '#6366F1'
  }).catch(() => {});
}

function getHeaderValue(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  const found = headers.find((h) => h.name && h.name.toLowerCase() === target);
  return found ? (found.value || '') : '';
}

function recordSegmentActivity(tabId, urlStr) {
  const dir = getUrlDirPrefix(urlStr);
  if (dir) {
    const dirMap = getOrCreateMap(tabSegmentActivity, tabId);
    dirMap.set(dir, (dirMap.get(dir) || 0) + 1);
  }
  try {
    const host = new URL(urlStr).hostname;
    const hostMap = getOrCreateMap(tabHostSegmentHits, tabId);
    hostMap.set(host, (hostMap.get(host) || 0) + 1);
  } catch {
    // ignore
  }
}

/* ================= Dynamic DNR Header Helper ================= */

const DNR_RULE_BASE_ID = 9100;
const dnrRuleRefCounts = new Map(); // ruleId -> active user count

async function applyHeaderRule(targetHost, referer, origin) {
  if (!targetHost || (!referer && !origin)) return null;
  const ruleId = DNR_RULE_BASE_ID + (Math.abs(hashString(targetHost).split('').reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % 500);
  const requestHeaders = [];
  if (referer) {
    requestHeaders.push({ header: 'Referer', operation: 'set', value: referer });
  }
  if (origin) {
    requestHeaders.push({ header: 'Origin', operation: 'set', value: origin });
  }

  const rule = {
    id: ruleId,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders
    },
    condition: {
      urlFilter: `*://${targetHost}/*`,
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ['xmlhttprequest', 'other', 'media']
    }
  };

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [rule]
    });
    dnrRuleRefCounts.set(ruleId, (dnrRuleRefCounts.get(ruleId) || 0) + 1);
    return ruleId;
  } catch (err) {
    console.warn('GRABIX DNR rule failed:', err);
    return null;
  }
}

async function clearHeaderRule(ruleId) {
  if (!ruleId) return;
  const nextCount = (dnrRuleRefCounts.get(ruleId) || 1) - 1;
  if (nextCount > 0) {
    dnrRuleRefCounts.set(ruleId, nextCount);
    return;
  }
  dnrRuleRefCounts.delete(ruleId);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId]
    });
  } catch {
    // ignore
  }
}

/* ================= Background HLS Playlist Prober ================= */

async function fetchTextWithTimeout(url, referer, origin) {
  let ruleId = null;
  try {
    const u = new URL(url);
    if (referer || origin) {
      ruleId = await applyHeaderRule(u.hostname, referer, origin);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        credentials: 'include'
      });
      if (!res.ok) return null;
      const text = await res.text();
      if (!text || text.length > MAX_PROBE_BYTES) return null;
      return text;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  } finally {
    if (ruleId) {
      clearHeaderRule(ruleId);
    }
  }
}

async function probeHlsPlaylist(tabId, itemId, url, referer, origin) {
  const probedSet = getOrCreateSet(tabProbedUrls, tabId);
  if (probedSet.has(url)) return;
  probedSet.add(url);

  const map = await loadTabItems(tabId);
  const current = map.get(itemId);
  if (!current) return;

  current.probeState = 'probing';
  map.set(itemId, current);
  await saveTabItems(tabId, map);

  const text = await fetchTextWithTimeout(url, referer, origin);
  if (!text) {
    const latest = map.get(itemId);
    if (latest) {
      latest.probeState = 'failed';
      map.set(itemId, latest);
      await saveTabItems(tabId, map);
    }
    return;
  }

  let parsed = null;
  try {
    parsed = parseM3u8(text, url);
  } catch {
    const latest = map.get(itemId);
    if (latest) {
      latest.probeState = 'failed';
      map.set(itemId, latest);
      await saveTabItems(tabId, map);
    }
    return;
  }

  const latest = map.get(itemId);
  if (!latest) return;

  if (parsed.type === 'master') {
    const childMap = getOrCreateMap(tabChildToMaster, tabId);
    const childUrls = [];
    for (const v of parsed.variants || []) {
      const norm = normalizeMediaUrl(v.url);
      if (norm) {
        childUrls.push(norm);
        childMap.set(norm, itemId);
      }
    }
    for (const a of parsed.audioTracks || []) {
      const norm = normalizeMediaUrl(a.uri);
      if (norm) {
        childUrls.push(norm);
        childMap.set(norm, itemId);
      }
    }

    // Mark any already-captured child playlists in this tab
    for (const [otherId, other] of map.entries()) {
      if (otherId !== itemId && childUrls.includes(other.url)) {
        other.isChildPlaylist = true;
        other.parentMasterId = itemId;
        map.set(otherId, other);
      }
    }

    const bestVariant = parsed.variants?.[0] || null;
    latest.hlsRole = 'master';
    latest.variantCount = (parsed.variants || []).length;
    latest.maxWidth = bestVariant?.width || 0;
    latest.maxHeight = bestVariant?.height || 0;
    latest.maxBandwidth = bestVariant?.bandwidth || 0;
    latest.childUrls = childUrls;
    latest.probeState = 'done';

    // Peek the top variant once to learn duration, segment count, and VOD/Live status
    if (bestVariant?.url) {
      const childText = await fetchTextWithTimeout(bestVariant.url, referer, origin);
      if (childText) {
        try {
          const childParsed = parseM3u8(childText, bestVariant.url);
          if (childParsed.type === 'media') {
            latest.totalDuration = childParsed.totalDuration || 0;
            latest.segmentCount = childParsed.segments?.length || 0;
            latest.isLive = Boolean(childParsed.isLive);
            latest.isFmp4 = Boolean(childParsed.isFmp4);
            latest.encrypted = Boolean(childParsed.encrypted);
            latest.unsupportedDrm = Boolean(childParsed.unsupportedDrm);
          }
        } catch {
          // ignore child parse error
        }
      }
    }
  } else {
    const childMap = tabChildToMaster.get(tabId);
    latest.hlsRole = 'media';
    latest.totalDuration = parsed.totalDuration || 0;
    latest.segmentCount = parsed.segments?.length || 0;
    latest.isLive = Boolean(parsed.isLive);
    latest.isFmp4 = Boolean(parsed.isFmp4);
    latest.encrypted = Boolean(parsed.encrypted);
    latest.unsupportedDrm = Boolean(parsed.unsupportedDrm);
    latest.probeState = 'done';
    if (childMap && childMap.has(latest.url)) {
      latest.isChildPlaylist = true;
      latest.parentMasterId = childMap.get(latest.url);
    }
  }

  map.set(itemId, latest);
  await saveTabItems(tabId, map);
}

/* ================= Media Recording ================= */

async function recordMedia(tabId, entry) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const normalized = normalizeMediaUrl(entry.url);
  if (!normalized || !/^https?:\/\//i.test(normalized)) return;

  const id = hashString(`${normalized}`);
  const map = await loadTabItems(tabId);
  const existing = map.get(id);
  const tabMeta = await loadTabMeta(tabId);
  const childMap = tabChildToMaster.get(tabId);

  const merged = {
    id,
    url: normalized,
    kind: entry.kind || existing?.kind || 'video',
    contentType: entry.contentType || existing?.contentType || '',
    size: Number.isFinite(entry.size) && entry.size > 0 ? entry.size : (existing?.size || 0),
    filename: entry.filename || existing?.filename || getUrlFilename(normalized),
    pageTitle: cleanVideoTitle(entry.pageTitle) || cleanVideoTitle(existing?.pageTitle) || cleanVideoTitle(tabMeta.title) || '',
    pageUrl: entry.pageUrl || existing?.pageUrl || tabMeta.url || '',
    referer: entry.referer || existing?.referer || tabMeta.url || '',
    origin: entry.origin || existing?.origin || '',
    duration: entry.duration || existing?.duration || 0,
    totalDuration: existing?.totalDuration || 0,
    segmentCount: existing?.segmentCount || 0,
    variantCount: existing?.variantCount || 0,
    hlsRole: existing?.hlsRole || '',
    probeState: existing?.probeState || '',
    isChildPlaylist: Boolean(existing?.isChildPlaylist || (childMap && childMap.has(normalized))),
    parentMasterId: existing?.parentMasterId || (childMap ? childMap.get(normalized) : null) || null,
    isLive: Boolean(existing?.isLive),
    isFmp4: Boolean(existing?.isFmp4),
    encrypted: Boolean(existing?.encrypted),
    unsupportedDrm: Boolean(existing?.unsupportedDrm),
    width: entry.width || existing?.width || 0,
    height: entry.height || existing?.height || 0,
    maxWidth: existing?.maxWidth || 0,
    maxHeight: existing?.maxHeight || 0,
    maxBandwidth: existing?.maxBandwidth || 0,
    displayArea: Math.max(entry.displayArea || 0, existing?.displayArea || 0),
    isMainVideo: Boolean(entry.isMainVideo || existing?.isMainVideo),
    isPlaying: Boolean(entry.isPlaying || existing?.isPlaying),
    source: entry.source || existing?.source || 'network',
    timestamp: existing ? existing.timestamp : Date.now()
  };

  if (existing?.kind === 'hls' || entry.kind === 'hls') {
    merged.kind = 'hls';
  } else if (existing?.kind === 'dash' || entry.kind === 'dash') {
    merged.kind = 'dash';
  }

  map.set(id, merged);
  await saveTabItems(tabId, map);

  // Trigger background probe for newly discovered HLS playlists
  if (merged.kind === 'hls' && !merged.probeState) {
    probeHlsPlaylist(tabId, id, normalized, merged.referer, merged.origin);
  }
}

function clearTabState(tabId) {
  tabMediaCache.delete(tabId);
  tabVideoHintCache.delete(tabId);
  tabProbedUrls.delete(tabId);
  tabChildToMaster.delete(tabId);
  tabSegmentActivity.delete(tabId);
  tabHostSegmentHits.delete(tabId);
  chrome.storage.session.remove([storageKey(tabId), hintKey(tabId)]).catch(() => {});
  updateBadge(tabId, []);
}

// 1. Capture outgoing request headers (Referer / Origin)
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0 || !/^https?:\/\//i.test(details.url)) return;
    const referer = getHeaderValue(details.requestHeaders, 'referer');
    const origin = getHeaderValue(details.requestHeaders, 'origin');
    if (referer || origin) {
      REQUEST_HEADER_CACHE.set(details.requestId, { referer, origin });
      if (REQUEST_HEADER_CACHE.size > 600) {
        const firstKey = REQUEST_HEADER_CACHE.keys().next().value;
        REQUEST_HEADER_CACHE.delete(firstKey);
      }
    }
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders']
);

// 2. Capture response headers, classify media, and track active segment bursts
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || !/^https?:\/\//i.test(details.url)) return;
    if (details.statusCode >= 400) return;

    const contentType = getHeaderValue(details.responseHeaders, 'content-type');
    const contentLengthRaw = getHeaderValue(details.responseHeaders, 'content-length');
    const contentRangeRaw = getHeaderValue(details.responseHeaders, 'content-range');
    const kind = classifyMedia(details.url, contentType);

    if (!kind) {
      REQUEST_HEADER_CACHE.delete(details.requestId);
      return;
    }

    if (kind === 'segment') {
      recordSegmentActivity(details.tabId, details.url);
    }

    let size = parseInt(contentLengthRaw, 10) || 0;
    if (contentRangeRaw) {
      const m = /\/(\d+)$/.exec(contentRangeRaw);
      if (m) {
        const total = parseInt(m[1], 10);
        if (total > size) size = total;
      }
    }

    const reqHeaders = REQUEST_HEADER_CACHE.get(details.requestId) || {};
    REQUEST_HEADER_CACHE.delete(details.requestId);

    const initiator = details.initiator || '';
    recordMedia(details.tabId, {
      url: details.url,
      kind,
      contentType: contentType.split(';')[0].trim(),
      size,
      referer: reqHeaders.referer || initiator,
      origin: reqHeaders.origin || '',
      source: 'network'
    });
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

chrome.webRequest.onErrorOccurred.addListener(
  (details) => REQUEST_HEADER_CACHE.delete(details.requestId),
  { urls: ['<all_urls>'] }
);

// 3. Track tab metadata & clear on full navigation / close
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    clearTabState(tabId);
    tabMetaCache.delete(tabId);
    chrome.storage.session.remove(metaKey(tabId)).catch(() => {});
  }
  if (tab?.title || tab?.url) {
    saveTabMeta(tabId, { title: tab.title || '', url: tab.url || '' });
    if (tab.title) {
      backfillTabTitles(tabId, tab.title);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMetaCache.delete(tabId);
  chrome.storage.session.remove(metaKey(tabId)).catch(() => {});
  clearTabState(tabId);
});

// 4. Offscreen background download document manager
const BG_JOBS_KEY = 'grabix_bg_jobs';
const PENDING_SAVES_KEY = 'grabix_pending_saves';
const OFFSCREEN_URL = 'offscreen/offscreen.html';
let creatingOffscreen = null;
let bgJobsCache = [];
// Map<downloadId, { jobId, filename, expectedSize }>
const pendingSaves = new Map();

async function savePendingSaves() {
  try {
    const obj = Object.fromEntries(pendingSaves.entries());
    await chrome.storage.session.set({ [PENDING_SAVES_KEY]: obj });
  } catch {
    // ignore
  }
}

async function getPendingSave(downloadId) {
  if (pendingSaves.has(downloadId)) return pendingSaves.get(downloadId);
  try {
    const data = await chrome.storage.session.get(PENDING_SAVES_KEY);
    const saved = data[PENDING_SAVES_KEY] || {};
    if (saved[downloadId]) {
      pendingSaves.set(downloadId, saved[downloadId]);
      return saved[downloadId];
    }
  } catch {
    // ignore
  }
  return null;
}

// Verify every Chrome download initiated from an OPFS job truly saved non-empty bytes
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta?.state?.current) return;
  const state = delta.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;

  const info = await getPendingSave(delta.id);
  if (!info) return;

  pendingSaves.delete(delta.id);
  await savePendingSaves();

  let success = false;
  let errorMsg = '';

  if (state === 'complete') {
    const [dlItem] = await chrome.downloads.search({ id: delta.id }).catch(() => []);
    const actualSize = dlItem ? (dlItem.fileSize >= 0 ? dlItem.fileSize : dlItem.bytesReceived || 0) : 0;
    const exists = dlItem ? dlItem.exists !== false : false;
    if (exists && actualSize > 0) {
      success = true;
    } else {
      errorMsg = 'File tersimpan kosong (0 byte). Coba klik Simpan lagi.';
    }
  } else {
    errorMsg = delta.error?.current
      ? `Unduhan dibatalkan/gagal (${delta.error.current}).`
      : 'Penyimpanan dibatalkan atau terputus.';
  }

  const exists = await hasOffscreenDocument();
  if (exists) {
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'BG_FINISH_SAVE',
      jobId: info.jobId,
      success,
      error: errorMsg
    }).catch(() => {});
  } else if (success) {
    bgJobsCache = bgJobsCache.filter((j) => j.id !== info.jobId);
    chrome.storage.session.set({ [BG_JOBS_KEY]: bgJobsCache }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'BG_JOBS_UPDATED', jobs: bgJobsCache }).catch(() => {});
  }

  // Notify open popup if any
  chrome.runtime.sendMessage({
    type: 'BG_SAVE_RESULT',
    jobId: info.jobId,
    filename: info.filename,
    success,
    error: errorMsg
  }).catch(() => {});
});

async function hasOffscreenDocument() {
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['BLOBS'],
    justification: 'Download and transmux HLS video streams to MP4 in the background.'
  }).catch((err) => {
    // Ignore if already created concurrently
    if (!String(err?.message || '').includes('single offscreen')) {
      throw err;
    }
  }).finally(() => {
    creatingOffscreen = null;
  });
  await creatingOffscreen;
  const saved = await loadSavedBgJobs();
  if (saved.some((j) => j.state === 'ready' && j.opfsName)) {
    chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'BG_HYDRATE_JOBS',
      jobs: saved
    }).catch(() => {});
  }
}

async function loadSavedBgJobs() {
  if (bgJobsCache.length > 0) return bgJobsCache;
  try {
    const data = await chrome.storage.session.get(BG_JOBS_KEY);
    if (Array.isArray(data[BG_JOBS_KEY])) {
      bgJobsCache = data[BG_JOBS_KEY];
    }
  } catch {
    // ignore
  }
  return bgJobsCache;
}

// 5. Runtime messaging API
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Ignore messages explicitly targeted at the offscreen document
  if (message?.target === 'offscreen') return false;

  (async () => {
    switch (message?.type) {
      case 'BG_JOBS_UPDATED': {
        if (Array.isArray(message.jobs)) {
          bgJobsCache = message.jobs;
          chrome.storage.session.set({ [BG_JOBS_KEY]: bgJobsCache }).catch(() => {});
        }
        sendResponse({ ok: true });
        break;
      }

      case 'BG_START_HLS_JOB': {
        await ensureOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'BG_START_HLS_JOB',
          job: message.job
        });
        sendResponse(res || { ok: true });
        break;
      }

      case 'BG_GET_JOBS': {
        const exists = await hasOffscreenDocument();
        if (exists) {
          const res = await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'BG_GET_JOBS'
          }).catch(() => null);
          if (res?.ok && (res.jobs?.length > 0 || bgJobsCache.length === 0)) {
            bgJobsCache = res.jobs || [];
            sendResponse(res);
            break;
          }
        }
        const saved = await loadSavedBgJobs();
        sendResponse({ ok: true, jobs: saved });
        break;
      }

      case 'BG_SAVE_JOB': {
        await ensureOffscreenDocument();
        const prep = await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'BG_PREPARE_SAVE_URL',
          jobId: message.jobId
        });
        if (!prep?.ok || !prep.blobUrl) {
          sendResponse({ ok: false, error: prep?.error || 'Gagal menyiapkan file.' });
          break;
        }
        try {
          const safeFilename = (prep.filename || 'grabix-video.mp4').replace(/^[\\/]+/, '');
          const downloadId = await chrome.downloads.download({
            url: prep.blobUrl,
            filename: safeFilename,
            conflictAction: 'uniquify',
            saveAs: false
          });
          pendingSaves.set(downloadId, {
            jobId: message.jobId,
            filename: safeFilename,
            expectedSize: prep.expectedSize || 0
          });
          await savePendingSaves();
          sendResponse({ ok: true, downloadId, filename: safeFilename });
        } catch (err) {
          await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'BG_FINISH_SAVE',
            jobId: message.jobId,
            success: false,
            error: String(err?.message || err)
          }).catch(() => {});
          sendResponse({ ok: false, error: String(err?.message || err) });
        }
        break;
      }

      case 'BG_PAUSE_JOB':
      case 'BG_RESUME_JOB':
      case 'BG_CANCEL_JOB':
      case 'BG_REMOVE_JOB':
      case 'BG_CLEAR_FINISHED': {
        const exists = await hasOffscreenDocument();
        if (exists) {
          const res = await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: message.type,
            jobId: message.jobId
          }).catch(() => null);
          sendResponse(res || { ok: true });
        } else {
          if (message.type === 'BG_REMOVE_JOB') {
            bgJobsCache = bgJobsCache.filter((j) => j.id !== message.jobId);
            chrome.storage.session.set({ [BG_JOBS_KEY]: bgJobsCache }).catch(() => {});
          } else if (message.type === 'BG_CLEAR_FINISHED') {
            bgJobsCache = bgJobsCache.filter((j) => !['ready', 'error', 'cancelled'].includes(j.state));
            chrome.storage.session.set({ [BG_JOBS_KEY]: bgJobsCache }).catch(() => {});
          }
          sendResponse({ ok: true });
        }
        break;
      }

      case 'CONTENT_MEDIA_FOUND': {
        const tabId = sender.tab?.id;
        if (typeof tabId === 'number') {
          const isTop = message.isTopFrame !== false && sender.frameId === 0;
          const bestTitle = isTop ? cleanVideoTitle(message.pageTitle || '') : '';
          if (bestTitle) {
            await saveTabMeta(tabId, { title: bestTitle, url: message.pageUrl || '' });
            await backfillTabTitles(tabId, bestTitle);
          }
          if (message.mainVideoHint) {
            tabVideoHintCache.set(tabId, message.mainVideoHint);
            chrome.storage.session.set({ [hintKey(tabId)]: message.mainVideoHint }).catch(() => {});
          }
          if (Array.isArray(message.items)) {
            for (const item of message.items) {
              const kind = classifyMedia(item.url, item.contentType || '');
              if (!kind) continue;
              await recordMedia(tabId, {
                url: item.url,
                kind,
                pageTitle: bestTitle,
                pageUrl: message.pageUrl || '',
                referer: message.pageUrl || '',
                duration: item.duration || 0,
                width: item.width || 0,
                height: item.height || 0,
                displayArea: item.displayArea || 0,
                isMainVideo: Boolean(item.isMainVideo),
                isPlaying: Boolean(item.isPlaying),
                source: 'dom'
              });
            }
          }
        }
        sendResponse({ ok: true });
        break;
      }

      case 'GET_TAB_MEDIA': {
        const tabId = message.tabId;
        const map = await loadTabItems(tabId);
        const videoHint = await loadTabHint(tabId);
        let tabMeta = await loadTabMeta(tabId);
        if (!cleanVideoTitle(tabMeta.title) && typeof tabId === 'number' && tabId >= 0) {
          try {
            const tab = await chrome.tabs.get(tabId);
            if (tab?.title) {
              tabMeta = await saveTabMeta(tabId, { title: tab.title, url: tab.url || '' });
            }
          } catch {
            // ignore
          }
        }
        const fallbackTitle = cleanVideoTitle(tabMeta.title);
        if (fallbackTitle) {
          await backfillTabTitles(tabId, fallbackTitle);
        }
        const list = Array.from(map.values())
          .map((item) => enrichItemWithRuntimeSignals(tabId, item))
          .sort((a, b) => b.timestamp - a.timestamp);
        sendResponse({ ok: true, items: list, videoHint });
        break;
      }

      case 'CLEAR_TAB_MEDIA': {
        clearTabState(message.tabId);
        sendResponse({ ok: true });
        break;
      }

      case 'DOWNLOAD_DIRECT': {
        const { url, filename } = message;
        if (!url) {
          sendResponse({ ok: false, error: 'URL kosong' });
          return;
        }
        const downloadId = await chrome.downloads.download({
          url,
          filename: filename || undefined,
          saveAs: false
        });
        sendResponse({ ok: true, downloadId });
        break;
      }

      case 'OPEN_HLS_DOWNLOADER': {
        const payload = message.item;
        const key = `hls_job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        await chrome.storage.session.set({ [key]: payload });
        const url = chrome.runtime.getURL(`ui/downloader.html?job=${encodeURIComponent(key)}`);
        await chrome.tabs.create({ url });
        sendResponse({ ok: true, key });
        break;
      }

      case 'APPLY_HEADER_RULE': {
        const ruleId = await applyHeaderRule(message.host, message.referer, message.origin);
        sendResponse({ ok: true, ruleId });
        break;
      }

      case 'CLEAR_HEADER_RULE': {
        await clearHeaderRule(message.ruleId);
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: String(err?.message || err) });
  });
  return true;
});
