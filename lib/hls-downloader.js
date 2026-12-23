/**
 * GRABIX HLS segment downloader & stream assembler.
 * Features:
 * - Concurrent downloading with configurable pool size
 * - Automatic retry with exponential backoff (429/5xx/network errors)
 * - Pause / Resume / Cancel support
 * - Streaming write directly to disk via File System Access API (fallback: Blob download)
 * - Standard non-DRM AES-128 HLS decryption via Web Crypto API (explicitly rejects DRM)
 */

function hexToBytes(hex) {
  const clean = (hex || '').replace(/^0x/i, '').padStart(32, '0');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = parseInt(clean.substr(i * 2, 2), 16) || 0;
  }
  return bytes;
}

function sequenceToIv(seq) {
  const iv = new Uint8Array(16);
  let n = BigInt(seq || 0);
  for (let i = 15; i >= 0; i--) {
    iv[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return iv;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class HlsDownloadEngine {
  constructor(playlist, options = {}) {
    this.playlist = playlist;
    this.concurrency = Math.max(1, Math.min(12, options.concurrency || 6));
    this.maxRetries = options.maxRetries ?? 3;
    this.onProgress = options.onProgress || (() => {});
    this.onSegmentState = options.onSegmentState || (() => {});
    this.onStatus = options.onStatus || (() => {});

    this.paused = false;
    this.cancelled = false;
    this.abortController = new AbortController();
    this.keyCache = new Map();
    this.pauseWaiters = [];
  }

  pause() {
    this.paused = true;
    this.onStatus('Dijeda');
  }

  resume() {
    this.paused = false;
    this.onStatus('Mengunduh...');
    while (this.pauseWaiters.length > 0) {
      const resolve = this.pauseWaiters.shift();
      resolve();
    }
  }

  cancel() {
    this.cancelled = true;
    this.paused = false;
    this.abortController.abort();
    while (this.pauseWaiters.length > 0) {
      const resolve = this.pauseWaiters.shift();
      resolve();
    }
    this.onStatus('Dibatalkan');
  }

  async waitIfPaused() {
    while (this.paused && !this.cancelled) {
      await new Promise((resolve) => this.pauseWaiters.push(resolve));
    }
  }

  async fetchWithRetry(url, byteRange = null) {
    let lastError = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');
      await this.waitIfPaused();
      if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');

      const headers = {};
      if (byteRange) {
        headers.Range = `bytes=${byteRange.offset}-${byteRange.end}`;
      }

      try {
        const res = await fetch(url, {
          headers,
          signal: this.abortController.signal,
          credentials: 'include'
        });

        if (!res.ok) {
          const retryable = res.status === 429 || res.status >= 500;
          if (!retryable || attempt === this.maxRetries) {
            throw new Error(`HTTP ${res.status}`);
          }
          await sleep(400 * Math.pow(2, attempt));
          continue;
        }

        const buffer = await res.arrayBuffer();
        return new Uint8Array(buffer);
      } catch (err) {
        if (err.name === 'AbortError' || this.cancelled) throw err;
        lastError = err;
        if (attempt === this.maxRetries) break;
        await sleep(400 * Math.pow(2, attempt));
      }
    }
    throw lastError || new Error('Gagal mengunduh segmen');
  }

  async getCryptoKey(keyUri) {
    if (this.keyCache.has(keyUri)) {
      return this.keyCache.get(keyUri);
    }
    const raw = await this.fetchWithRetry(keyUri);
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      raw,
      { name: 'AES-CBC' },
      false,
      ['decrypt']
    );
    this.keyCache.set(keyUri, cryptoKey);
    return cryptoKey;
  }

  async decryptIfNeeded(segment, data) {
    if (!segment.encryption || segment.encryption.method !== 'AES-128') {
      return data;
    }
    const key = await this.getCryptoKey(segment.encryption.uri);
    const iv = segment.encryption.iv
      ? hexToBytes(segment.encryption.iv)
      : sequenceToIv(segment.sequence);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-CBC', iv },
      key,
      data
    );
    return new Uint8Array(plain);
  }

  /**
   * Run download and write output to either a FileSystemWritableFileStream
   * or collect into a Blob for download.
   */
  async start({ writable = null, filename = 'grabix-video.ts' } = {}) {
    if (this.playlist.unsupportedDrm) {
      throw new Error(this.playlist.drmReason || 'Stream DRM tidak didukung.');
    }

    const segments = this.playlist.segments || [];
    if (segments.length === 0) {
      throw new Error('Playlist tidak memiliki segmen video.');
    }

    const total = segments.length;
    const outputExt = this.playlist.isFmp4 ? '.mp4' : '.ts';
    const mimeType = this.playlist.isFmp4 ? 'video/mp4' : 'video/mp2t';

    const startTime = Date.now();
    let completed = 0;
    let failed = 0;
    let totalBytes = 0;
    let nextFetchIndex = 0;
    let nextWriteIndex = 0;

    // Buffer downloaded segments so we always write in exact sequential order
    const readyBuffer = new Map();
    const collectedChunks = writable ? null : [];
    let writeChain = Promise.resolve();

    const emitProgress = () => {
      const elapsedSec = Math.max(0.25, (Date.now() - startTime) / 1000);
      const speed = totalBytes / elapsedSec;
      const done = completed + failed;
      const remaining = Math.max(0, total - done);
      const avgPerSeg = done > 0 ? elapsedSec / done : 0;
      const etaSec = remaining * avgPerSeg;

      this.onProgress({
        completed,
        failed,
        total,
        percent: Math.round((done / total) * 100),
        bytes: totalBytes,
        speed,
        etaSec
      });
    };

    const flushReady = async () => {
      while (readyBuffer.has(nextWriteIndex)) {
        const chunk = readyBuffer.get(nextWriteIndex);
        readyBuffer.delete(nextWriteIndex);
        if (chunk && chunk.byteLength > 0) {
          if (writable) {
            await writable.write(chunk);
          } else {
            collectedChunks.push(chunk);
          }
        }
        nextWriteIndex++;
      }
    };

    const queueFlush = () => {
      writeChain = writeChain.then(flushReady);
      return writeChain;
    };

    // Write init segment first for fMP4 HLS streams
    if (this.playlist.initMap?.url) {
      this.onStatus('Mengunduh init segment...');
      const initBytes = await this.fetchWithRetry(
        this.playlist.initMap.url,
        this.playlist.initMap.byteRange
      );
      totalBytes += initBytes.byteLength;
      if (writable) {
        await writable.write(initBytes);
      } else {
        collectedChunks.push(initBytes);
      }
    }

    this.onStatus('Mengunduh segmen...');
    emitProgress();

    const worker = async () => {
      while (!this.cancelled) {
        const idx = nextFetchIndex++;
        if (idx >= total) return;

        const seg = segments[idx];
        this.onSegmentState(idx, 'downloading');

        try {
          await this.waitIfPaused();
          if (this.cancelled) return;

          const rawBytes = await this.fetchWithRetry(seg.url, seg.byteRange);
          const data = await this.decryptIfNeeded(seg, rawBytes);

          if (this.cancelled) return;

          totalBytes += data.byteLength;
          completed++;
          readyBuffer.set(idx, data);
          this.onSegmentState(idx, 'done');
          emitProgress();
          await queueFlush();
        } catch (err) {
          if (this.cancelled || err.name === 'AbortError') return;
          failed++;
          readyBuffer.set(idx, new Uint8Array(0));
          this.onSegmentState(idx, 'error', err.message);
          emitProgress();
          await queueFlush();
        }
      }
    };

    const workers = Array.from({ length: Math.min(this.concurrency, total) }, () => worker());
    await Promise.all(workers);
    await writeChain;

    if (this.cancelled) {
      if (writable) {
        try { await writable.abort(); } catch {}
      }
      return { cancelled: true, completed, failed, total, bytes: totalBytes };
    }

    if (writable) {
      await writable.close();
      this.onStatus('Selesai disimpan ke disk!');
      return { savedToDisk: true, completed, failed, total, bytes: totalBytes, ext: outputExt };
    }

    const blob = new Blob(collectedChunks, { type: mimeType });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);

    this.onStatus('Selesai!');
    return { savedToDisk: false, completed, failed, total, bytes: totalBytes, ext: outputExt };
  }
}
