/**
 * WebCodecs Video & Audio encoding pipeline with MP4-Muxer for SVU lectures.
 * Engineered for maximum universal playback compatibility (Windows Media Player,
 * VLC UWP / Win32, Chrome, Edge, iOS, Android) and fast conversion:
 * - H.264 Constrained Baseline / Main at standard Level 4.0 (avc1.42e028) for <=1080p
 * - Direct pure-CPU I420 (YUV 4:2:0, BT.709 limited range) VideoFrames — eliminates all
 *   canvas GPU/CPU black-frame bugs, RGB-matrix colr mismatches, and speeds up encoding
 * - Explicit avc: { format: 'avc' } with verified avcC decoderConfig.description
 * - Standard bitrateMode: 'variable' (avoids OpenH264 quantizer-mode corruption bugs)
 * - 5 FPS CFR at native 1:1 resolution with standard 57600 MP4 timescale
 */

// @ts-nocheck
import * as Mp4Muxer from 'mp4-muxer';
import AACE from './aacEncoder.ts';
import ENH from './audioEnhancer.ts';
import { PAL, newFb, applyUpdate } from './lrecParser.ts';

export const fmtTime = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = s % 60;
  return (h ? h + ':' : '') + String(m).padStart(h ? 2 : 1, '0') + ':' + String(x).padStart(2, '0');
};

export const fmtSize = (b: number): string => {
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
  return Math.max(1, Math.round(b / 1024)) + ' KB';
};

const yieldNow = () => new Promise<void>(resolve => {
  if (typeof MessageChannel !== 'undefined') {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(0);
  } else {
    setTimeout(resolve, 0);
  }
});

const sleep = (ms: number) => ms > 40 ? new Promise(r => setTimeout(r, ms)) : yieldNow();

const drain = (enc: any, max: number) => enc.encodeQueueSize > max ? new Promise<void>(r => {
  const f = () => {
    if (enc.encodeQueueSize <= max) {
      enc.removeEventListener('dequeue', f);
      r();
    }
  };
  enc.addEventListener('dequeue', f);
}) : null;

const IS_MOBILE = typeof navigator !== 'undefined' && (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.userAgentData && navigator.userAgentData.mobile));

/**
 * Renders the LREC framebuffer into a tightly packed RGBA ImageData buffer (ew x eh)
 * and converts it into a standard BT.709 limited-range I420 (YUV 4:2:0) planar buffer.
 */
export function renderFbToRgbaAndI420(
  fb: Uint32Array | Uint8Array,
  pal: Uint32Array,
  W: number,
  H: number,
  ew: number,
  eh: number,
  rgbaU32: Uint32Array,
  rgbaU8: Uint8ClampedArray,
  i420: Uint8Array
) {
  // 1. Copy framebuffer into RGBA buffer (0xAABBGGRR little-endian => [R, G, B, 255])
  if (fb instanceof Uint32Array) {
    for (let y = 0; y < H; y++) {
      rgbaU32.set(fb.subarray(y * W, y * W + W), y * ew);
    }
  } else {
    for (let y = 0; y < H; y++) {
      const a = y * W;
      const b = y * ew;
      for (let x = 0; x < W; x++) {
        rgbaU32[b + x] = pal[fb[a + x]];
      }
    }
  }

  // 2. Convert RGBA -> I420 (BT.709 limited range: Y in [16..235], U/V in [17..239])
  // Sum-to-zero integer chroma coefficients guarantee zero tint on pure grays/white/black.
  const ySize = ew * eh;
  const uOffset = ySize;
  const vOffset = ySize + ((ew >> 1) * (eh >> 1));
  const rowBytes = ew * 4;
  let uvIdx = 0;

  for (let y = 0; y < eh; y += 2) {
    const row0 = y * rowBytes;
    const row1 = row0 + rowBytes;
    let yIdx0 = y * ew;
    let yIdx1 = yIdx0 + ew;

    for (let x = 0; x < ew; x += 2) {
      const p00 = row0 + (x << 2);
      const p01 = p00 + 4;
      const p10 = row1 + (x << 2);
      const p11 = p10 + 4;

      const r00 = rgbaU8[p00], g00 = rgbaU8[p00 + 1], b00 = rgbaU8[p00 + 2];
      const r01 = rgbaU8[p01], g01 = rgbaU8[p01 + 1], b01 = rgbaU8[p01 + 2];
      const r10 = rgbaU8[p10], g10 = rgbaU8[p10 + 1], b10 = rgbaU8[p10 + 2];
      const r11 = rgbaU8[p11], g11 = rgbaU8[p11 + 1], b11 = rgbaU8[p11 + 2];

      i420[yIdx0++] = ((47 * r00 + 157 * g00 + 16 * b00 + 128) >> 8) + 16;
      i420[yIdx0++] = ((47 * r01 + 157 * g01 + 16 * b01 + 128) >> 8) + 16;
      i420[yIdx1++] = ((47 * r10 + 157 * g10 + 16 * b10 + 128) >> 8) + 16;
      i420[yIdx1++] = ((47 * r11 + 157 * g11 + 16 * b11 + 128) >> 8) + 16;

      const rAvg = (r00 + r01 + r10 + r11 + 2) >> 2;
      const gAvg = (g00 + g01 + g10 + g11 + 2) >> 2;
      const bAvg = (b00 + b01 + b10 + b11 + 2) >> 2;

      i420[uOffset + uvIdx] = ((-26 * rAvg - 86 * gAvg + 112 * bAvg + 128) >> 8) + 128;
      i420[vOffset + uvIdx] = ((112 * rAvg - 102 * gAvg - 10 * bAvg + 128) >> 8) + 128;
      uvIdx++;
    }
  }
}

