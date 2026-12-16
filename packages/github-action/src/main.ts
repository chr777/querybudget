import { runAction } from './run.js';

const code = await runAction({
  io: { env: process.env, write: (line) => process.stdout.write(`${line}\n`) },
  fetch: (url, init) => fetch(url, init),
});
process.exitCode = code;
