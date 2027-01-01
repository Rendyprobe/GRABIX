/**
 * GRABIX Pure-JS Fragmented MP4 (fMP4) Seek Index Fixer
 *
 * `mux.js` and fMP4 HLS streams produce streaming fragmented MP4 files with:
 * - `mvhd.duration = 0xFFFFFFFF` (unknown duration)
 * - Missing `mfra` (`tfra` + `mfro`) random-access seek index
 * - Sometimes duplicate `mfhd.sequence_number` values across video/audio fragments
 *
 * This module inspects top-level box headers (`moov`, `moof`) as chunks stream
 * out to OPFS/disk—buffering only tiny metadata boxes, never `mdat` media data—
 * and generates:
 * 1. In-place patches for `mvhd`, `mehd`, `tkhd`, `mdhd` durations and `mfhd` sequence numbers
 * 2. A spec-compliant ISO/IEC 14496-12 `mfra` box (`tfra` v1 + `mfro`) to append at EOF
 */

function readAscii(bytes, offset, length) {
  let s = '';
  for (let i = 0; i < length; i++) {
    s += String.fromCharCode(bytes[offset + i]);
  }
  return s;
}

function readU32(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  ) >>> 0;
}

function readU24(bytes, offset) {
  return (
    (bytes[offset] << 16) +
    (bytes[offset + 1] << 8) +
    bytes[offset + 2]
  ) >>> 0;
}

function readU64BigInt(bytes, offset) {
  const hi = BigInt(readU32(bytes, offset));
  const lo = BigInt(readU32(bytes, offset + 4));
  return (hi << 32n) | lo;
}

function writeU32(view, offset, value) {
  view.setUint32(offset, value >>> 0, false);
}

function writeU64(view, offset, bigValue) {
  const v = BigInt(bigValue);
  view.setUint32(offset, Number((v >> 32n) & 0xffffffffn), false);
  view.setUint32(offset + 4, Number(v & 0xffffffffn), false);
}