export async function pickVideoConfig(ew: number, eh: number, fps: number, soft: boolean) {
  const ow = ew;
  const oh = eh;

  // Choose the lowest standard H.264 level that fits the frame dimensions.
  // Level 4.0 (0x28) handles up to 1920x1080 and is universally supported by
  // VLC UWP, Windows Media Player, DXVA2/D3D11, iOS, Android, and macOS.
  const mb = Math.ceil(ow / 16) * Math.ceil(oh / 16);
  const lvl = mb <= 8192 ? '28' : mb <= 22080 ? '32' : '33';

  const avcCodecs = [
    { codec: `avc1.42e0${lvl}`, m: 'avc', label: 'H.264 Baseline' },
    { codec: `avc1.4200${lvl}`, m: 'avc', label: 'H.264 Baseline' },
    { codec: `avc1.4d40${lvl}`, m: 'avc', label: 'H.264 Main' },
    { codec: `avc1.6400${lvl}`, m: 'avc', label: 'H.264 High' }
  ];
  const fallbackCodecs = [
    { codec: 'vp09.00.10.08', m: 'vp9', label: 'VP9' }
  ];

  // Prefer software OpenH264 on desktop to avoid Windows GPU MediaFoundation black-frame driver bugs.
  // Use standard variable/constant bitrate modes (never quantizer mode for H.264).
  const plans = [];
  if (IS_MOBILE && !soft) {
    plans.push({ hw: 'prefer-hardware', modes: ['variable', 'constant'], br: 2_000_000 });
  }
  plans.push({ hw: 'prefer-software', modes: ['variable', 'constant'], br: 1_800_000 });
  if (!IS_MOBILE && !soft) {
    plans.push({ hw: 'no-preference', modes: ['variable', 'constant'], br: 2_000_000 });
    plans.push({ hw: 'prefer-hardware', modes: ['variable', 'constant'], br: 2_000_000 });
  }

  for (const codecGroup of [avcCodecs, fallbackCodecs]) {
    for (const p of plans) {
      for (const t of codecGroup) {
        for (const mode of p.modes) {
          const cfg: any = {
            codec: t.codec,
            width: ow,
            height: oh,
            bitrate: p.br,
            framerate: fps,
            latencyMode: 'quality',
            bitrateMode: mode,
            hardwareAcceleration: p.hw
          };
          if (t.m === 'avc') {
            cfg.avc = { format: 'avc' };
          }
          try {
            const r = await VideoEncoder.isConfigSupported(cfg);
            if (r.supported) {
              const finalCfg: any = { ...(r.config || cfg) };
              if (t.m === 'avc') {
                finalCfg.avc = { format: 'avc' };
              }
              return {
                cfg: finalCfg,
                muxCodec: t.m,
                codecName: t.codec,
                label: t.label,
                mode,
                ow,
                oh,
                hw: p.hw === 'prefer-hardware'
              };
            }
          } catch (e) {
            // continue search
          }
        }
      }
    }
  }
  return null;
}

