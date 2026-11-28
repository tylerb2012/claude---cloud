// Inlines trenches/engine.js into trenches/ui.html. Writes a single-file page (default
// dist-trenches/trench-radar.html) and public/trenches.html for the deployed site.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const engine = readFileSync('trenches/engine.js', 'utf8').replace(/^export /gm, '');
const ui = readFileSync('trenches/ui.html', 'utf8');
if (!ui.includes('/*ENGINE*/')) throw new Error('placeholder missing');
const page = ui.replace('/*ENGINE*/', () => engine);
const out = process.argv[2] ?? 'dist-trenches/trench-radar.html';
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, page);
mkdirSync('public', { recursive: true });
writeFileSync('public/trenches.html', `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n</head>\n<body>\n${page}\n</body>\n</html>\n`);
console.log('wrote', out, 'and public/trenches.html');
