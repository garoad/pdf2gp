import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { overfilledMeasures, parseNotation } from './notation.mjs';
import { alignParts } from './measure-alignment.mjs';

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
const maxScoreFileSize = 20 * 1024 * 1024;
const maxAnalysisRequests = 2;
const maxSourceBytes = 128 * 1024 * 1024;
const maxCachedSources = 64;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const sources = new Map();
let sourceBytes = 0;
let activeAnalyses = 0;

const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html'],
  ['/styles.css', 'styles.css', 'text/css'],
  ['/app.js', 'app.js', 'text/javascript'],
].map(async ([url, filename, type]) => [url, {
  content: await readFile(new URL(`../public/${filename}`, import.meta.url)),
  type: `${type}; charset=utf-8`,
}])));

class ClientError extends Error {
  constructor(message, status = 400, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function json(response, status, result) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(result));
}

async function readBytes(request, maxBytes, limitMessage = '요청 크기 제한을 넘었습니다.') {
  if (Number(request.headers['content-length']) > maxBytes) {
    request.resume();
    throw new ClientError(limitMessage, 413);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > maxBytes) {
      request.resume();
      throw new ClientError(limitMessage, 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function readJson(request, maxBytes) {
  if (!/^application\/json\b/i.test(request.headers['content-type'] || '')) {
    throw new ClientError('JSON 형식의 요청이 필요합니다.', 415);
  }
  const bytes = await readBytes(request, maxBytes);
  let value;
  try {
    value = JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    throw new ClientError('UTF-8 JSON 형식을 확인해 주세요.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClientError('요청 형식을 확인해 주세요.');
  return value;
}

function analyzeInWorker(pdf, filename, response) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./analyze-worker.mjs', import.meta.url), {
      workerData: { data: pdf, filename },
      transferList: [pdf.buffer],
    });
    const cancel = () => { void worker.terminate(); };
    const timeout = setTimeout(cancel, 20 * 60 * 1000);
    response.once('close', cancel);
    worker.once('message', ({ result, error }) => {
      if (error) reject(new ClientError(error, 422));
      else resolve(result);
      cancel();
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timeout);
      response.off('close', cancel);
      reject(new ClientError('PDF 처리가 중단되었습니다. 파일을 나눠 다시 시도해 주세요.', 422));
    });
    if (response.destroyed) cancel();
  });
}

async function analyze(request, response) {
  if (activeAnalyses >= maxAnalysisRequests) {
    request.resume();
    throw new ClientError('다른 PDF를 읽고 있습니다. 잠시 후 다시 시도해 주세요.', 503);
  }
  activeAnalyses++;
  try {
    const { data, filename } = await readJson(request, Math.ceil(maxScoreFileSize / 3) * 4 + 4096);
    if (typeof filename !== 'string' || !filename.trim() || filename.length > 255 || typeof data !== 'string' || !data) {
      throw new ClientError('PDF 파일을 선택해 주세요.');
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > maxScoreFileSize) throw new ClientError('PDF는 파일당 20 MB까지 올릴 수 있습니다.', 413);
    if (bytes.subarray(0, 1024).indexOf('%PDF-') < 0) throw new ClientError('올린 파일의 PDF 형식을 확인해 주세요.', 422);
    const result = await analyzeInWorker(Uint8Array.from(bytes), filename, response);
    json(response, 200, result);
  } finally {
    activeAnalyses--;
  }
}

function cacheSource(bytes, filename, trackCount) {
  while (sourceBytes + bytes.length > maxSourceBytes || sources.size >= maxCachedSources) {
    const [oldestId, oldest] = sources.entries().next().value;
    sources.delete(oldestId);
    sourceBytes -= oldest.bytes.length;
  }
  const id = randomUUID();
  sources.set(id, { bytes, filename, trackCount });
  sourceBytes += bytes.length;
  return id;
}

