import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import {
  type ServerConvertJob,
  runLrecConversionJob,
  runRawSlidesConversionJob,
  cleanupJobFiles,
  createJobId
} from './src/server/ffmpegConverter.ts';

const PORT = Number(process.env.PORT) || 3000;
let HAS_FFMPEG = false;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  HAS_FFMPEG = true;
} catch {
  HAS_FFMPEG = false;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LREC_BYTES = 500 * 1024 * 1024; // 500 MB total
const MAX_RAW_BYTES = 100 * 1024 * 1024;  // 100 MB total
const MAX_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB max per HTTP request/response slice

interface UploadSession {
  jobId: string;
  filePath: string;
  bytesWritten: number;
  createdAt: number;
}

const jobs = new Map<string, ServerConvertJob>();
const uploads = new Map<string, UploadSession>();

// Clean up expired jobs, uploads & temp files every 5 minutes
setInterval(() => {
  const cutoff = Date.now() - 20 * 60 * 1000;
  for (const [id, job] of jobs.entries()) {
    if (job.createdAt < cutoff && job.status !== 'processing') {
      cleanupJobFiles(job, false);
      jobs.delete(id);
    }
  }
  for (const [id, up] of uploads.entries()) {
    if (up.createdAt < cutoff) {
      try { fs.rmSync(up.filePath, { force: true }); } catch {}
      uploads.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

function streamRequestToFile(
  req: express.Request,
  destPath: string,
  maxBytes: number,
  startOffset?: number
): Promise<number> {
  return new Promise((resolve, reject) => {
    const isPositional = typeof startOffset === 'number' && startOffset >= 0;
    const ws = isPositional
      ? fs.createWriteStream(destPath, { flags: 'r+', start: startOffset })
      : fs.createWriteStream(destPath, { flags: 'w' });
    let total = 0;
    let failed = false;

    const abort = (err: Error) => {
      if (failed) return;
      failed = true;
      ws.destroy();
      if (!isPositional) {
        try { fs.rmSync(destPath, { force: true }); } catch {}
      }
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        abort(new Error('حجم الملف يتجاوز الحد الأقصى المسموح به.'));
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => req.resume());
      }
    });

    req.on('end', () => {
      if (!failed) ws.end();
    });

    req.on('error', (err) => abort(err));
    ws.on('error', (err) => abort(err));
    ws.on('finish', () => {
      if (!failed) resolve(total);
    });
  });
}

async function startServer() {
  const app = express();

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, engine: HAS_FFMPEG ? 'ffmpeg' : 'client' });
  });

  // Chunked upload flow (bypasses Cloud Run 32 MB HTTP/1.1 request body limit for large .lrec files)
  app.post('/api/convert-upload-init', (_req, res) => {
    const jobId = createJobId();
    const filePath = path.join(os.tmpdir(), `svu-upload-${jobId}.lrec`);
    fs.writeFileSync(filePath, Buffer.alloc(0));
    uploads.set(jobId, {
      jobId,
      filePath,
      bytesWritten: 0,
      createdAt: Date.now()
    });
    res.json({ jobId });
  });

  app.post('/api/convert-upload-chunk/:jobId', async (req, res) => {
    const { jobId } = req.params;
    if (!UUID_RE.test(jobId)) {
      res.status(400).json({ error: 'معرّف رفع غير صالح.' });
      return;
    }
    const up = uploads.get(jobId);
    if (!up) {
      res.status(404).json({ error: 'انتهت جلسة الرفع أو غير موجودة.' });
      return;
    }
    const offsetParam = req.query.offset;
    const offset = offsetParam !== undefined ? Number(offsetParam) : up.bytesWritten;
    if (!Number.isInteger(offset) || offset < 0 || offset >= MAX_LREC_BYTES) {
      res.status(400).json({ error: 'إزاحة الرفع غير صالحة.' });
      return;
    }
    const remaining = MAX_LREC_BYTES - offset;
    try {
      const written = await streamRequestToFile(req, up.filePath, Math.min(MAX_CHUNK_BYTES, remaining), offset);
      up.bytesWritten = Math.max(up.bytesWritten, offset + written);
      res.json({ ok: true, bytesWritten: up.bytesWritten });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'فشل استقبال جزء من الملف.' });
    }
  });

  app.post('/api/convert-upload-finish/:jobId', (req, res) => {
    const { jobId } = req.params;
    if (!UUID_RE.test(jobId)) {
      res.status(400).json({ error: 'معرّف رفع غير صالح.' });
      return;
    }
    const up = uploads.get(jobId);
    if (!up || up.bytesWritten < 64 || !fs.existsSync(up.filePath)) {
      res.status(400).json({ error: 'ملف المحاضرة غير مكتمل أو فارغ.' });
      return;
    }
    uploads.delete(jobId);

    const job: ServerConvertJob = {
      id: jobId,
      status: 'queued',
      progress: 0,
      stageText: 'بدء المعالجة...',
      cancelled: false,
      tempFiles: [up.filePath],
      createdAt: Date.now()
    };
    jobs.set(jobId, job);

    runLrecConversionJob(up.filePath, job);
    res.json({ jobId });
  });

  // Single-request upload for small .lrec files (< 16 MB)
  app.post('/api/convert-lrec', async (req, res) => {
    const jobId = createJobId();
    const uploadPath = path.join(os.tmpdir(), `svu-upload-${jobId}.lrec`);
    try {
      const bytes = await streamRequestToFile(req, uploadPath, MAX_LREC_BYTES);
      if (bytes < 64) {
        try { fs.rmSync(uploadPath, { force: true }); } catch {}
        res.status(400).json({ error: 'ملف المحاضرة فارغ أو تالف.' });
        return;
      }

      const job: ServerConvertJob = {
        id: jobId,
        status: 'queued',
        progress: 0,
        stageText: 'بدء المعالجة...',
        cancelled: false,
        tempFiles: [uploadPath],
        createdAt: Date.now()
      };
      jobs.set(jobId, job);

      runLrecConversionJob(uploadPath, job);
      res.json({ jobId });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'فشل استقبال ملف المحاضرة.' });
    }
  });

  // Demo lecture / pre-parsed slide payload upload
  app.post('/api/convert-raw', async (req, res) => {
    const jobId = createJobId();
    const payloadPath = path.join(os.tmpdir(), `svu-raw-${jobId}.bin`);
    try {
      const bytes = await streamRequestToFile(req, payloadPath, MAX_RAW_BYTES);
      if (bytes < 28) {
        try { fs.rmSync(payloadPath, { force: true }); } catch {}
        res.status(400).json({ error: 'بيانات المحاضرة غير مكتملة.' });
        return;
      }

      const job: ServerConvertJob = {
        id: jobId,
        status: 'queued',
        progress: 0,
        stageText: 'بدء المعالجة...',
        cancelled: false,
        tempFiles: [payloadPath],
        createdAt: Date.now()
      };
      jobs.set(jobId, job);

      runRawSlidesConversionJob(payloadPath, job);
      res.json({ jobId });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'فشل استقبال بيانات الشرائح.' });
    }
  });

  app.get('/api/convert-status/:jobId', (req, res) => {
    const { jobId } = req.params;
    if (!UUID_RE.test(jobId)) {
      res.status(400).json({ error: 'معرّف عملية غير صالح.' });
      return;
    }
    const job = jobs.get(jobId);
    if (!job) {
      res.status(404).json({ error: 'لم يتم العثور على عملية التحويل.' });
      return;
    }
    res.json({
      status: job.status,
      progress: job.progress,
      stageText: job.stageText,
      result: job.result,
      error: job.error
    });
  });

  // Supports both chunked byte-slice downloads (?offset=X&length=Y, bypasses Cloud Run 32 MB response limit)
  // and full file downloads for small files.
  app.get('/api/convert-download/:jobId', (req, res) => {
    const { jobId } = req.params;
    if (!UUID_RE.test(jobId)) {
      res.status(400).json({ error: 'معرّف عملية غير صالح.' });
      return;
    }
    const job = jobs.get(jobId);
    if (!job || job.status !== 'done' || !job.outPath || !fs.existsSync(job.outPath)) {
      res.status(404).json({ error: 'ملف الفيديو غير جاهز أو انتهت صلاحيته.' });
      return;
    }

    const stat = fs.statSync(job.outPath);
    const offsetParam = req.query.offset;
    const lengthParam = req.query.length;

    if (offsetParam !== undefined) {
      const offset = Number(offsetParam);
      const reqLen = lengthParam !== undefined ? Number(lengthParam) : 8 * 1024 * 1024;
      if (!Number.isInteger(offset) || offset < 0 || offset >= stat.size || !Number.isInteger(reqLen) || reqLen <= 0) {
        res.status(400).json({ error: 'نطاق التحميل غير صالح.' });
        return;
      }
      const sliceLen = Math.min(reqLen, MAX_CHUNK_BYTES, stat.size - offset);
      const buf = Buffer.allocUnsafe(sliceLen);
      const fd = fs.openSync(job.outPath, 'r');
      try {
        const bytesRead = fs.readSync(fd, buf, 0, sliceLen, offset);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Total-Size', String(stat.size));
        res.send(bytesRead === sliceLen ? buf : buf.subarray(0, bytesRead));
      } finally {
        fs.closeSync(fd);
      }
      return;
    }

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(job.outPath);
  });

  app.post('/api/convert-cancel/:jobId', (req, res) => {
    const { jobId } = req.params;
    if (!UUID_RE.test(jobId)) {
      res.status(400).json({ error: 'معرّف عملية غير صالح.' });
      return;
    }
    const up = uploads.get(jobId);
    if (up) {
      try { fs.rmSync(up.filePath, { force: true }); } catch {}
      uploads.delete(jobId);
    }
    const job = jobs.get(jobId);
    if (job) {
      job.cancelled = true;
      job.status = 'cancelled';
      if (job.child) {
        try { job.child.kill('SIGKILL'); } catch {}
      }
      cleanupJobFiles(job, false);
    }
    res.json({ ok: true });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
