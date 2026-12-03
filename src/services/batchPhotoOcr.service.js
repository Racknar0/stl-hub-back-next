import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { boundedBox, inspectBatchQrImage } from './batchQrDetector.service.js';

const entrypoint = fileURLToPath(new URL('../../scripts/batch-photo-ocr.py', import.meta.url));
const pythonPath = fileURLToPath(new URL(process.platform === 'win32'
  ? '../../tmp/batch-ocr-venv/Scripts/python.exe'
  : '../../tmp/batch-ocr-venv/bin/python', import.meta.url));

let worker;
let ocrTail = Promise.resolve();

function stopWorker(instance, error) {
  if (worker === instance) worker = null;
  clearTimeout(instance.idle);
  const job = instance.job;
  instance.job = null;
  if (job) {
    clearTimeout(job.timeout);
    job.reject(error);
  }
  if (instance.child.exitCode === null && !instance.child.killed) instance.child.kill();
}

function startWorker() {
  const child = spawn(pythonPath, ['-u', entrypoint], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const instance = { child, job: null, idle: null, errorTail: '' };
  const lines = createInterface({ input: child.stdout });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { instance.errorTail = (instance.errorTail + chunk).slice(-600); });
  child.on('error', error => stopWorker(instance, new Error('No se pudo iniciar RapidOCR: ' + error.message)));
  child.stdin.on('error', error => stopWorker(instance, error));
  child.once('close', () => stopWorker(instance, new Error('RapidOCR se detuvo. ' + instance.errorTail.trim())));
  lines.on('line', line => {
    const job = instance.job;
    if (!job) return;
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      stopWorker(instance, new Error('Respuesta inválida de RapidOCR'));
      return;
    }
    instance.job = null;
    clearTimeout(job.timeout);
    instance.idle = setTimeout(() => {
      if (worker === instance) worker = null;
      child.stdin.end();
    }, 90_000);
    instance.idle.unref();
    if (!Array.isArray(response?.findings)) job.reject(new Error(response?.error || 'El análisis de texto falló'));
    else job.resolve(response.findings);
  });
  return instance;
}

function readPhotoText(data) {
  const result = ocrTail.then(() => new Promise((resolve, reject) => {
    const instance = worker ??= startWorker();
    clearTimeout(instance.idle);
    const timeout = setTimeout(() => stopWorker(instance, new Error('RapidOCR agotó el tiempo para analizar la foto')), 45_000);
    instance.job = { resolve, reject, timeout };
    instance.child.stdin.write(JSON.stringify({ image: data.toString('base64') }) + '\n');
  }));
  ocrTail = result.catch(() => {});
  return result;
}

export async function inspectBatchPhotoImage(input) {
  const result = await inspectBatchQrImage(input);
  const { data, info } = await sharp(input, { limitInputPixels: 36_000_000 })
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' })
    .jpeg({ quality: 90 })
    .toBuffer({ resolveWithObject: true });

  const lines = await readPhotoText(data);
  for (const { type, text, points } of lines) {
    if (typeof text !== 'string' || !text || !Array.isArray(points) || !points.length) continue;
    const box = boundedBox(points, result.width / info.width, result.height / info.height, result.width, result.height);
    if (box) result.findings.push({ kind: 'text', text, textType: type, box });
  }
  return result;
}