const LZ = (() => {
  const N = 1024, T = 6, t = new Float32Array((N + 1) * T);
  const L = (x: number) => x === 0 ? 1 : Math.abs(x) < 3 ? Math.sin(Math.PI * x) * Math.sin(Math.PI * x / 3) / (Math.PI * Math.PI * x * x / 3) : 0;
  for (let f = 0; f <= N; f++) {
    for (let k = 0; k < T; k++) {
      t[f * T + k] = L(f / N - (k - 2));
    }
  }
  return { N, T, t };
})();

export function resampleBlock(chans: Float32Array[], srcRate: number, dstRate: number, o: number, n: number) {
  const numChans = chans.length;
  const out = new Float32Array(n * numChans);

  if (srcRate === dstRate) {
    for (let c = 0; c < numChans; c++) {
      const ch = chans[c];
      const avail = Math.max(0, Math.min(n, ch.length - o));
      if (avail > 0) out.set(ch.subarray(o, o + avail), c * n);
    }
    return out;
  }

  const ratio = srcRate / dstRate;
  const lzT = LZ.t;
  const lzN = LZ.N;
  const lzStride = LZ.T;

  for (let c = 0; c < numChans; c++) {
    const ch = chans[c];
    const len = ch.length;
    const baseOut = c * n;
    const safeLimit = len - 4;

    for (let i = 0; i < n; i++) {
      const x = (o + i) * ratio;
      const i0 = Math.floor(x);
      const fi = Math.round((x - i0) * lzN) * lzStride;

      if (i0 >= 2 && i0 <= safeLimit) {
        out[baseOut + i] =
          ch[i0 - 2] * lzT[fi] +
          ch[i0 - 1] * lzT[fi + 1] +
          ch[i0] * lzT[fi + 2] +
          ch[i0 + 1] * lzT[fi + 3] +
          ch[i0 + 2] * lzT[fi + 4] +
          ch[i0 + 3] * lzT[fi + 5];
      } else {
        let sum = 0;
        for (let k = 0; k < 6; k++) {
          const idx = i0 + k - 2;
          if (idx >= 0 && idx < len) sum += ch[idx] * lzT[fi + k];
        }
        out[baseOut + i] = sum;
      }
    }
  }
  return out;
}

export async function pickAudioConfig(ch: number, srcRate: number) {
  const speech = srcRate <= 16000;
  if (typeof AudioEncoder !== 'undefined') {
    for (const sr of speech ? [16000, 24000, 32000, 44100, 48000] : [srcRate, 48000, 44100]) {
      const cfg = { codec: 'mp4a.40.2', sampleRate: sr, numberOfChannels: ch, bitrate: speech ? 64000 : 128000 * ch / 2 };
      try {
        const s = await AudioEncoder.isConfigSupported(cfg);
        if (s.supported) return { js: false, cfg: s.config || cfg, sr, channels: ch };
      } catch (e) {
        // continue
      }
    }
  }
  const sr = speech ? 16000 : (AACE.RATES.indexOf(srcRate) >= 0 && srcRate >= 22050 ? srcRate : 48000);
  return { js: true, sr, channels: 1, bw: speech ? 4400 : Math.min(sr / 2, 16000) };
}

export async function encodeAudioJs(src: any, ac: any, muxer: any, onP: (p: number) => void, cancelToken: { cancelled: boolean }) {
  const mono = src.chans.length === 1 ? src.chans : [(() => {
    const o = new Float32Array(src.len);
    for (const c of src.chans) {
      for (let i = 0; i < src.len; i++) o[i] += c[i] / src.chans.length;
    }
    return o;
  })()];
  const enc = new AACE.Encoder(ac.sr, ac.bw, 0.12);
  const F = 1024;
  const total = Math.ceil(src.len / src.rate * ac.sr) + F;
  const frames = Math.ceil(total / F);
  for (let j = 0; j < frames; j++) {
    if (cancelToken.cancelled) break;
    const x = resampleBlock(mono, src.rate, ac.sr, (j + 1) * F, F);
    const data = enc.encode(x);
    muxer.addAudioChunkRaw(data, 'key', Math.round(j * F / ac.sr * 1e6), Math.round(F / ac.sr * 1e6));
    if (j % 200 === 0) {
      onP(j / frames);
      await sleep(0);
    }
  }
}

