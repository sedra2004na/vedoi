/**
 * Server-side FFmpeg (libx264 Baseline Level 4.0 + AAC 44.1kHz + faststart)
 * converter for SVU .lrec lecture recordings.
 * Produces 100% standards-compliant MP4 files compatible with VLC UWP, VLC Win32,
 * Windows Media Player, Chrome, Edge, Safari, iOS, Android, and WhatsApp.
 */

// @ts-nocheck
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import TS from '../lib/truespeech.ts';
import ENH from '../lib/audioEnhancer.ts';
import { PAL, newFb, applyUpdate } from '../lib/lrecParser.ts';
import { renderFbToRgbaAndI420, fmtTime, fmtSize } from '../lib/videoConverter.ts';

export interface ServerConvertJob {
  id: string;
  status: 'queued' | 'processing' | 'done' | 'error' | 'cancelled';
  progress: number;
  stageText: string;
  error?: string;
  outPath?: string;
  result?: {
    sizeBytes: number;
    sizeFormatted: string;
    width: number;
    height: number;
    durationMs: number;
    codec: string;
  };
  cancelled: boolean;
  child?: ChildProcess;
  tempFiles: string[];
  createdAt: number;
}

function inflateNode(u8: Uint8Array): Uint8Array {
  try {
    const out = zlib.inflateSync(u8);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch {
    const out = zlib.inflateRawSync(u8);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
}

function chainOk(d: Uint8Array, start: number, hops: number): boolean {
  let o = start;
  for (let i = 0; i < hops; i++) {
    if (o + 24 > d.length || d[o + 8] !== 0x10 || d[o + 9] !== 0x04) return false;
    o += (d[o + 10] | (d[o + 11] << 8) | (d[o + 12] << 16)) + 13;
    if (o > d.length) return false;
  }
  return true;
}

function findStart(d: Uint8Array): number {
  if (chainOk(d, 2240, 5)) return 2240;
  for (let s = 0; s < Math.min(d.length - 30, 20000); s++) {
    if (d[s + 8] === 0x10 && d[s + 9] === 0x04 && chainOk(d, s, 5)) return s;
  }
  return -1;
}

function readScreenHeader(d: Uint8Array, start: number): { W: number; H: number; bpp: number } | null {
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const lim = Math.min(start, d.length - 24);
  for (let p = 0; p < lim; p++) {
    const w = dv.getUint32(p, true);
    const h = dv.getUint32(p + 4, true);
    if (w < 16 || h < 16 || w > 16000 || h > 16000) continue;
    if (dv.getUint32(p + 8, true) !== w || dv.getUint32(p + 12, true) !== h) continue;
    const bpp = dv.getUint32(p + 16, true);
    if ([8, 15, 16, 24, 32].includes(bpp)) return { W: w, H: h, bpp };
  }
  return null;
}

function toTrueColor(src: Uint8Array, n: number, bpx: number, is555: boolean): Uint32Array {
  const o = new Uint32Array(n);
  if (bpx === 1) {
    for (let i = 0; i < n; i++) o[i] = PAL[src[i]];
  } else if (bpx === 2) {
    for (let i = 0; i < n; i++) {
      const v = src[i * 2] | (src[i * 2 + 1] << 8);
      let r: number, g: number, b: number;
      if (!is555) {
        r = (v >> 11) & 31;
        g = (v >> 5) & 63;
        b = v & 31;
        r = (r << 3) | (r >> 2);
        g = (g << 2) | (g >> 4);
        b = (b << 3) | (b >> 2);
      } else {
        r = (v >> 10) & 31;
        g = (v >> 5) & 31;
        b = v & 31;
        r = (r << 3) | (r >> 2);
        g = (g << 3) | (g >> 2);
        b = (b << 3) | (b >> 2);
      }
      o[i] = 0xff000000 | (b << 16) | (g << 8) | r;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const q = i * bpx;
      o[i] = 0xff000000 | (src[q] << 16) | (src[q + 1] << 8) | src[q + 2];
    }
  }
  return o;
}

function buildInnerAudioNode(d: Uint8Array, arecs: { ts: number; o: number; e: number }[]) {
  if (!arecs.length) return null;
  const dec = new TS.Decoder();
  const lastTs = arecs[arecs.length - 1].ts;
  const pcm = new Float32Array(Math.ceil((lastTs + 2000) * 8) + 16000);
  let cursor = 0;
  let blocks = 0;

  for (const r of arecs) {
    const pl = d.subarray(r.o, r.e);
    const off = pl[2] | (pl[3] << 8);
    if (pl.length < off + 21 + 32 || pl[off] !== 0x10 || pl[off + 1] !== 0x04) continue;
    const n = Math.floor((pl.length - off - 21) / 32);
    if (n < 1) continue;
    const smp = dec.decode(pl, off + 21, n);
    const want = Math.max(0, Math.round((r.ts - n * 30) * 8));
    if (want - cursor > 2000) cursor = want;
    if (cursor + smp.length > pcm.length) break;
    for (let i = 0; i < smp.length; i++) pcm[cursor + i] = smp[i] / 32768;
    cursor += smp.length;
    blocks += n;
  }

  if (!blocks) return null;
  return { pcm, len: cursor, rate: 8000, seconds: cursor / 8000 };
}

async function parseLrecNode(buf: Buffer, job: ServerConvertJob) {
  const d = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const start = findStart(d);
  if (start < 0) throw new Error('هذا الملف لا يطابق بنية تسجيلات Linktivity المعروفة في الجامعة الافتراضية.');

  const hdr = readScreenHeader(d, start);
  let tc = hdr && hdr.bpp > 8 ? true : null;
  const recs: { ts: number; o: number; e: number }[] = [];
  const arecs: { ts: number; o: number; e: number }[] = [];
  let o = start;

  while (o + 24 <= d.length && d[o + 8] === 0x10 && d[o + 9] === 0x04) {
    const L = d[o + 10] | (d[o + 11] << 8) | (d[o + 12] << 16);
    if (o + 13 + L > d.length) break;
    if (d[o + 15] === 0x8e) recs.push({ ts: dv.getUint32(o, true), o: o + 24, e: o + 13 + L });
    else if (d[o + 15] === 0x80) arecs.push({ ts: dv.getUint32(o, true), o: o + 24, e: o + 13 + L });
    o += L + 13;
  }

  if (!recs.length) throw new Error('لم يتم العثور في الملف على أي تحديثات مرئية للصورة.');

  const ups: any[] = [];
  let W = 0;
  let H = 0;
  let drawnRects = 0;
  const bad: Record<string, number> = {};

  for (let i = 0; i < recs.length; i++) {
    if (job.cancelled) throw new Error('تم إلغاء عملية التحويل.');
    const r = recs[i];
    try {
      const b = inflateNode(d.subarray(r.o, r.e));
      const bv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const rects: any[] = [];
      let p = 0;
      while (p + 21 <= b.length) {
        const t = b[p];
        const x = bv.getUint32(p + 1, true);
        const y = bv.getUint32(p + 5, true);
        const w = bv.getUint32(p + 9, true);
        const h = bv.getUint32(p + 13, true);
        const s = bv.getUint32(p + 17, true);
        if (p + 21 + s > b.length) break;
        const px = w * h;
        const bpx = px > 0 ? s / px : 0;
        if (t === 0 && px > 0 && Number.isInteger(bpx) && bpx >= 1 && bpx <= 4 && x < 20000 && y < 20000 && (tc !== false || bpx === 1)) {
          if (tc === null) tc = bpx > 1;
          const raw = b.subarray(p + 21, p + 21 + s);
          rects.push({ x, y, w, h, data: tc ? toTrueColor(raw, px, bpx, hdr && hdr.bpp === 15) : raw });
          drawnRects++;
          W = Math.max(W, x + w);
          H = Math.max(H, y + h);
        } else {
          const k = t !== 0 ? 'نوع ' + t : 'حجم غير متوقع (' + s + ' لمستطيل ' + w + '×' + h + ')';
          bad[k] = (bad[k] || 0) + 1;
        }
        p += 21 + s;
      }
      ups.push({ ts: r.ts, rects });
    } catch {
      bad['تعذر فك الضغط'] = (bad['تعذر فك الضغط'] || 0) + 1;
    }

    if (i % 50 === 0) {
      job.progress = Math.round((i / recs.length) * 12);
      job.stageText = `فك ضغط الشرائح ${Math.round((i / recs.length) * 100)}%...`;
      await new Promise((res) => setImmediate(res));
    }
  }

  if (hdr) {
    W = Math.max(W, hdr.W);
    H = Math.max(H, hdr.H);
  }
  if (!W || !H || drawnRects === 0) {
    const why = Object.entries(bad).slice(0, 4).map(([k, v]) => k + ' ×' + v).join('، ');
    throw new Error('تعذر استخراج صور الشرائح من هذا التسجيل' + (why ? ': ' + why : '') + '.');
  }

  const audio = buildInnerAudioNode(d, arecs);
  return {
    W,
    H,
    bpp: tc ? 32 : 8,
    ups,
    drawnRects,
    audio,
    duration: ups[ups.length - 1].ts
  };
}

/**
 * Parses our compact binary payload for demo/pre-parsed lectures:
 * Header (28 bytes): [magic 'SVUR'][W u32][H u32][duration u32][slideCount u32][audioRate u32][audioLen u32]
 * Slides: each [ts u32][compLen u32][deflated RGBA bytes (W*H*4)]
 * Audio: [Float32Array of length audioLen]
 */
function parseRawSlidePayload(buf: Buffer) {
  if (buf.length < 28 || buf.subarray(0, 4).toString('ascii') !== 'SVUR') {
    throw new Error('صيغة بيانات المحاضرة غير صالحة.');
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const W = dv.getUint32(4, true);
  const H = dv.getUint32(8, true);
  const duration = dv.getUint32(12, true);
  const slideCount = dv.getUint32(16, true);
  const audioRate = dv.getUint32(20, true);
  const audioLen = dv.getUint32(24, true);

  if (W < 16 || H < 16 || W > 8192 || H > 8192 || slideCount < 1 || slideCount > 10000) {
    throw new Error('أبعاد أو عدد شرائح غير صالح.');
  }

  let offset = 28;
  const ups: any[] = [];
  for (let i = 0; i < slideCount; i++) {
    if (offset + 8 > buf.length) throw new Error('بيانات الشرائح ناقصة.');
    const ts = dv.getUint32(offset, true);
    const compLen = dv.getUint32(offset + 4, true);
    offset += 8;
    if (offset + compLen > buf.length) throw new Error('بيانات الشريحة مضغوطة بشكل ناقص.');
    const rawRgba = inflateNode(new Uint8Array(buf.buffer, buf.byteOffset + offset, compLen));
    offset += compLen;
    if (rawRgba.byteLength !== W * H * 4) throw new Error('حجم الشريحة المفكوكة غير مطابق للأبعاد.');
    const u32 = new Uint32Array(rawRgba.buffer, rawRgba.byteOffset, W * H);
    ups.push({ ts, rects: [{ x: 0, y: 0, w: W, h: H, data: u32 }] });
  }

  let audio = null;
  if (audioLen > 0 && audioRate > 0) {
    const audioBytes = audioLen * 4;
    if (offset + audioBytes <= buf.length) {
      const pcmCopy = Buffer.allocUnsafe(audioBytes);
      buf.copy(pcmCopy, 0, offset, offset + audioBytes);
      const pcm = new Float32Array(pcmCopy.buffer, pcmCopy.byteOffset, audioLen);
      audio = { pcm, len: audioLen, rate: audioRate, seconds: audioLen / audioRate };
    }
  }

  return { W, H, bpp: 32, ups, drawnRects: slideCount, audio, duration };
}

async function encodeLectureWithFfmpeg(lecture: any, outMp4Path: string, job: ServerConvertJob) {
  const inputFps = 5;
  const outputFps = 15;
  const frameIntervalMs = 1000 / inputFps;
  const W = lecture.W;
  const H = lecture.H;
  // Pad to multiples of 16 so hardware/GPU decoders (DXVA2/D3D11/VLC UWP/Windows Media Player)
  // never choke or show a black screen on odd macroblock resolutions like 750x690.
  const ew = Math.ceil(W / 16) * 16;
  const eh = Math.ceil(H / 16) * 16;

  const mb = Math.ceil(ew / 16) * Math.ceil(eh / 16);
  const level = mb <= 8192 ? '4.0' : mb <= 22080 ? '5.0' : '5.1';

  let pcmPath: string | null = null;
  if (lecture.audio && lecture.audio.len > 0) {
    job.stageText = 'تنقية الضجيج وتحسين طبقة الصوت...';
    const pcm = lecture.audio.pcm.slice(0, lecture.audio.len);
    await ENH.enhance(pcm, pcm.length, lecture.audio.rate, {
      denoise: 16,
      presence: 4,
      targetDb: -24,
      maxGainDb: 14
    }, (p: number) => {
      job.progress = Math.round(12 + p * 10);
    });
    if (job.cancelled) throw new Error('تم إلغاء عملية التحويل.');

    pcmPath = path.join(os.tmpdir(), `svu-${job.id}.pcm`);
    job.tempFiles.push(pcmPath);
    fs.writeFileSync(pcmPath, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  }

  const args: string[] = [
    '-y',
    '-loglevel', 'error',
    '-f', 'rawvideo',
    '-pix_fmt', 'yuv420p',
    '-s', `${ew}x${eh}`,
    '-r', String(inputFps),
    '-i', 'pipe:0'
  ];

  if (pcmPath) {
    args.push(
      '-f', 'f32le',
      '-ar', String(lecture.audio.rate),
      '-ac', '1',
      '-i', pcmPath
    );
  }

  args.push(
    '-c:v', 'libx264',
    '-preset', 'superfast',
    '-tune', 'stillimage',
    '-profile:v', 'baseline',
    '-level', level,
    '-pix_fmt', 'yuv420p',
    '-r', String(outputFps),
    '-vsync', 'cfr',
    '-crf', '25',
    '-g', String(outputFps * 3),
    '-movflags', '+faststart'
  );

  if (pcmPath) {
    args.push('-c:a', 'aac', '-ar', '44100', '-ac', '1', '-b:a', '64k');
  }

  args.push(outMp4Path);

  const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
  job.child = ff;

  let stderrBuf = '';
  ff.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString();
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
  });

  const ffExitPromise = new Promise<number>((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', (code) => resolve(code ?? 1));
  });

  ff.stdin.on('error', () => {
    // Ignore EPIPE when cancelled or ffmpeg exits early; close handler reports error
  });

  const fb = newFb(W, H, lecture.bpp);
  const rgbaBuf = new Uint8ClampedArray(ew * eh * 4);
  const rgbaU32 = new Uint32Array(rgbaBuf.buffer);
  rgbaU32.fill(0xff000000);
  const i420Buf = new Uint8Array((ew * eh * 3) >> 1);

  const sortedUps = [...lecture.ups].sort((a, b) => a.ts - b.ts);
  const lastVideoTs = sortedUps.length ? sortedUps[sortedUps.length - 1].ts : 0;
  const audioDurationMs = lecture.audio ? Math.round((lecture.audio.len / lecture.audio.rate) * 1000) : 0;
  const durationMs = Math.max(lecture.duration || 0, lastVideoTs, audioDurationMs, 1000);
  const totalFrames = Math.max(1, Math.ceil((durationMs + 200) / frameIntervalMs));

  let upIdx = 0;
  let dirty = true;
  let currentFrameBuf: Buffer | null = null;
  let lastProgressAt = Date.now();

  for (let frameIdx = 0; frameIdx <= totalFrames; frameIdx++) {
    if (job.cancelled) {
      try { ff.kill('SIGKILL'); } catch {}
      throw new Error('تم إلغاء عملية التحويل.');
    }

    const currentTimeMs = frameIdx * frameIntervalMs;
    while (upIdx < sortedUps.length && sortedUps[upIdx].ts <= currentTimeMs) {
      applyUpdate(fb, W, H, sortedUps[upIdx]);
      upIdx++;
      dirty = true;
    }

    if (dirty || !currentFrameBuf) {
      renderFbToRgbaAndI420(fb, PAL, W, H, ew, eh, rgbaU32, rgbaBuf, i420Buf);
      // Allocate an immutable snapshot ONLY when a slide actually changes so async pipe writes never tear
      currentFrameBuf = Buffer.from(i420Buf);
      dirty = false;
    }

    if (!ff.stdin.write(currentFrameBuf)) {
      await new Promise<void>((resolve) => {
        const onDone = () => {
          ff.stdin.off('drain', onDone);
          ff.stdin.off('close', onDone);
          ff.stdin.off('error', onDone);
          resolve();
        };
        ff.stdin.once('drain', onDone);
        ff.stdin.once('close', onDone);
        ff.stdin.once('error', onDone);
      });
    }

    const now = Date.now();
    if (now - lastProgressAt > 150 || frameIdx === totalFrames) {
      lastProgressAt = now;
      const frac = Math.min(frameIdx / totalFrames, 1);
      job.progress = Math.min(97, Math.round(22 + frac * 75));
      job.stageText = `ترميز الفيديو القياسي H.264 · ${fmtTime(currentTimeMs)} / ${fmtTime(durationMs)}`;
    }
  }

  job.stageText = 'بناء ملف MP4 النهائي...';
  job.progress = 98;
  ff.stdin.end();

  const exitCode = await ffExitPromise;
  job.child = undefined;

  if (pcmPath) {
    try { fs.rmSync(pcmPath, { force: true }); } catch {}
  }

  if (job.cancelled) {
    throw new Error('تم إلغاء عملية التحويل.');
  }
  if (exitCode !== 0 || !fs.existsSync(outMp4Path)) {
    throw new Error('فشل ترميز الفيديو عبر FFmpeg: ' + (stderrBuf.trim() || `رمز الخطأ ${exitCode}`));
  }

  const stat = fs.statSync(outMp4Path);
  if (stat.size < 1024) {
    throw new Error('ملف الفيديو الناتج فارغ أو غير مكتمل.');
  }

  job.outPath = outMp4Path;
  job.result = {
    sizeBytes: stat.size,
    sizeFormatted: fmtSize(stat.size),
    width: ew,
    height: eh,
    durationMs,
    codec: `H.264 Baseline L${level} + AAC`
  };
  job.progress = 100;
  job.stageText = 'اكتمل التحويل بنجاح!';
  job.status = 'done';
}

export async function runLrecConversionJob(lrecPath: string, job: ServerConvertJob) {
  const outPath = path.join(os.tmpdir(), `svu-${job.id}.mp4`);
  job.tempFiles.push(outPath);
  try {
    job.status = 'processing';
    job.progress = 1;
    job.stageText = 'قراءة وفك ضغط ملف المحاضرة...';
    const buf = fs.readFileSync(lrecPath);
    const lecture = await parseLrecNode(buf, job);
    await encodeLectureWithFfmpeg(lecture, outPath, job);
  } catch (err: any) {
    if (!job.cancelled) {
      job.status = 'error';
      job.error = err?.message || 'حدث خطأ أثناء تحويل المحاضرة.';
    }
    cleanupJobFiles(job, false);
  } finally {
    // Delete source upload file once parsed/finished
    try { fs.rmSync(lrecPath, { force: true }); } catch {}
  }
}

export async function runRawSlidesConversionJob(payloadPath: string, job: ServerConvertJob) {
  const outPath = path.join(os.tmpdir(), `svu-${job.id}.mp4`);
  job.tempFiles.push(outPath);
  try {
    job.status = 'processing';
    job.progress = 5;
    job.stageText = 'تجهيز الشرائح للترميز...';
    const buf = fs.readFileSync(payloadPath);
    const lecture = parseRawSlidePayload(buf);
    await encodeLectureWithFfmpeg(lecture, outPath, job);
  } catch (err: any) {
    if (!job.cancelled) {
      job.status = 'error';
      job.error = err?.message || 'حدث خطأ أثناء تحويل المحاضرة.';
    }
    cleanupJobFiles(job, false);
  } finally {
    try { fs.rmSync(payloadPath, { force: true }); } catch {}
  }
}

export function cleanupJobFiles(job: ServerConvertJob, keepOut = false) {
  for (const f of job.tempFiles) {
    if (keepOut && f === job.outPath) continue;
    try { fs.rmSync(f, { force: true }); } catch {}
  }
}

export function createJobId(): string {
  return crypto.randomUUID();
}
