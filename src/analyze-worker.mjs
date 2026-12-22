import { parentPort, workerData } from 'node:worker_threads';
import { analyzePdf } from './analyze.mjs';

try {
  parentPort.postMessage({ result: await analyzePdf(workerData.data, workerData.filename) });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