export async function encodeAudio(src: any, ac: any, muxer: any, onP: (p: number) => void, cancelToken: { cancelled: boolean }) {
  if (ac.js) return encodeAudioJs(src, ac, muxer, onP, cancelToken);
  let aErr: any = null;
  const enc = new AudioEncoder({
    output: (c, m) => muxer.addAudioChunk(c, m),
    error: e => { aErr = e; }
  });
  enc.configure(ac.cfg);
  const ch = src.chans.length;
  const total = Math.ceil(src.len / src.rate * ac.sr);
  const step = 4096;
  for (let o = 0; o < total; o += step) {
    if (cancelToken.cancelled) break;
    if (aErr) throw aErr;
    const n = Math.min(step, total - o);
    const data = resampleBlock(src.chans, src.rate, ac.sr, o, n);
    const ad = new AudioData({
      format: 'f32-planar',
      sampleRate: ac.sr,
      numberOfFrames: n,
      numberOfChannels: ch,
      timestamp: Math.round(o / ac.sr * 1e6),
      data
    });
    enc.encode(ad);
    ad.close();
    await drain(enc, 40);
    if ((o / step) % 60 === 0) {
      onP(o / total);
      await sleep(0);
    }
  }
  await enc.flush();
  enc.close();
  if (aErr) throw aErr;
}

let wakeLock: any = null;
let navLock: any = null;
let beepAudio: any = null;

export function keepAwake(on: boolean) {
  try {
    if (on) {
      if (typeof navigator !== 'undefined' && navigator.locks && !navLock) {
        navigator.locks.request('svu-convert', () => new Promise(r => { navLock = r; })).catch(() => {});
      }
      if (!beepAudio && typeof window !== 'undefined') {
        const AC = window.AudioContext || (window as any).webkitAudioContext;
        if (AC) {
          const c = new AC();
          const o = c.createOscillator();
          const g = c.createGain();
          g.gain.value = 0.0001;
          o.frequency.value = 30;
          o.connect(g);
          g.connect(c.destination);
          o.start();
          beepAudio = c;
        }
      }
      if (beepAudio && beepAudio.state === 'suspended') beepAudio.resume();
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: 'جارٍ تحويل المحاضرة إلى فيديو MP4' });
      }
      if (typeof navigator !== 'undefined' && !wakeLock && (navigator as any).wakeLock) {
        (navigator as any).wakeLock.request('screen').then((w: any) => {
          wakeLock = w;
          w.addEventListener('release', () => { wakeLock = null; });
        }).catch(() => {});
      }
    } else {
      if (navLock) { navLock(); navLock = null; }
      if (beepAudio) { beepAudio.close(); beepAudio = null; }
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) navigator.mediaSession.metadata = null;
      if (wakeLock) {
        wakeLock.release().catch(() => {});
        wakeLock = null;
      }
    }
  } catch (e) {
    // ignore
  }
}

export interface ConvertOptions {
  enhanceAudio?: boolean;
  denoiseStrength?: number;
  presenceBoost?: number;
  forceSoft?: boolean;
  fps?: number; // 5 fps default for fast + universally compatible CFR MP4
}

export interface ConvertResult {
  blob: Blob;
  sizeFormatted: string;
  sizeBytes: number;
  width: number;
  height: number;
  durationMs: number;
  codec: string;
}

/**
 * Runs the complete lecture conversion into a universally playable CFR MP4.
 */
