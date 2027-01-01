/**
 * GRABIX shared media detection, formatting, and helper utilities.
 */

export const HLS_EXTENSIONS = ['.m3u8', '.m3u'];
export const DASH_EXTENSIONS = ['.mpd'];
export const VIDEO_EXTENSIONS = [
  '.mp4', '.webm', '.mkv', '.mov', '.avi', '.flv', '.ogv', '.3gp', '.m4v', '.ts', '.m4s'
];
export const AUDIO_EXTENSIONS = [
  '.mp3', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.flac', '.weba'
];
export const SEGMENT_EXTENSIONS = ['.ts', '.m4s', '.cmfv', '.cmfa', '.fmp4'];

export const HLS_MIME_TYPES = [
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl'
];

export const DASH_MIME_TYPES = [
  'application/dash+xml'
];

/**
 * Extract lowercase pathname from a URL string safely.
 */
export function getUrlPathname(urlStr) {
  try {
    return new URL(urlStr).pathname.toLowerCase();
  } catch {
    return (urlStr || '').split('?')[0].split('#')[0].toLowerCase();
  }
}

/**
 * Extract file extension from a URL.
 */
export function getUrlExtension(urlStr) {
  const pathname = getUrlPathname(urlStr);
  const lastSlash = pathname.lastIndexOf('/');
  const filename = lastSlash >= 0 ? pathname.slice(lastSlash + 1) : pathname;
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return '';
  return filename.slice(dot).toLowerCase();
}

/**
 * Extract readable filename from a URL.
 */
export function getUrlFilename(urlStr) {
  try {
    const u = new URL(urlStr);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1] || u.hostname;
    return decodeURIComponent(last).slice(0, 120);
  } catch {
    return 'media';
  }
}

/**
 * Normalize URL for deduplication (strip fragment, keep query params as tokens matter).
 */
export function normalizeMediaUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    u.hash = '';
    return u.toString();
  } catch {
    return urlStr;
  }
}

/**
 * Determine media category from URL and optional Content-Type header.
 * Returns: 'hls' | 'dash' | 'video' | 'audio' | 'segment' | null
 */
export function classifyMedia(urlStr, contentType = '') {
  if (!urlStr || !/^https?:\/\//i.test(urlStr)) return null;

  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  const ext = getUrlExtension(urlStr);
  const lowerUrl = urlStr.toLowerCase();

  // HLS playlists
  if (
    HLS_MIME_TYPES.includes(ct) ||
    HLS_EXTENSIONS.includes(ext) ||
    /\.m3u8(\?|$|&)/i.test(lowerUrl)
  ) {
    return 'hls';
  }

  // DASH manifests
  if (
    DASH_MIME_TYPES.includes(ct) ||
    DASH_EXTENSIONS.includes(ext)
  ) {
    return 'dash';
  }

  // Raw stream segments (usually hidden when an HLS playlist is present)
  if (
    SEGMENT_EXTENSIONS.includes(ext) ||
    ct === 'video/mp2t' ||
    ct === 'video/iso.segment'
  ) {
    return 'segment';
  }

  // Video files
  if (
    (ct.startsWith('video/') && ct !== 'video/mp2t') ||
    VIDEO_EXTENSIONS.includes(ext)
  ) {
    return 'video';
  }

  // Audio files
  if (
    ct.startsWith('audio/') ||
    AUDIO_EXTENSIONS.includes(ext)
  ) {
    return 'audio';
  }

  return null;
}

/**
 * Format bytes to human-readable string (e.g. 14.2 MB).
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/**
 * Format duration in seconds to HH:MM:SS or MM:SS.
 */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Format speed in bytes/sec.
 */
export function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

/**
 * Format relative time ago.
 */
export function formatTimeAgo(timestamp) {
  const diff = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diff < 5) return 'baru saja';
  if (diff < 60) return `${diff} dtk lalu`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins} mnt lalu`;
  return `${Math.floor(mins / 60)} jam lalu`;
}

const GENERIC_TITLES = new Set([
  'embed', 'player', 'video', 'video player', 'iframe', 'index',
  'watch', 'untitled', 'loading', 'loading...', 'tab baru', 'new tab'
]);

/**
 * Clean a web page or video title for display and filename usage:
 * - Removes leading notification counters like "(2) "
 * - Strips common trailing site suffixes (" - SiteName" / " | SiteName")
 *   when the main title stays descriptive
 * - Rejects generic placeholder titles like "Embed" or "Player"
 */
export function cleanVideoTitle(rawTitle) {
  let t = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';

  // Strip leading unread/notification counters like "(3) Title"
  t = t.replace(/^\(\d+\)\s*/, '').trim();

  // Strip trailing site suffix separated by " - ", " | ", or " — " if prefix stays meaningful
  const suffixMatch = /^(.{10,}?)\s+(?:\||-|—|–)\s+([^|—–-]{2,32})$/.exec(t);
  if (suffixMatch) {
    t = suffixMatch[1].trim();
  }

  if (GENERIC_TITLES.has(t.toLowerCase())) return '';
  return t;
}

/**
 * Sanitize a string to be safe as a download filename.
 */
export function sanitizeFilename(name, fallback = 'grabix-video') {
  const cleaned = cleanVideoTitle(name)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim()
    .slice(0, 100)
    .replace(/[. ]+$/, '');
  return cleaned || fallback;
}

/**
 * Build a safe suggested filename for an item.
 */
export function suggestFilename(item, extOverride = '') {
  const baseTitle = sanitizeFilename(item.pageTitle || getUrlFilename(item.url));
  const rawExt = extOverride || getUrlExtension(item.url) || (item.kind === 'hls' ? '.ts' : '.mp4');
  const ext = rawExt.startsWith('.') ? rawExt : `.${rawExt}`;
  if (baseTitle.toLowerCase().endsWith(ext.toLowerCase())) {
    return baseTitle;
  }
  return `${baseTitle}${ext}`;
}

/**
 * Build a ready-to-paste yt-dlp command with Referer header if available.
 */
export function buildYtDlpCommand(item) {
  const parts = ['yt-dlp'];
  if (item.referer) {
    parts.push(`--referer "${item.referer.replace(/"/g, '\\"')}"`);
  }
  if (item.origin) {
    parts.push(`--add-header "Origin:${item.origin.replace(/"/g, '\\"')}"`);
  }
  const outputName = sanitizeFilename(item.pageTitle || 'video');
  parts.push(`-o "${outputName}.%(ext)s"`);
  parts.push(`"${item.url.replace(/"/g, '\\"')}"`);
  return parts.join(' ');
}

