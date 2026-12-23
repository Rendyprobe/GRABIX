/**
 * GRABIX HLS (.m3u8) parser.
 * Supports Master Playlists (quality variants, audio groups) and Media Playlists
 * (segments, EXT-X-MAP init segments for fMP4, EXT-X-BYTERANGE, live detection).
 */

function parseAttributes(attrString) {
  const attrs = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let match;
  while ((match = regex.exec(attrString)) !== null) {
    const key = match[1].toUpperCase();
    const val = match[3] !== undefined ? match[3] : match[2];
    attrs[key] = val.trim();
  }
  return attrs;
}

function resolveUrl(baseUrl, target) {
  if (!target) return '';
  try {
    return new URL(target.trim(), baseUrl).toString();
  } catch {
    return target.trim();
  }
}

function parseByteRange(rangeStr, prevEnd = 0) {
  if (!rangeStr) return null;
  const parts = rangeStr.split('@');
  const length = parseInt(parts[0], 10);
  if (!Number.isFinite(length) || length <= 0) return null;
  const offset = parts[1] !== undefined ? parseInt(parts[1], 10) : prevEnd;
  if (!Number.isFinite(offset) || offset < 0) return null;
  return { offset, length, end: offset + length - 1 };
}

/**
 * Parse raw M3U8 text into a structured object.
 */
export function parseM3u8(text, baseUrl) {
  if (!text || typeof text !== 'string') {
    throw new Error('Isi playlist M3U8 kosong.');
  }

  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const firstNonEmpty = lines.find((l) => l.trim().length > 0)?.trim() || '';
  if (!firstNonEmpty.startsWith('#EXTM3U')) {
    throw new Error('Bukan file playlist HLS (#EXTM3U) yang valid.');
  }

  const isMaster = lines.some((l) => l.trim().startsWith('#EXT-X-STREAM-INF'));

  if (isMaster) {
    return parseMasterPlaylist(lines, baseUrl);
  }
  return parseMediaPlaylist(lines, baseUrl);
}

function parseMasterPlaylist(lines, baseUrl) {
  const variants = [];
  const audioTracks = [];
  let pendingStreamInf = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE === 'AUDIO' && attrs.URI) {
        audioTracks.push({
          groupId: attrs['GROUP-ID'] || '',
          name: attrs.NAME || attrs.LANGUAGE || 'Audio',
          language: attrs.LANGUAGE || '',
          isDefault: attrs.DEFAULT === 'YES',
          uri: resolveUrl(baseUrl, attrs.URI)
        });
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const res = attrs.RESOLUTION || '';
      let width = 0;
      let height = 0;
      if (res.includes('x')) {
        const [w, h] = res.split('x').map((n) => parseInt(n, 10));
        width = Number.isFinite(w) ? w : 0;
        height = Number.isFinite(h) ? h : 0;
      }
      pendingStreamInf = {
        bandwidth: parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0,
        resolution: res,
        width,
        height,
        codecs: attrs.CODECS || '',
        frameRate: attrs['FRAME-RATE'] ? parseFloat(attrs['FRAME-RATE']) : 0,
        audioGroup: attrs.AUDIO || ''
      };
      continue;
    }

    if (!line.startsWith('#') && pendingStreamInf) {
      variants.push({
        ...pendingStreamInf,
        url: resolveUrl(baseUrl, line),
        label: pendingStreamInf.height
          ? `${pendingStreamInf.height}p`
          : pendingStreamInf.bandwidth
            ? `${Math.round(pendingStreamInf.bandwidth / 1000)} kbps`
            : 'Default'
      });
      pendingStreamInf = null;
    }
  }

  // Sort highest quality first
  variants.sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height;
    return b.bandwidth - a.bandwidth;
  });

  return {
    type: 'master',
    url: baseUrl,
    variants,
    audioTracks
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  const segments = [];
  let targetDuration = 0;
  let mediaSequence = 0;
  let ended = false;
  let initMap = null;
  let encryption = null;
  let unsupportedDrm = false;
  let drmReason = '';

  let pendingDuration = 0;
  let pendingTitle = '';
  let pendingByteRange = null;
  let prevByteRangeEnd = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      ended = true;
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        initMap = {
          url: resolveUrl(baseUrl, attrs.URI),
          byteRange: attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : null
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      const keyFormat = (attrs.KEYFORMAT || '').toLowerCase();

      if (method === 'NONE') {
        encryption = null;
      } else if (
        method.includes('SAMPLE-AES') ||
        keyFormat.includes('widevine') ||
        keyFormat.includes('fairplay') ||
        keyFormat.includes('playready') ||
        (keyFormat && keyFormat !== 'identity')
      ) {
        unsupportedDrm = true;
        drmReason = `Stream ini memakai proteksi ${method}${keyFormat ? ` (${keyFormat})` : ''} / DRM yang tidak didukung.`;
      } else if (method === 'AES-128') {
        encryption = {
          method: 'AES-128',
          uri: resolveUrl(baseUrl, attrs.URI || ''),
          iv: attrs.IV || null
        };
      } else {
        unsupportedDrm = true;
        drmReason = `Metode enkripsi ${method} belum didukung.`;
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const info = line.slice('#EXTINF:'.length);
      const commaIdx = info.indexOf(',');
      pendingDuration = parseFloat(commaIdx >= 0 ? info.slice(0, commaIdx) : info) || 0;
      pendingTitle = commaIdx >= 0 ? info.slice(commaIdx + 1).trim() : '';
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), prevByteRangeEnd);
      if (pendingByteRange) {
        prevByteRangeEnd = pendingByteRange.end + 1;
      }
      continue;
    }

    if (!line.startsWith('#')) {
      const segUrl = resolveUrl(baseUrl, line);
      const index = segments.length;
      segments.push({
        index,
        sequence: mediaSequence + index,
        url: segUrl,
        duration: pendingDuration,
        title: pendingTitle,
        byteRange: pendingByteRange,
        encryption: encryption ? { ...encryption } : null
      });
      pendingDuration = 0;
      pendingTitle = '';
      pendingByteRange = null;
    }
  }

  const totalDuration = segments.reduce((sum, s) => sum + (s.duration || 0), 0);
  const isFmp4 = Boolean(initMap) || segments.some((s) => /\.(m4s|mp4|cmfv|cmfa)(\?|$)/i.test(s.url));

  return {
    type: 'media',
    url: baseUrl,
    targetDuration,
    mediaSequence,
    isLive: !ended,
    isFmp4,
    initMap,
    segments,
    totalDuration,
    encrypted: Boolean(encryption) || segments.some((s) => Boolean(s.encryption)),
    unsupportedDrm,
    drmReason
  };
}
