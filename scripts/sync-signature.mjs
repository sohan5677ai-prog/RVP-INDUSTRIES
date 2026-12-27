// Mirrors the logo and lorry-receipt masthead emblems from client/public into server/src/assets, so the browser-printed
// documents and the PDFKit-drawn ones (tax invoice, purchase verification
// statement, lorry receipt) carry the same marks.
//
//   npm run sync:signature
//
// Run it again whenever any of these PNGs is replaced.
//
// The company stamp and the signatures are NOT handled here: they must never be
// in client/public, which anyone can download. Replace them directly in
// server/src/private-assets (600 px wide is plenty for print).

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM = path.join(ROOT, 'client', 'public');
const TO = path.join(ROOT, 'server', 'src', 'assets');
const FILES = ['ganesha.png', 'balaji.png', 'shiva.png', 'kata-ganesha.jpg', 'ganesha.jpg', 'rvp-logo-dark.png'];

mkdirSync(TO, { recursive: true });

let missing = 0;
for (const f of FILES) {
  const src = path.join(FROM, f);
  if (!existsSync(src)) {
    console.error(`  missing  client/public/${f}`);
    missing += 1;
    continue;
  }
  copyFileSync(src, path.join(TO, f));
  console.log(`  copied   client/public/${f} -> server/src/assets/${f}`);
}

if (missing) {
  console.error(`\n${missing} file(s) not found. Save them into client/public first.`);
  process.exit(1);
}