async function importScore(request, response) {
  let filename;
  try {
    filename = decodeURIComponent(request.headers['x-file-name'] ?? '').normalize('NFC');
  } catch {
    throw new ClientError('파일 이름을 확인해 주세요.');
  }
  if (!filename.trim() || filename.length > 255 || /[\u0000-\u001f]/u.test(filename)) {
    throw new ClientError('파일 이름을 확인해 주세요.');
  }
  const { loadStructuredScore, previewStructuredScore, structuredScoreType } = await import('./structured-score.mjs');
  if (!structuredScoreType(filename)) throw new ClientError('MusicXML 또는 Guitar Pro 형식의 파일을 선택해 주세요.', 415);
  const bytes = await readBytes(request, maxScoreFileSize, '악보는 파일당 20 MB까지 올릴 수 있습니다.');
  if (!bytes.length) throw new ClientError('파일이 비어 있습니다.', 422);

  let score;
  let preview;
  try {
    score = loadStructuredScore(bytes, filename);
    preview = previewStructuredScore(score, filename);
  } catch (error) {
    throw new ClientError(error.message, 422);
  }
  const sourceId = cacheSource(bytes, filename, score.tracks.length);
  json(response, 200, { ...preview, sourceId, fileName: filename });
}

async function projectFromInput(body) {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const artist = typeof body.artist === 'string' ? body.artist.trim() : '';
  const tempo = body.tempo == null ? undefined : Number(body.tempo);
  if (!title || title.length > 200 || artist.length > 200) throw new ClientError('곡 제목과 아티스트를 확인해 주세요.');
  if (tempo != null && (!Number.isInteger(tempo) || tempo < 20 || tempo > 400)) {
    throw new ClientError('템포를 20~400 사이의 정수로 입력해 주세요.');
  }
  if (!Array.isArray(body.parts) || body.parts.length < 1 || body.parts.length > 32) {
    throw new ClientError('파트를 1~32개 추가해 주세요.');
  }

  const meters = [];
  const parts = body.parts.map((part, index) => {
    const name = typeof part?.name === 'string' ? part.name.trim() : '';
    const label = name || `파트 ${index + 1}`;
    try {
      if (!name || name.length > 120) throw new Error('파트 이름을 확인해 주세요.');
      if (part.sourceId != null || part.sourceTrackIndex != null) {
        const { sourceId, sourceTrackIndex } = part;
        if (typeof sourceId !== 'string' || !Number.isInteger(sourceTrackIndex) || sourceTrackIndex < 0) {
          throw new Error('원본 악보의 파트를 확인해 주세요.');
        }
        return { name, sourceId, sourceTrackIndex };
      }
      const { instrument, notation, tuning, capo } = part;
      const lyrics = part.lyrics ?? '';
      if (instrument !== 'drums' && (!Number.isInteger(instrument) || instrument < 0 || instrument > 127)) {
        throw new Error('악기를 선택해 주세요.');
      }
      if (typeof lyrics !== 'string' || lyrics.length > 32_000) throw new Error('가사를 32,000자 이내로 입력해 주세요.');
      if (typeof notation !== 'string' || !notation.trim()) throw new Error('음표를 입력해 주세요.');
      if (tuning != null && (!Array.isArray(tuning) || tuning.length < 1 || tuning.length > 12 ||
          tuning.some(pitch => !Number.isInteger(pitch) || pitch < 0 || pitch > 127))) throw new Error('타브 튜닝을 확인해 주세요.');
      if (capo != null && (!Number.isInteger(capo) || capo < 0 || capo > 24)) throw new Error('카포 위치를 확인해 주세요.');
      const measures = parseNotation(notation);
      if (!measures.length || measures.length > 1000) throw new Error('마디를 1~1,000개 입력해 주세요.');
      if (instrument === 'drums' && measures.some(measure => (measure.voices || [measure.events]).some(voice =>
        voice.some(event => event.strings?.length)))) throw new Error('드럼 파트에는 줄 번호와 프렛 대신 MIDI 음이름을 입력해 주세요.');
      const [overfilled] = overfilledMeasures(measures);
      if (overfilled) throw new Error(`${overfilled}마디의 음가 합계가 박자표를 넘습니다.`);
      for (const [bar, { beats, beatType }] of measures.entries()) {
        const meter = `${beats}/${beatType}`;
        if (meters[bar] && meters[bar] !== meter) throw new Error(`${bar + 1}마디의 박자표 ${meter}를 다른 파트(${meters[bar]})와 맞춰 주세요.`);
        meters[bar] = meter;
      }
      return { name, instrument, lyrics, tuning, capo, measures };
    } catch (error) {
      throw new ClientError(`${label} · ${error.message}`, 422);
    }
  });
  if (body.concertKeys != null) {
    const keys = body.concertKeys;
    if (!Array.isArray(keys) || !keys.every(key => Number.isInteger(key) && key >= -7 && key <= 7)) {
      throw new ClientError('합주보의 조표를 확인해 주세요.');
    }
    const transcribed = parts.filter(part => part.measures);
    if (keys.length === Math.max(...transcribed.map(part => part.measures.length))) {
      for (const part of transcribed) {
        for (const [index, bar] of part.measures.entries()) bar.keySignature = keys[index];
      }
    }
  }

  const referenced = new Map();
  for (const { sourceId, sourceTrackIndex, name } of parts) {
    if (sourceId == null) continue;
    const entry = sources.get(sourceId);
    if (!entry) throw new ClientError('원본 악보를 다시 불러와 주세요.', 410, { sourceId });
    if (sourceTrackIndex >= entry.trackCount) throw new ClientError(`${name} · 원본 악보에서 해당 파트를 찾지 못했습니다.`, 422);
    referenced.set(sourceId, entry);
  }
  if (referenced.size) {
    const { loadStructuredScore } = await import('./structured-score.mjs');
    const scores = new Map();
    for (const [id, entry] of referenced) {
      if (sources.get(id) === entry) {
        sources.delete(id);
        sources.set(id, entry);
      }
      scores.set(id, loadStructuredScore(entry.bytes, entry.filename));
    }
    for (const [index, part] of parts.entries()) {
      if (part.sourceId == null) continue;
      parts[index] = { name: part.name, source: { score: scores.get(part.sourceId), trackIndex: part.sourceTrackIndex } };
    }
  }
  return { title, artist, tempo, parts };
}

