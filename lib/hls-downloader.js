/**
 * GRABIX HLS segment downloader & stream assembler.
 * Features:
 * - Concurrent downloading with configurable pool size
 * - Automatic retry with exponential backoff (429/5xx/network errors)
 * - Pause / Resume / Cancel support
 * - Built-in MPEG-TS → MP4 transmuxing via bundled mux.js (no re-encoding)
 *   with automatic fallback to .ts if a stream cannot be transmuxed
 * - Pure-JS fMP4 seek-index finalization (`mfra`/`tfra`/`mfro` + durations + `mfhd`)
 * - Streaming write directly to OPFS or FileSystemWritableFileStream
 *   (no automatic file-manager popup until user explicitly clicks Simpan)
 * - Standard non-DRM AES-128 HLS decryption via Web Crypto API (rejects DRM)
 */

import { Mp4SeekIndexBuilder } from './mp4-seek-fix.js';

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

function createTsToMp4Transmuxer() {
  const Transmuxer = globalThis.muxjs?.mp4?.Transmuxer;
  if (typeof Transmuxer !== 'function') return null;

  const transmuxer = new Transmuxer({
    keepOriginalTimestamps: false,
    remux: true
  });

  let wroteInit = false;
  let pendingChunks = [];
  let emittedBytes = 0;

  transmuxer.on('data', (segment) => {
    if (!wroteInit && segment.initSegment && segment.initSegment.byteLength > 0) {
      const initCopy = new Uint8Array(segment.initSegment.byteLength);
      initCopy.set(segment.initSegment);
      pendingChunks.push(initCopy);
      emittedBytes += initCopy.byteLength;
      wroteInit = true;
    }
    if (segment.data && segment.data.byteLength > 0) {
      const dataCopy = new Uint8Array(segment.data.byteLength);
      dataCopy.set(segment.data);
      pendingChunks.push(dataCopy);
      emittedBytes += dataCopy.byteLength;
    }
  });

  return {
    push(tsBytes) {
      if (!tsBytes || tsBytes.byteLength === 0) return [];
      pendingChunks = [];
      transmuxer.push(tsBytes);
      transmuxer.flush();
      const out = pendingChunks;
      pendingChunks = [];
      return out;
    },
    getEmittedBytes() {
      return emittedBytes;
    },
    dispose() {
      try { transmuxer.dispose?.(); } catch { /* ignore */ }
    }
  };
}

