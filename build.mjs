import { build } from 'esbuild';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
const options = { bundle: true, format: 'iife', target: 'es2022', charset: 'utf8', legalComments: 'eof' };
const page = await build({ ...options, entryPoints: ['src/page-main.ts'], write: false, sourcemap: false });
const pageCode = page.outputFiles[0].text;
const header = await readFile('src/header-single.txt', 'utf8');
await mkdir('dist', { recursive: true });
await build({ ...options, entryPoints: ['src/combined-main.ts'], banner: { js: header },
  define: { __PRETRANS_PAGE_BUNDLE__: JSON.stringify(pageCode) }, outfile: 'dist/aheadsubs.user.js' });
await writeFile('dist/aheadsubs.meta.js', header);
console.log('[build] dist/aheadsubs.user.js and dist/aheadsubs.meta.js');
