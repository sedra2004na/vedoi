/**
 * Client adapter for the server-side FFmpeg (libx264 Baseline L4.0 + AAC) conversion API.
 * Uses chunked 4 MB uploads and chunked 8 MB downloads so large lectures (50–500 MB)
 * never hit reverse-proxy / Cloud Run 32 MB request or response body limits.
 */

import { ConvertResult, fmtSize } from './videoConverter';

const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;   // 4 MB per upload chunk
const DOWNLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB per download slice

async function deflateBytes(u8: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function fetchWithRetry(url: string, init: RequestInit, retries = 2): Promise<Response> {
  let lastErr: any;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, init);
      if (res.ok || (res.status >= 400 && res.status < 500)) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw lastErr || new Error('فشل الاتصال بالخادم.');
}

export async function isServerFfmpegAvailable(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch('/api/health', { signal: ctrl.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok && data.engine === 'ffmpeg') return true;
      }
    } catch {
      // retry once in case backend just woke up
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function packDemoSlidesPayload(lecture: any): Promise<Blob> {
  const W = lecture.W;
  const H = lecture.H;
  const duration = Math.max(1000, Math.round(lecture.duration || 0));
  const slides = (lecture.ups || []).filter((u: any) => u.rects && u.rects.length > 0);
  const audioRate = lecture.audio?.rate || 0;
  const audioLen = lecture.audio?.len || 0;

  const compressedSlides: { ts: number; bytes: Uint8Array }[] = [];
  for (const s of slides) {
    const r = s.rects[0];
    const rawBytes = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
    const comp = await deflateBytes(rawBytes);
    compressedSlides.push({ ts: Math.round(s.ts || 0), bytes: comp });
  }

  const header = new ArrayBuffer(28);
  const hdv = new DataView(header);
  hdv.setUint8(0, 0x53); // S
  hdv.setUint8(1, 0x56); // V
  hdv.setUint8(2, 0x55); // U
  hdv.setUint8(3, 0x52); // R
  hdv.setUint32(4, W, true);
  hdv.setUint32(8, H, true);
  hdv.setUint32(12, duration, true);
  hdv.setUint32(16, compressedSlides.length, true);
  hdv.setUint32(20, audioRate, true);
  hdv.setUint32(24, audioLen, true);

  const parts: BlobPart[] = [header];
  for (const cs of compressedSlides) {
    const sh = new ArrayBuffer(8);
    const sdv = new DataView(sh);
    sdv.setUint32(0, cs.ts, true);
    sdv.setUint32(4, cs.bytes.byteLength, true);
    const copy = new Uint8Array(cs.bytes.byteLength);
    copy.set(cs.bytes);
    parts.push(sh, copy);
  }

  if (audioLen > 0 && lecture.audio?.pcm) {
    const pcmSlice: Float32Array = lecture.audio.pcm.slice(0, audioLen);
    const audioBuf = new ArrayBuffer(pcmSlice.byteLength);
    new Uint8Array(audioBuf).set(new Uint8Array(pcmSlice.buffer, pcmSlice.byteOffset, pcmSlice.byteLength));
    parts.push(audioBuf);
  }

  return new Blob(parts, { type: 'application/octet-stream' });
}

async function uploadFileChunked(
  file: File,
  onProgress: (pct: number, stageText: string) => void,
  cancelToken: { cancelled: boolean }
): Promise<string> {
  const initRes = await fetchWithRetry('/api/convert-upload-init', { method: 'POST' });
  if (!initRes.ok) {
    const errJson = await initRes.json().catch(() => null);
    throw new Error(errJson?.error || 'تعذر تهيئة رفع ملف المحاضرة.');
  }
  const { jobId } = await initRes.json();
  if (!jobId) throw new Error('لم يتم استلام معرّف جلسة الرفع.');

  const totalSize = file.size;
  let offset = 0;

  while (offset < totalSize) {
    if (cancelToken.cancelled) {
      fetch(`/api/convert-cancel/${jobId}`, { method: 'POST' }).catch(() => {});
      throw new Error('تم إلغاء عملية التحويل.');
    }

    const end = Math.min(offset + UPLOAD_CHUNK_BYTES, totalSize);
    const chunkBlob = file.slice(offset, end);
    const chunkRes = await fetchWithRetry(`/api/convert-upload-chunk/${jobId}?offset=${offset}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: chunkBlob
    });

    if (!chunkRes.ok) {
      const errJson = await chunkRes.json().catch(() => null);
      throw new Error(errJson?.error || 'فشل إرسال جزء من ملف المحاضرة.');
    }

    offset = end;
    const upPct = Math.round((offset / totalSize) * 100);
    onProgress(0.02 + (offset / totalSize) * 0.12, `رفع ملف المحاضرة ${upPct}%...`);
  }

  if (cancelToken.cancelled) {
    fetch(`/api/convert-cancel/${jobId}`, { method: 'POST' }).catch(() => {});
    throw new Error('تم إلغاء عملية التحويل.');
  }

  const finRes = await fetchWithRetry(`/api/convert-upload-finish/${jobId}`, { method: 'POST' });
  if (!finRes.ok) {
    const errJson = await finRes.json().catch(() => null);
    throw new Error(errJson?.error || 'تعذر بدء الترميز بعد الرفع.');
  }

  return jobId;
}

async function downloadResultChunked(
  jobId: string,
  totalBytes: number,
  onProgress: (pct: number, stageText: string) => void,
  cancelToken: { cancelled: boolean }
): Promise<Blob> {
  const parts: ArrayBuffer[] = [];
  let offset = 0;

  while (offset < totalBytes) {
    if (cancelToken.cancelled) {
      throw new Error('تم إلغاء عملية التحويل.');
    }

    const length = Math.min(DOWNLOAD_CHUNK_BYTES, totalBytes - offset);
    const res = await fetchWithRetry(
      `/api/convert-download/${jobId}?offset=${offset}&length=${length}`,
      { cache: 'no-store' }
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => null);
      throw new Error(errJson?.error || 'تعذر استلام جزء من ملف الفيديو الناتج.');
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength === 0) {
      throw new Error('انقطع استلام ملف الفيديو قبل اكتماله. يُرجى المحاولة مجدداً.');
    }
    parts.push(buf);
    offset += buf.byteLength;

    const dlPct = Math.min(100, Math.round((offset / totalBytes) * 100));
    onProgress(0.90 + (offset / totalBytes) * 0.09, `تجهيز ملف الفيديو للعرض والتنزيل ${dlPct}%...`);
  }

  if (offset !== totalBytes) {
    throw new Error('حجم ملف الفيديو المستلم غير مكتمل. يُرجى إعادة المحاولة.');
  }

  return new Blob(parts, { type: 'video/mp4' });
}

export async function convertWithServerFfmpeg(
  file: File | null,
  parsedLecture: any,
  onProgress: (pct: number, stageText: string) => void,
  cancelToken: { cancelled: boolean }
): Promise<ConvertResult> {
  onProgress(0.02, 'جاري تجهيز المحاضرة للتحويل...');

  let jobId: string;
  if (file) {
    jobId = await uploadFileChunked(file, onProgress, cancelToken);
  } else {
    const payload = await packDemoSlidesPayload(parsedLecture);
    const uploadRes = await fetchWithRetry('/api/convert-raw', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: payload
    });
    if (!uploadRes.ok) {
      const errJson = await uploadRes.json().catch(() => null);
      throw new Error(errJson?.error || 'تعذر بدء عملية التحويل عبر الخادم.');
    }
    const json = await uploadRes.json();
    jobId = json.jobId;
  }

  if (!jobId) throw new Error('لم يتم استلام معرّف عملية التحويل.');

  let finalMeta: any = null;

  while (true) {
    if (cancelToken.cancelled) {
      fetch(`/api/convert-cancel/${jobId}`, { method: 'POST' }).catch(() => {});
      throw new Error('تم إلغاء عملية التحويل.');
    }

    const stRes = await fetchWithRetry(`/api/convert-status/${jobId}`, { cache: 'no-store' });
    if (!stRes.ok) {
      throw new Error('فقدان الاتصال بعملية التحويل.');
    }
    const st = await stRes.json();

    if (st.status === 'error') {
      throw new Error(st.error || 'حدث خطأ أثناء ترميز الفيديو.');
    }
    if (st.status === 'cancelled') {
      throw new Error('تم إلغاء عملية التحويل.');
    }
    if (st.status === 'done') {
      finalMeta = st.result;
      onProgress(0.90, 'تجهيز ملف الفيديو للعرض والتنزيل...');
      break;
    }

    const mappedPct = 0.14 + Math.max(0, Math.min(1, (st.progress || 0) / 100)) * 0.76;
    onProgress(mappedPct, st.stageText || 'جاري الترميز القياسي H.264...');
    await new Promise((r) => setTimeout(r, 350));
  }

  if (cancelToken.cancelled) {
    throw new Error('تم إلغاء عملية التحويل.');
  }

  const totalBytes = finalMeta?.sizeBytes || 0;
  let blob: Blob;
  if (totalBytes > 0) {
    blob = await downloadResultChunked(jobId, totalBytes, onProgress, cancelToken);
  } else {
    const dlRes = await fetchWithRetry(`/api/convert-download/${jobId}`, { cache: 'no-store' });
    if (!dlRes.ok) throw new Error('تعذر تحميل ملف الفيديو الناتج.');
    blob = new Blob([await dlRes.arrayBuffer()], { type: 'video/mp4' });
  }

  if (!blob || blob.size < 1024) {
    throw new Error('ملف الفيديو المستلم فارغ أو غير مكتمل.');
  }

  return {
    blob,
    sizeBytes: blob.size,
    sizeFormatted: fmtSize(blob.size),
    width: finalMeta?.width || parsedLecture.W,
    height: finalMeta?.height || parsedLecture.H,
    durationMs: finalMeta?.durationMs || parsedLecture.duration,
    codec: finalMeta?.codec || 'H.264 Baseline + AAC'
  };
}