export class HlsDownloadEngine {
  constructor(playlist, options = {}) {
    this.playlist = playlist;
    this.concurrency = Math.max(1, Math.min(12, options.concurrency || 6));
    this.maxRetries = options.maxRetries ?? 3;
    this.transmuxToMp4 = options.transmuxToMp4 !== false;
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

  async fetchWithRetry(url, byteRange = null, extraRetries = 0) {
    let lastError = null;
    const totalAttempts = this.maxRetries + extraRetries;
    for (let attempt = 0; attempt <= totalAttempts; attempt++) {
      if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');
      await this.waitIfPaused();
      if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');

      const headers = {};
      if (byteRange) {
        headers.Range = `bytes=${byteRange.offset}-${byteRange.end}`;
      }

      const reqController = new AbortController();
      const onParentAbort = () => reqController.abort();
      this.abortController.signal.addEventListener('abort', onParentAbort, { once: true });
      const timeoutId = setTimeout(() => reqController.abort(), 25000);

      try {
        const res = await fetch(url, {
          headers,
          signal: reqController.signal,
          credentials: 'include'
        });

        if (!res.ok) {
          const retryable = res.status === 403 || res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500;
          if (!retryable || attempt === totalAttempts) {
            throw new Error(`HTTP ${res.status}`);
          }
          await sleep(Math.min(4000, 350 * Math.pow(2, attempt)));
          continue;
        }

        const buffer = await res.arrayBuffer();
        return new Uint8Array(buffer);
      } catch (err) {
        if (this.cancelled || this.abortController.signal.aborted) {
          throw new DOMException('Cancelled', 'AbortError');
        }
        lastError = err?.name === 'AbortError' ? new Error('Timeout mengunduh segmen') : err;
        if (attempt === totalAttempts) break;
        await sleep(Math.min(4000, 350 * Math.pow(2, attempt)));
      } finally {
        clearTimeout(timeoutId);
        this.abortController.signal.removeEventListener('abort', onParentAbort);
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
   * Run download and assemble segments sequentially.
   * - If `writable` is passed (OPFS or disk handle), streams directly to disk.
   * - If `autoDownload` is false (default), returns the assembled Blob instead of
   *   forcing a browser file-manager popup immediately.
   */
  async start({ writable = null, filename = 'grabix-video.mp4', autoDownload = false } = {}) {
    if (this.playlist.unsupportedDrm) {
      throw new Error(this.playlist.drmReason || 'Stream DRM tidak didukung.');
    }

    const segments = this.playlist.segments || [];
    if (segments.length === 0) {
      throw new Error('Playlist tidak memiliki segmen video.');
    }

    const total = segments.length;
    const isFmp4 = Boolean(this.playlist.isFmp4);
    const shouldTransmux = !isFmp4 && this.transmuxToMp4 && typeof globalThis.muxjs?.mp4?.Transmuxer === 'function';
    let transmuxer = shouldTransmux ? createTsToMp4Transmuxer() : null;
    let outputExt = (isFmp4 || transmuxer) ? '.mp4' : '.ts';
    let mimeType = outputExt === '.mp4' ? 'video/mp4' : 'video/mp2t';
    let transmuxFailed = false;
    let rawFallbackBuffer = []; // Only holds up to first 3 TS chunks before committing mode
    let writtenBytes = 0;

    const startTime = Date.now();
    // Track segment indices strictly so no segment can ever be counted as both completed and failed
    const completedIndices = new Set();
    const failedIndices = new Set();
    let downloadedBytes = 0;
    let nextFetchIndex = 0;
    let nextWriteIndex = 0;
    let writeError = null;

    const readyBuffer = new Map();
    const collectedChunks = writable ? null : [];
    const seekIndexer = new Mp4SeekIndexBuilder();
    let writeChain = Promise.resolve();

    const writeChunk = async (chunk) => {
      if (!chunk || chunk.byteLength === 0) return;
      if (outputExt === '.mp4') {
        seekIndexer.feed(chunk);
      }
      writtenBytes += chunk.byteLength;
      if (writable) {
        await writable.write(chunk);
      } else {
        collectedChunks.push(chunk);
      }
    };

    const emitProgress = () => {
      const elapsedSec = Math.max(0.25, (Date.now() - startTime) / 1000);
      const speed = downloadedBytes / elapsedSec;
      const completed = completedIndices.size;
      const failed = failedIndices.size;
      const done = completed + failed;
      const remaining = Math.max(0, total - done);
      const avgPerSeg = done > 0 ? elapsedSec / done : 0;
      const etaSec = remaining * avgPerSeg;

      this.onProgress({
        completed,
        failed,
        total,
        percent: Math.min(100, Math.round((done / total) * 100)),
        bytes: writtenBytes > 0 ? writtenBytes : downloadedBytes,
        speed,
        etaSec,
        ext: outputExt
      });
    };

    const flushReady = async () => {
      while (readyBuffer.has(nextWriteIndex)) {
        const chunk = readyBuffer.get(nextWriteIndex);
        readyBuffer.delete(nextWriteIndex);

        if (chunk && chunk.byteLength > 0) {
          if (transmuxer && !transmuxFailed) {
            try {
              const mp4Chunks = transmuxer.push(chunk);
              if (mp4Chunks.length > 0) {
                rawFallbackBuffer = [];
                for (const mc of mp4Chunks) {
                  await writeChunk(mc);
                }
              } else if (transmuxer.getEmittedBytes() === 0) {
                rawFallbackBuffer.push(chunk);
                if (rawFallbackBuffer.length >= 3 || nextWriteIndex === total - 1) {
                  transmuxFailed = true;
                  transmuxer.dispose();
                  transmuxer = null;
                  outputExt = '.ts';
                  mimeType = 'video/mp2t';
                  for (const rc of rawFallbackBuffer) {
                    await writeChunk(rc);
                  }
                  rawFallbackBuffer = [];
                }
              }
            } catch {
              transmuxFailed = true;
              transmuxer?.dispose();
              transmuxer = null;
              if (writtenBytes === 0) {
                outputExt = '.ts';
                mimeType = 'video/mp2t';
                for (const rc of rawFallbackBuffer) {
                  await writeChunk(rc);
                }
                rawFallbackBuffer = [];
                await writeChunk(chunk);
              }
            }
          } else {
            await writeChunk(chunk);
          }
        }
        nextWriteIndex++;
      }
    };

    // Never poison writeChain; record genuine disk/write errors separately from fetch errors
    const queueFlush = () => {
      writeChain = writeChain.then(flushReady, flushReady).catch((err) => {
        if (!writeError) writeError = err;
      });
      return writeChain;
    };

    // Write init segment first for fMP4 HLS streams
    if (this.playlist.initMap?.url) {
      this.onStatus('Mengunduh init segment...');
      const initBytes = await this.fetchWithRetry(
        this.playlist.initMap.url,
        this.playlist.initMap.byteRange
      );
      downloadedBytes += initBytes.byteLength;
      await writeChunk(initBytes);
    }

    this.onStatus(transmuxer ? 'Mengunduh & transmux ke MP4...' : 'Mengunduh segmen...');
    emitProgress();

    const fetchSegment = async (idx, extraRetries = 0) => {
      const seg = segments[idx];
      this.onSegmentState(idx, 'downloading');

      try {
        await this.waitIfPaused();
        if (this.cancelled) return;

        const rawBytes = await this.fetchWithRetry(seg.url, seg.byteRange, extraRetries);
        const data = await this.decryptIfNeeded(seg, rawBytes);

        if (this.cancelled) return;

        downloadedBytes += data.byteLength;
        failedIndices.delete(idx);
        completedIndices.add(idx);
        readyBuffer.set(idx, data);
        this.onSegmentState(idx, 'done');
        emitProgress();
      } catch (err) {
        if (this.cancelled || err.name === 'AbortError') return;
        if (!completedIndices.has(idx)) {
          failedIndices.add(idx);
        }
        this.onSegmentState(idx, 'error', err.message);
        emitProgress();
        return;
      }

      // Flush outside the fetch try/catch so a write issue can NEVER double-count a segment as failed
      await queueFlush();
    };

    const worker = async () => {
      while (!this.cancelled && !writeError) {
        const idx = nextFetchIndex++;
        if (idx >= total) return;
        await fetchSegment(idx, 0);
      }
    };

    const workers = Array.from({ length: Math.min(this.concurrency, total) }, () => worker());
    await Promise.all(workers);

    // Final low-concurrency retry pass for any genuinely failed segments
    if (!this.cancelled && !writeError && failedIndices.size > 0) {
      const retryQueue = Array.from(failedIndices).sort((a, b) => a - b);
      this.onStatus(`Mencoba ulang ${retryQueue.length} segmen…`);
      const retryWorkers = Array.from({ length: Math.min(2, retryQueue.length) }, async () => {
        while (!this.cancelled && !writeError && retryQueue.length > 0) {
          const idx = retryQueue.shift();
          await fetchSegment(idx, 2);
        }
      });
      await Promise.all(retryWorkers);
    }

    // Mark any still-failed segment slots empty so flushReady can drain the rest in exact order
    for (const idx of failedIndices) {
      if (!readyBuffer.has(idx)) {
        readyBuffer.set(idx, new Uint8Array(0));
      }
    }
    await queueFlush();
    await writeChain;

    if (writeError && !this.cancelled) {
      transmuxer?.dispose();
      transmuxer = null;
      if (writable) {
        try { await writable.abort(); } catch { /* ignore */ }
      }
      throw new Error(`Gagal menulis file: ${writeError.message || writeError}`);
    }

    const completed = completedIndices.size;
    const failed = failedIndices.size;

    // Drain any buffered raw TS chunks if transmuxer never produced output
    if (!this.cancelled && rawFallbackBuffer.length > 0) {
      if (writtenBytes === 0) {
        outputExt = '.ts';
        mimeType = 'video/mp2t';
      }
      for (const rc of rawFallbackBuffer) {
        await writeChunk(rc);
      }
      rawFallbackBuffer = [];
    }

    transmuxer?.dispose();
    transmuxer = null;

    if (this.cancelled) {
      if (writable) {
        try { await writable.abort(); } catch { /* ignore */ }
      }
      return { cancelled: true, completed, failed, total, bytes: writtenBytes || downloadedBytes, ext: outputExt };
    }

    if (writable) {
      let seekIndexed = false;
      if (outputExt === '.mp4' && typeof writable.seek === 'function') {
        try {
          this.onStatus('Membuat indeks seek MP4…');
          const fixResult = await seekIndexer.finalizeWritable(writable, this.playlist.totalDuration || 0);
          seekIndexed = Boolean(fixResult?.indexed);
          writtenBytes += fixResult?.mfraBytes || 0;
        } catch {
          // Never fail the completed download if seek patching isn't supported
        }
      }
      await writable.close();
      this.onStatus('Siap disimpan!');
      return {
        savedToDisk: true,
        completed,
        failed,
        total,
        bytes: writtenBytes || downloadedBytes,
        ext: outputExt,
        mimeType,
        transmuxed: Boolean(shouldTransmux && !transmuxFailed),
        seekIndexed
      };
    }

    let finalChunks = collectedChunks;
    let seekIndexed = false;
    if (outputExt === '.mp4') {
      try {
        const patched = seekIndexer.finalizeChunks(collectedChunks, this.playlist.totalDuration || 0);
        seekIndexed = patched !== collectedChunks;
        finalChunks = patched;
      } catch {
        finalChunks = collectedChunks;
      }
    }

    const blob = new Blob(finalChunks, { type: mimeType });
    if (autoDownload) {
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename.endsWith(outputExt) ? filename : `${filename.replace(/\.(mp4|ts)$/i, '')}${outputExt}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    }

    this.onStatus('Siap disimpan!');
    return {
      savedToDisk: false,
      blob,
      completed,
      failed,
      total,
      bytes: blob.size,
      ext: outputExt,
      mimeType,
      transmuxed: Boolean(shouldTransmux && !transmuxFailed),
      seekIndexed
    };
  }
}
