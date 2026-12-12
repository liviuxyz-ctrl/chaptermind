import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../../src/shared/discovery/retrieval-evidence.ts', import.meta.url))],
  platform: 'node', target: 'node24', bundle: true, format: 'esm', write: false,
});
const { runRetrievalEvidence } = await import('data:text/javascript;base64,' +
  Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const evidence = await runRetrievalEvidence({
  nowMs: () => performance.now(),
  rssBytes: () => process.memoryUsage.rss(),
});
console.log(JSON.stringify({ node: process.version, ...evidence }, null, 2));
