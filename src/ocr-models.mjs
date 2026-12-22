import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const modelDirectory = fileURLToPath(new URL('../.cache/ocr/', import.meta.url));

async function download() {
  const [{ ARTIFACTS, MODEL_ROLES }, { unzipSync }] = await Promise.all([
    import('homr-web/internal'), import('fflate')
  ]);
  await mkdir(modelDirectory, { recursive: true });
  const checkpoints = 'https://github.com/liebharc/homr/releases/download/onnx_checkpoints';
  const rapidOcr = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.9.2/onnx';
  const tabModels = 'https://github.com/jymen/homr-web/releases/download/models-homr0.7.0';
  const roles = ['segnet', 'encoder', 'decoder', 'ocrRecognize', 'ocrDetect', 'ocrClassify', 'tabDigits'];
  for (const role of roles) {
    const { sha256, urlPath, bytes } = ARTIFACTS[MODEL_ROLES[role].cpu];
    const name = basename(urlPath);
    const target = resolve(modelDirectory, name);
    const cached = await readFile(target).catch(() => null);
    if (cached && createHash('sha256').update(cached).digest('hex') === sha256) continue;

    let url;
    switch (role) {
      case 'ocrRecognize': url = `${rapidOcr}/PP-OCRv6/rec/${name}`; break;
      case 'ocrDetect': url = `${rapidOcr}/PP-OCRv6/det/${name}`; break;
      case 'ocrClassify': url = `${rapidOcr}/PP-OCRv4/cls/${name}`; break;
      case 'tabDigits': url = `${tabModels}/${name}`; break;
      default: url = `${checkpoints}/${name.replace(/\.onnx$/, '.zip')}`;
    }
    console.log(`OCR 모델 다운로드 중 (${role})`);
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error(`${role}: HTTP ${response.status}`);
    let data = new Uint8Array(await response.arrayBuffer());
    if (url.endsWith('.zip')) {
      data = Object.values(unzipSync(data, { filter: entry => basename(entry.name) === name }))[0];
    }
    if (!data || data.length !== bytes || createHash('sha256').update(data).digest('hex') !== sha256) {
      throw new Error(`${role}: 모델 파일의 해시가 일치하지 않습니다.`);
    }
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, data);
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  await writeFile(resolve(modelDirectory, 'ready'), '0.6.3\n');
  console.log('OCR 모델 설치 완료');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await download();
  } catch (error) {
    console.error(`OCR 모델을 설치할 수 없습니다. ${error.message}`);
    process.exitCode = 1;
  }
}