/**
 * Shorten URL for display.
 */
export function getHostname(urlStr) {
  try {
    return new URL(urlStr).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Heuristic check for small hover-preview, thumbnail, or ad clips.
 */
export function isLikelyPreviewUrl(urlStr) {
  if (!urlStr) return false;
  const lower = urlStr.toLowerCase();
  return /(?:preview|hover|thumb|thumbnail|storyboard|sprite|teaser|trailer_sm|mini|muted_preview|ad_?break|doubleclick|googlesyndication|videoplayback.*?(?:mime=image|itag=160))/i.test(lower);
}

/**
 * Get URL origin + directory path prefix for matching HLS playlists with segment bursts.
 */
export function getUrlDirPrefix(urlStr) {
  try {
    const u = new URL(urlStr);
    const idx = u.pathname.lastIndexOf('/');
    const dir = idx >= 0 ? u.pathname.slice(0, idx + 1) : '/';
    return `${u.origin}${dir}`;
  } catch {
    return '';
  }
}

/**
 * Compute a ground-truth-aware heuristic score indicating how likely an item
 * is the page's primary (main) video or HLS head (master playlist).
 */
export function computeMainScore(item, videoHint = null) {
  let score = 0;

  // Strongly demote child variant playlists already grouped under a master head
  if (item.isChildPlaylist) {
    score -= 220;
  }

  // HLS Head (Master Playlist) vs Standalone Media Playlist
  if (item.kind === 'hls') {
    if (item.hlsRole === 'master') {
      score += 135;
      if ((item.variantCount || 0) >= 2) score += 25;
      if ((item.variantCount || 0) >= 4) score += 10;
    } else if (item.hlsRole === 'media') {
      score += 65;
    } else {
      // Not probed yet — moderate priority
      score += 55;
      if (/master|index|playlist|manifest/i.test(item.url || '')) {
        score += 15;
      }
    }

    // Active segment traffic from the same directory/host is a huge live signal
    const hits = item.activeSegmentHits || 0;
    if (hits >= 10) score += 65;
    else if (hits >= 4) score += 40;
    else if (hits >= 1) score += 18;

    // Probed segment count (ads/previews typically have only 1–4 segments)
    const segCount = item.segmentCount || 0;
    if (segCount >= 20) score += 35;
    else if (segCount >= 8) score += 18;
    else if (segCount > 0 && segCount <= 3 && !item.isLive) score -= 50;

    if (item.isLive && hits >= 2) score += 40;
  }

  if (item.kind === 'dash') score += 40;

  // Explicit main DOM flag (for direct HTTP <video src="...mp4">)
  if (item.isMainVideo) score += 95;

  // Resolution bonus (prefer probed maxHeight for HLS, else DOM video height)
  const w = item.maxWidth || item.width || 0;
  const h = item.maxHeight || item.height || 0;
  const area = w * h;
  if (area >= 1280 * 720) score += 48;
  else if (area >= 854 * 480) score += 32;
  else if (area >= 640 * 360) score += 20;
  else if (area > 0 && area < 300 * 200) score -= 40;

  // Visual player area on screen
  if (item.displayArea >= 200000) score += 30;
  else if (item.displayArea >= 80000) score += 15;
  else if (item.displayArea > 0 && item.displayArea < 30000) score -= 30;

  // Real probed duration (totalDuration) or DOM duration
  const dur = item.totalDuration || item.duration || 0;
  if (dur >= 180) score += 55;
  else if (dur >= 60) score += 38;
  else if (dur >= 20) score += 18;
  else if (dur > 0 && dur < 15) score -= 65; // short ad / preview

  // File size bonus / tiny clip penalty (for direct files)
  if (item.kind !== 'hls' && item.kind !== 'dash') {
    if (item.size >= 10 * 1024 * 1024) score += 36;
    else if (item.size >= 2 * 1024 * 1024) score += 20;
    else if (item.size > 0 && item.size < 300 * 1024) score -= 38;
  }

  // Correlate with the page's main <video> hint (especially for blob:/MSE players!)
  if (videoHint) {
    if (videoHint.isBlob) {
      if (item.kind === 'hls' || item.kind === 'dash') {
        score += 40;
      } else if (item.kind === 'video' && !item.isMainVideo) {
        score -= 25;
      }
    }
    if (videoHint.duration > 15 && dur > 0) {
      const diff = Math.abs(videoHint.duration - dur);
      const tolerance = Math.max(6, videoHint.duration * 0.08);
      if (diff <= tolerance) {
        score += 85; // exact duration match with the main playing video!
      }
    }
  }

  // Currently playing video gets a strong bump
  if (item.isPlaying) score += 35;

  // Penalize obvious preview / ad / storyboard URLs
  if (isLikelyPreviewUrl(item.url)) score -= 75;

  return score;
}

/**
 * Generate a stable short ID for a media URL.
 */
export function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