export async function convertLecture(
  lecture: any,
  options: ConvertOptions,
  onProgress: (pct: number, stageText: string) => void,
  cancelToken: { cancelled: boolean },
  previewCanvas?: HTMLCanvasElement | null
): Promise<ConvertResult> {
  if (!lecture) throw new Error('لا يوجد بيانات محاضرة للتحويل.');
  if (typeof VideoEncoder === 'undefined') {
    throw new Error('متصفحك الحالي لا يدعم WebCodecs VideoEncoder. يُرجى استخدام متصفح حديث مثل Chrome أو Edge.');
  }
  if (typeof lecture.drawnRects === 'number' && lecture.drawnRects === 0) {
    const reasons = lecture.bad ? Object.entries(lecture.bad).slice(0, 3).map(([k, v]) => `${k} ×${v}`).join('، ') : '';
    throw new Error('تعذر استخراج أي صور شرائح مرئية من ملف المحاضرة هذا' + (reasons ? ` (${reasons})` : '') + '.');
  }

  keepAwake(true);
  let vc: any = null;
  let vErr: any = null;

  try {
    // 10 FPS Constant Frame Rate at mod-16 native resolution for universal decoder compatibility
    const fps = options.fps || 10;
    const frameDurationUs = Math.round(1e6 / fps);
    const frameIntervalMs = 1000 / fps;

    const W = lecture.W;
    const H = lecture.H;
    const ew = Math.ceil(W / 16) * 16;
    const eh = Math.ceil(H / 16) * 16;
    const pal = PAL;

    vc = await pickVideoConfig(ew, eh, fps, options.forceSoft || false);
    if (!vc) {
      throw new Error('متصفحك لا يوفّر ترميز الفيديو المطلوب (H.264 أو VP9). جرب متصفح Google Chrome أو Microsoft Edge.');
    }

    const ow = vc.ow;
    const oh = vc.oh;

    let audioSrc: any = null;
    let audioCfg: any = null;
    const ENH_SHARE = 0.08;

    if (lecture.audio) {
      onProgress(0, 'تحسين ومعالجة الصوت...');
      await sleep(30);

      const pcm = lecture.audio.pcm.slice(0, lecture.audio.len);
      if (options.enhanceAudio !== false) {
        await ENH.enhance(pcm, pcm.length, lecture.audio.rate, {
          denoise: options.denoiseStrength ?? 16,
          presence: options.presenceBoost ?? 4,
          targetDb: -24,
          maxGainDb: 14
        }, (p: number) => {
          onProgress(ENH_SHARE * p, 'تنقية الضجيج وتحسين طبقة الصوت...');
        });
      }

      if (cancelToken.cancelled) throw new Error('تم إلغاء عملية التحويل.');

      audioSrc = { chans: [pcm], rate: lecture.audio.rate, len: pcm.length };
      audioCfg = await pickAudioConfig(1, audioSrc.rate);
    }

    // Initialize MP4 Muxer:
    // - Omit video.frameRate so mp4-muxer uses its standard 57600 timescale (exact integer 11520 ticks/frame at 5fps)
    // - Use firstTimestampBehavior: 'offset' so audio priming offsets never shift the video track
    const target = new Mp4Muxer.ArrayBufferTarget();
    const muxer = new Mp4Muxer.Muxer({
      target,
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
      video: {
        codec: vc.muxCodec,
        width: ow,
        height: oh
      },
      ...(audioCfg ? { audio: { codec: 'aac', numberOfChannels: audioCfg.channels, sampleRate: audioCfg.sr } } : {})
    });

    let videoChunksCount = 0;
    let hasAvcDescription = false;
    let savedAvcDescription: Uint8Array | null = null;

    const venc = new VideoEncoder({
      output: (c, m) => {
        if (!c || c.byteLength === 0) return;
        const data = new Uint8Array(c.byteLength);
        c.copyTo(data);

        let cleanMeta: any = undefined;
        if (m && m.decoderConfig) {
          const dc = m.decoderConfig;
          if (dc.description && dc.description.byteLength > 0) {
            const desc = dc.description;
            savedAvcDescription = desc instanceof ArrayBuffer
              ? new Uint8Array(desc.slice(0))
              : new Uint8Array(desc.buffer.slice(desc.byteOffset, desc.byteOffset + desc.byteLength));
            hasAvcDescription = true;
          }
          if (vc.muxCodec === 'avc') {
            if (savedAvcDescription) {
              cleanMeta = {
                decoderConfig: {
                  codec: dc.codec || vc.codecName,
                  codedWidth: dc.codedWidth || ow,
                  codedHeight: dc.codedHeight || oh,
                  description: savedAvcDescription
                }
              };
            }
          } else {
            cleanMeta = m;
          }
        }

        videoChunksCount++;
        muxer.addVideoChunkRaw(
          data,
          c.type,
          c.timestamp,
          c.duration ?? frameDurationUs,
          cleanMeta
        );
      },
      error: e => { vErr = e; }
    });
    venc.configure(vc.cfg);

    const fb = newFb(W, H, lecture.bpp);
    const rgbaBuf = new Uint8ClampedArray(ew * eh * 4);
    const rgbaU32 = new Uint32Array(rgbaBuf.buffer);
    rgbaU32.fill(0xFF000000);
    const i420Buf = new Uint8Array((ew * eh * 3) >> 1);
    const previewImg = new ImageData(rgbaBuf, ew, eh);

    const previewCtx = previewCanvas ? previewCanvas.getContext('2d') : null;
    if (previewCanvas) {
      previewCanvas.width = ew;
      previewCanvas.height = eh;
    }

    const durationMs = lecture.duration;
    const totalFrames = Math.max(1, Math.ceil((durationMs + 200) / frameIntervalMs));
    let vP = 0;
    let aP = 0;
    let aErr: any = null;

    const base = audioSrc ? ENH_SHARE : 0;
    const showP = (msg: string) => {
      const progress = base + (1 - base) * (audioSrc ? (0.88 * vP + 0.12 * aP) : vP);
      onProgress(progress, msg);
    };

    const aJob = audioSrc ? encodeAudio(audioSrc, audioCfg, muxer, (x: number) => { aP = x; }, cancelToken).catch(e => { aErr = e; }) : null;

    // Sort updates by timestamp
    const sortedUps = [...lecture.ups].sort((a, b) => a.ts - b.ts);
    let upIdx = 0;
    let dirty = true;
    let lastKeyFrame = -100;
    let lastUiUpdate = performance.now();

    // CFR (Constant Frame Rate) loop: encode pure BT.709 I420 frames at exact regular intervals
    for (let frameIdx = 0; frameIdx <= totalFrames; frameIdx++) {
      if (cancelToken.cancelled) break;
      if (vErr) throw vErr;

      const currentTimeMs = frameIdx * frameIntervalMs;
      let slideChanged = false;

      // Apply all updates that occurred up to currentTimeMs
      while (upIdx < sortedUps.length && sortedUps[upIdx].ts <= currentTimeMs) {
        applyUpdate(fb, W, H, sortedUps[upIdx]);
        upIdx++;
        dirty = true;
        slideChanged = true;
      }

      // Re-render RGBA + I420 only when slide content actually changed
      if (dirty) {
        renderFbToRgbaAndI420(fb, pal, W, H, ew, eh, rgbaU32, rgbaBuf, i420Buf);
        dirty = false;
      }

      const frameTimestampUs = Math.round(frameIdx * frameDurationUs);
      const vf = new VideoFrame(i420Buf, {
        format: 'I420',
        codedWidth: ow,
        codedHeight: oh,
        timestamp: frameTimestampUs,
        duration: frameDurationUs,
        colorSpace: {
          primaries: 'bt709',
          transfer: 'bt709',
          matrix: 'bt709',
          fullRange: false
        }
      });

      // Keyframe at frame 0, on every slide change, or at least every 2 seconds (fps * 2)
      const isKey = frameIdx === 0 || slideChanged || (frameIdx - lastKeyFrame >= fps * 2);
      if (isKey) lastKeyFrame = frameIdx;

      venc.encode(vf, { keyFrame: isKey });
      vf.close();

      await drain(venc, 24);

      // Update interactive preview & progress bar smoothly without slowing encoding
      const now = performance.now();
      if (now - lastUiUpdate > 150 || frameIdx === totalFrames) {
        lastUiUpdate = now;
        vP = Math.min(frameIdx / totalFrames, 1);
        if (previewCtx) previewCtx.putImageData(previewImg, 0, 0);
        showP(`ترميز الفيديو · ${fmtTime(currentTimeMs)} / ${fmtTime(durationMs)}`);
        await sleep(0);
      }
    }

    vP = 1;
    showP('جاري إنهاء تدفق الفيديو...');
    if (previewCtx) previewCtx.putImageData(previewImg, 0, 0);

    await venc.flush();
    venc.close();
    if (vErr) throw vErr;

    if (cancelToken.cancelled) {
      if (aJob) await aJob;
      throw new Error('تم إلغاء عملية التحويل.');
    }

    if (videoChunksCount === 0) {
      throw new Error('لم يولّد المتصفح أي إطارات فيديو. يُرجى المحاولة بمتصفح Chrome أو Edge محدث.');
    }
    if (vc.muxCodec === 'avc' && !hasAvcDescription) {
      throw new Error('لم يوفّر المتصفح ترويسة ترميز الفيديو (avcC). يُرجى تحديث المتصفح أو تعطيل تسريع العتاد في إعدادات المتصفح.');
    }

    if (aJob) {
      vP = 1;
      showP('دمج التدفق الصوتي...');
      await aJob;
      if (aErr) throw aErr;
      if (cancelToken.cancelled) throw new Error('تم إلغاء عملية التحويل.');
    }

    showP('بناء ملف MP4 النهائي...');
    await yieldNow();

    muxer.finalize();
    const outBlob = new Blob([target.buffer], { type: 'video/mp4' });

    return {
      blob: outBlob,
      sizeBytes: outBlob.size,
      sizeFormatted: fmtSize(outBlob.size),
      width: ow,
      height: oh,
      durationMs: durationMs,
      codec: vc.muxCodec === 'vp9' ? 'VP9' : `${vc.label} (${vc.codecName})`
    };
  } finally {
    keepAwake(false);
  }
}
