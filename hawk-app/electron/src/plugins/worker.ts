import { workerData, parentPort } from 'node:worker_threads';
import { executeScript } from './sandbox';

const port = parentPort!;
executeScript(
  workerData,
  (name, input) =>
    new Promise((resolve, reject) => {
      port.once('message', ({ value, error }) => (error ? reject(new Error(error)) : resolve(value)));
      port.postMessage({ name, input });
    }),
).then(
  (value) => port.postMessage({ done: true, value }),
  (err) => port.postMessage({ error: String(err?.message || err).slice(0, 512) }),
);