function u32Bytes(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

function u64Bytes(bigValue) {
  const out = new Uint8Array(8);
  writeU64(new DataView(out.buffer), 0, bigValue);
  return out;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

export class Mp4SeekIndexBuilder {
  constructor() {
    this.filePos = 0;

    // Streaming box parser state
    this.headerBuf = new Uint8Array(16);
    this.headerLen = 0;
    this.inBox = false;
    this.boxType = '';
    this.boxStart = 0;
    this.boxRemaining = 0;
    this.boxHeaderSize = 8;
    this.captureBuf = null;
    this.captureOffset = 0;
    this.captureLimit = 512 * 1024; // Safety cap for moov/moof metadata box capture

    // Parsed metadata
    this.hasMoov = false;
    this.mvhd = null; // { offset, version, timescale }
    this.mehd = null; // { offset, version }
    this.tracks = new Map(); // trackId -> track metadata & tfra entries
    this.mfhdOffsets = []; // file offsets of mfhd.sequence_number (uint32)
    this.fragmentCount = 0;
  }

  /**
   * Feed bytes in exact sequential file order as they are written to output.
   */
  feed(chunk) {
    if (!chunk || chunk.byteLength === 0) return;

    let pos = 0;
    const len = chunk.byteLength;

    while (pos < len) {
      if (!this.inBox) {
        // Need at least 8 bytes for standard box header
        if (this.headerLen < 8) {
          const take = Math.min(8 - this.headerLen, len - pos);
          this.headerBuf.set(chunk.subarray(pos, pos + take), this.headerLen);
          this.headerLen += take;
          pos += take;
          this.filePos += take;
          if (this.headerLen < 8) return;
        }

        const size32 = readU32(this.headerBuf, 0);
        const type = readAscii(this.headerBuf, 4, 4);

        if (size32 === 1) {
          // 64-bit largesize box header (16 bytes total)
          if (this.headerLen < 16) {
            const take = Math.min(16 - this.headerLen, len - pos);
            this.headerBuf.set(chunk.subarray(pos, pos + take), this.headerLen);
            this.headerLen += take;
            pos += take;
            this.filePos += take;
            if (this.headerLen < 16) return;
          }
          const size64 = Number(readU64BigInt(this.headerBuf, 8));
          if (size64 < 16) {
            // Invalid box; stop indexing safely
            this.headerLen = 0;
            return;
          }
          this.boxHeaderSize = 16;
          this.boxStart = this.filePos - 16;
          this.boxRemaining = size64 - 16;
          this.boxType = type;
          this.inBox = true;
          this._beginBoxCapture(size64);
          this.headerLen = 0;
        } else if (size32 >= 8) {
          this.boxHeaderSize = 8;
          this.boxStart = this.filePos - 8;
          this.boxRemaining = size32 - 8;
          this.boxType = type;
          this.inBox = true;
          this._beginBoxCapture(size32);
          this.headerLen = 0;
        } else {
          // size 0 (extends to EOF) or invalid box
          this.headerLen = 0;
          return;
        }

        if (this.boxRemaining === 0) {
          this._finishBox();
        }
        continue;
      }

      // Inside a top-level box
      const take = Math.min(this.boxRemaining, len - pos);
      if (this.captureBuf) {
        this.captureBuf.set(chunk.subarray(pos, pos + take), this.captureOffset);
        this.captureOffset += take;
      }
      pos += take;
      this.filePos += take;
      this.boxRemaining -= take;

      if (this.boxRemaining === 0) {
        this._finishBox();
      }
    }
  }

  _beginBoxCapture(totalSize) {
    if ((this.boxType === 'moov' || this.boxType === 'moof') && totalSize <= this.captureLimit) {
      this.captureBuf = new Uint8Array(totalSize);
      this.captureBuf.set(this.headerBuf.subarray(0, this.boxHeaderSize), 0);
      this.captureOffset = this.boxHeaderSize;
    } else {
      this.captureBuf = null;
      this.captureOffset = 0;
    }
  }

  _finishBox() {
    if (this.captureBuf) {
      try {
        if (this.boxType === 'moov') {
          this._parseMoov(this.captureBuf, this.boxStart, this.boxHeaderSize);
        } else if (this.boxType === 'moof') {
          this._parseMoof(this.captureBuf, this.boxStart, this.boxHeaderSize);
        }
      } catch {
        // Ignore malformed individual metadata box so download still completes
      }
    }
    this.inBox = false;
    this.boxType = '';
    this.captureBuf = null;
    this.captureOffset = 0;
  }

  _iterChildren(buf, start, end) {
    const out = [];
    let p = start;
    while (p + 8 <= end) {
      const size32 = readU32(buf, p);
      const type = readAscii(buf, p + 4, 4);
      let hdr = 8;
      let size = size32;
      if (size32 === 1) {
        if (p + 16 > end) break;
        hdr = 16;
        size = Number(readU64BigInt(buf, p + 8));
      } else if (size32 === 0) {
        size = end - p;
      }
      if (size < hdr || p + size > end) break;
      out.push({ type, start: p, bodyStart: p + hdr, end: p + size });
      p += size;
    }
    return out;
  }

  _parseMoov(buf, fileStart, headerSize) {
    this.hasMoov = true;
    const children = this._iterChildren(buf, headerSize, buf.byteLength);

    for (const child of children) {
      if (child.type === 'mvhd') {
        const version = buf[child.bodyStart];
        if (version === 0 && child.bodyStart + 20 <= child.end) {
          this.mvhd = {
            offset: fileStart + child.bodyStart + 16,
            version: 0,
            timescale: readU32(buf, child.bodyStart + 12)
          };
        } else if (version === 1 && child.bodyStart + 32 <= child.end) {
          this.mvhd = {
            offset: fileStart + child.bodyStart + 24,
            version: 1,
            timescale: readU32(buf, child.bodyStart + 20)
          };
        }
      } else if (child.type === 'mvex') {
        for (const sub of this._iterChildren(buf, child.bodyStart, child.end)) {
          if (sub.type === 'mehd') {
            const version = buf[sub.bodyStart];
            if (version === 0 && sub.bodyStart + 8 <= sub.end) {
              this.mehd = { offset: fileStart + sub.bodyStart + 4, version: 0 };
            } else if (version === 1 && sub.bodyStart + 12 <= sub.end) {
              this.mehd = { offset: fileStart + sub.bodyStart + 4, version: 1 };
            }
          }
        }
      } else if (child.type === 'trak') {
        this._parseTrak(buf, child, fileStart);
      }
    }
  }

  _parseTrak(buf, trakBox, fileStart) {
    let trackId = 0;
    let tkhdOffset = -1;
    let tkhdVersion = 0;
    let mdhdOffset = -1;
    let mdhdVersion = 0;
    let timescale = 0;
    let handlerType = '';

    for (const child of this._iterChildren(buf, trakBox.bodyStart, trakBox.end)) {
      if (child.type === 'tkhd') {
        const version = buf[child.bodyStart];
        tkhdVersion = version;
        if (version === 0 && child.bodyStart + 24 <= child.end) {
          trackId = readU32(buf, child.bodyStart + 12);
          tkhdOffset = fileStart + child.bodyStart + 20;
        } else if (version === 1 && child.bodyStart + 36 <= child.end) {
          trackId = readU32(buf, child.bodyStart + 20);
          tkhdOffset = fileStart + child.bodyStart + 28;
        }
      } else if (child.type === 'mdia') {
        for (const sub of this._iterChildren(buf, child.bodyStart, child.end)) {
          if (sub.type === 'mdhd') {
            const version = buf[sub.bodyStart];
            mdhdVersion = version;
            if (version === 0 && sub.bodyStart + 20 <= sub.end) {
              timescale = readU32(buf, sub.bodyStart + 12);
              mdhdOffset = fileStart + sub.bodyStart + 16;
            } else if (version === 1 && sub.bodyStart + 32 <= sub.end) {
              timescale = readU32(buf, sub.bodyStart + 20);
              mdhdOffset = fileStart + sub.bodyStart + 24;
            }
          } else if (sub.type === 'hdlr' && sub.bodyStart + 12 <= sub.end) {
            handlerType = readAscii(buf, sub.bodyStart + 8, 4);
          }
        }
      }
    }

    if (trackId > 0) {
      this.tracks.set(trackId, {
        trackId,
        handlerType,
        timescale: timescale || this.mvhd?.timescale || 90000,
        tkhdOffset,
        tkhdVersion,
        mdhdOffset,
        mdhdVersion,
        maxEndTime: 0n,
        entries: []
      });
    }
  }

  _parseMoof(buf, fileStart, headerSize) {
    this.fragmentCount++;
    const children = this._iterChildren(buf, headerSize, buf.byteLength);
    let trafIndex = 0;

    for (const child of children) {
      if (child.type === 'mfhd' && child.bodyStart + 8 <= child.end) {
        this.mfhdOffsets.push(fileStart + child.bodyStart + 4);
      } else if (child.type === 'traf') {
        trafIndex++;
        this._parseTraf(buf, child, fileStart, trafIndex);
      }
    }
  }

  _parseTraf(buf, trafBox, moofFileStart, trafNumber) {
    let trackId = 0;
    let defaultSampleDuration = 0;
    let hasTfdt = false;
    let decodeTime = 0n;
    let totalDuration = 0n;

    for (const child of this._iterChildren(buf, trafBox.bodyStart, trafBox.end)) {
      if (child.type === 'tfhd' && child.bodyStart + 8 <= child.end) {
        const flags = readU24(buf, child.bodyStart + 1);
        trackId = readU32(buf, child.bodyStart + 4);
        let p = child.bodyStart + 8;
        if (flags & 0x000001) p += 8; // base-data-offset
        if (flags & 0x000002) p += 4; // sample-description-index
        if (flags & 0x000008) {
          if (p + 4 <= child.end) defaultSampleDuration = readU32(buf, p);
          p += 4;
        }
      } else if (child.type === 'tfdt' && child.bodyStart + 8 <= child.end) {
        const version = buf[child.bodyStart];
        if (version === 1 && child.bodyStart + 12 <= child.end) {
          decodeTime = readU64BigInt(buf, child.bodyStart + 4);
          hasTfdt = true;
        } else if (version === 0 && child.bodyStart + 8 <= child.end) {
          decodeTime = BigInt(readU32(buf, child.bodyStart + 4));
          hasTfdt = true;
        }
      } else if (child.type === 'trun' && child.bodyStart + 8 <= child.end) {
        const flags = readU24(buf, child.bodyStart + 1);
        const sampleCount = readU32(buf, child.bodyStart + 4);
        let p = child.bodyStart + 8;
        if (flags & 0x000001) p += 4; // data-offset
        if (flags & 0x000004) p += 4; // first-sample-flags

        const hasDuration = Boolean(flags & 0x000100);
        const hasSize = Boolean(flags & 0x000200);
        const hasFlags = Boolean(flags & 0x000400);
        const hasCto = Boolean(flags & 0x000800);
        const entrySize = (hasDuration ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);

        if (hasDuration && entrySize > 0) {
          for (let i = 0; i < sampleCount && p + 4 <= child.end; i++) {
            totalDuration += BigInt(readU32(buf, p));
            p += entrySize;
          }
        } else if (defaultSampleDuration > 0) {
          totalDuration += BigInt(sampleCount) * BigInt(defaultSampleDuration);
        }
      }
    }

    const track = this.tracks.get(trackId);
    if (!track) return;

    const entryTime = hasTfdt ? decodeTime : track.maxEndTime;
    const endTime = entryTime + totalDuration;
    if (endTime > track.maxEndTime) {
      track.maxEndTime = endTime;
    }

    // Only keep one entry per fragment per track for clean tfra seeking
    track.entries.push({
      time: entryTime,
      moofOffset: BigInt(moofFileStart),
      trafNumber: Math.min(255, Math.max(1, trafNumber))
    });
  }

  /**
   * Build the list of in-place header patches (durations + monotonic mfhd sequence numbers).
   * Returns array of `{ offset: number, bytes: Uint8Array }`.
   */
  buildHeaderPatches(fallbackDurationSec = 0) {
    const patches = [];
    if (!this.hasMoov) return patches;

    let maxDurationSec = 0;
    for (const track of this.tracks.values()) {
      const durSec = track.timescale > 0 ? Number(track.maxEndTime) / track.timescale : 0;
      if (durSec > maxDurationSec) maxDurationSec = durSec;
    }
    if (maxDurationSec <= 0 && fallbackDurationSec > 0) {
      maxDurationSec = fallbackDurationSec;
    }

    if (maxDurationSec > 0 && this.mvhd && this.mvhd.timescale > 0) {
      const mvhdDur = Math.max(1, Math.round(maxDurationSec * this.mvhd.timescale));
      if (this.mvhd.version === 0) {
        patches.push({ offset: this.mvhd.offset, bytes: u32Bytes(Math.min(mvhdDur, 0xfffffffe)) });
      } else {
        patches.push({ offset: this.mvhd.offset, bytes: u64Bytes(BigInt(mvhdDur)) });
      }

      if (this.mehd) {
        if (this.mehd.version === 0) {
          patches.push({ offset: this.mehd.offset, bytes: u32Bytes(Math.min(mvhdDur, 0xfffffffe)) });
        } else {
          patches.push({ offset: this.mehd.offset, bytes: u64Bytes(BigInt(mvhdDur)) });
        }
      }

      for (const track of this.tracks.values()) {
        const trackDurSec = track.maxEndTime > 0n && track.timescale > 0
          ? Number(track.maxEndTime) / track.timescale
          : maxDurationSec;

        if (track.tkhdOffset >= 0) {
          const tkhdDur = Math.max(1, Math.round(trackDurSec * this.mvhd.timescale));
          patches.push({
            offset: track.tkhdOffset,
            bytes: track.tkhdVersion === 0
              ? u32Bytes(Math.min(tkhdDur, 0xfffffffe))
              : u64Bytes(BigInt(tkhdDur))
          });
        }

        if (track.mdhdOffset >= 0 && track.timescale > 0) {
          const mdhdDur = Math.max(1, Math.round(trackDurSec * track.timescale));
          patches.push({
            offset: track.mdhdOffset,
            bytes: track.mdhdVersion === 0
              ? u32Bytes(Math.min(mdhdDur, 0xfffffffe))
              : u64Bytes(BigInt(mdhdDur))
          });
        }
      }
    }

    // Make mfhd sequence numbers strictly increasing starting at 1
    for (let i = 0; i < this.mfhdOffsets.length; i++) {
      patches.push({ offset: this.mfhdOffsets[i], bytes: u32Bytes(i + 1) });
    }

    return patches;
  }

  /**
   * Build ISO/IEC 14496-12 `mfra` box (`tfra` v1 per track + `mfro`).
   * Returns null if there are no indexed fragments.
   */
  buildMfraBox() {
    const tfraBoxes = [];
    for (const track of this.tracks.values()) {
      if (track.entries.length === 0) continue;

      // tfra v1 entry = 8 (time) + 8 (moof_offset) + 1 (traf) + 1 (trun) + 1 (sample) = 19 bytes
      const bodySize = 4 + 4 + 4 + 4 + track.entries.length * 19; // ver/flags + trackId + lengths + count + entries
      const boxSize = 8 + bodySize;
      const box = new Uint8Array(boxSize);
      const view = new DataView(box.buffer);

      writeU32(view, 0, boxSize);
      box[4] = 0x74; box[5] = 0x66; box[6] = 0x72; box[7] = 0x61; // 'tfra'
      box[8] = 1; // version 1 (64-bit time & moof_offset)
      // bytes 9..11 flags = 0
      writeU32(view, 12, track.trackId);
      writeU32(view, 16, 0); // reserved + 1-byte traf/trun/sample numbers
      writeU32(view, 20, track.entries.length);

      let p = 24;
      for (const e of track.entries) {
        writeU64(view, p, e.time);
        writeU64(view, p + 8, e.moofOffset);
        box[p + 16] = e.trafNumber;
        box[p + 17] = 1; // trun_number (1-based)
        box[p + 18] = 1; // sample_number (1-based)
        p += 19;
      }

      tfraBoxes.push(box);
    }

    if (tfraBoxes.length === 0) return null;

    const tfraTotal = tfraBoxes.reduce((s, b) => s + b.byteLength, 0);
    const mfraSize = 8 + tfraTotal + 16; // header + tfra[] + mfro(16)

    const mfraHeader = new Uint8Array(8);
    new DataView(mfraHeader.buffer).setUint32(0, mfraSize, false);
    mfraHeader[4] = 0x6d; mfraHeader[5] = 0x66; mfraHeader[6] = 0x72; mfraHeader[7] = 0x61; // 'mfra'

    const mfro = new Uint8Array(16);
    const mfroView = new DataView(mfro.buffer);
    writeU32(mfroView, 0, 16);
    mfro[4] = 0x6d; mfro[5] = 0x66; mfro[6] = 0x72; mfro[7] = 0x6f; // 'mfro'
    writeU32(mfroView, 12, mfraSize);

    return concatBytes([mfraHeader, ...tfraBoxes, mfro]);
  }

  /**
   * Apply duration patches, mfhd sequence fix, and append `mfra` to a FileSystemWritableFileStream.
   * Returns `{ indexed: boolean, mfraBytes: number }`.
   */
  async finalizeWritable(writable, fallbackDurationSec = 0) {
    if (!writable || !this.hasMoov || this.fragmentCount === 0) {
      return { indexed: false, mfraBytes: 0 };
    }

    const mfra = this.buildMfraBox();
    if (!mfra) return { indexed: false, mfraBytes: 0 };

    // Append mfra at the exact end of file first
    await writable.seek(this.filePos);
    await writable.write(mfra);
    this.filePos += mfra.byteLength;

    // Apply in-place duration & mfhd patches if supported
    const patches = this.buildHeaderPatches(fallbackDurationSec);
    for (const patch of patches) {
      await writable.seek(patch.offset);
      await writable.write(patch.bytes);
    }

    return { indexed: true, mfraBytes: mfra.byteLength };
  }

  /**
   * Apply patches and append `mfra` to an in-memory array of Uint8Array chunks (Blob mode).
   */
  finalizeChunks(chunks, fallbackDurationSec = 0) {
    if (!Array.isArray(chunks) || chunks.length === 0 || !this.hasMoov || this.fragmentCount === 0) {
      return chunks;
    }

    const mfra = this.buildMfraBox();
    if (!mfra) return chunks;

    const totalSize = chunks.reduce((s, c) => s + c.byteLength, 0);
    const merged = new Uint8Array(totalSize + mfra.byteLength);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    merged.set(mfra, pos);

    const patches = this.buildHeaderPatches(fallbackDurationSec);
    for (const patch of patches) {
      if (patch.offset + patch.bytes.byteLength <= pos) {
        merged.set(patch.bytes, patch.offset);
      }
    }

    return [merged];
  }
}