async function alignProject(request, response) {
  const { parts, guides } = await readJson(request, 4 * 1024 * 1024);
  if (!Array.isArray(parts) || !Array.isArray(guides) || parts.length > 32 || guides.length > 32 ||
      [...parts, ...guides].some(item => !item || typeof item !== 'object')) {
    throw new ClientError('동기화할 PDF 파트 정보를 확인해 주세요.');
  }
  let aligned;
  try {
    aligned = alignParts(parts, guides);
  } catch (error) {
    throw new ClientError(error.message, 422);
  }
  json(response, 200, aligned);
}

async function downloadScore(request, response) {
  const project = await projectFromInput(await readJson(request, 4 * 1024 * 1024));
  const { exportGuitarPro } = await import('./guitar-pro.mjs');
  let bytes;
  try {
    bytes = await exportGuitarPro(project);
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) throw new ClientError(error.message, 422);
    throw error;
  }
  const filename = `${project.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').toWellFormed()}.gp`;
  const encodedName = encodeURIComponent(filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
  response.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="score.gp"; filename*=UTF-8''${encodedName}`,
    'Content-Length': bytes.byteLength,
    'Cache-Control': 'no-store',
  });
  response.end(bytes);
}

const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  const pathname = request.url?.split('?')[0];
  const asset = assets.get(pathname);
  try {
    if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
      response.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': asset.content.length, 'Cache-Control': 'no-cache' });
      response.end(request.method === 'HEAD' ? undefined : asset.content);
    } else if (request.method === 'POST' && pathname === '/api/analyze') {
      await analyze(request, response);
    } else if (request.method === 'POST' && pathname === '/api/import') {
      await importScore(request, response);
    } else if (request.method === 'POST' && pathname === '/api/align') {
      await alignProject(request, response);
    } else if (request.method === 'POST' && pathname === '/api/export') {
      await downloadScore(request, response);
    } else {
      json(response, 404, { error: '요청한 경로를 찾지 못했습니다.' });
    }
  } catch (error) {
    if (response.destroyed) return;
    if (error instanceof ClientError) json(response, error.status, { error: error.message, ...error.details });
    else {
      console.error(error);
      json(response, 500, { error: '서버에서 악보를 처리하지 못했습니다.' });
    }
  }
});

server.listen(port, host, () => {
  const localHost = host.includes(':') ? `[${host}]` : host;
  console.log(`파트보 http://${localHost}:${server.address().port}`);
});
