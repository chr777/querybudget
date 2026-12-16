// Bundles the action into a single committed file: GitHub runs actions
// without installing dependencies. CI rebuilds it and fails on any diff.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  conditions: ['@querybudget/source'],
  // pg optionally requires pg-native; it is never used here.
  external: ['pg-native'],
  // CommonJS dependencies (pg) call require() for Node.js built-ins.
  banner: {
    js: "import { createRequire as __qbCreateRequire } from 'node:module';\nconst require = __qbCreateRequire(import.meta.url);",
  },
  legalComments: 'eof',
  minify: false,
  sourcemap: false,
  logLevel: 'warning',
});
