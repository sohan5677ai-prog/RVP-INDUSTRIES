// Mirrors the authorised-signature artwork (plus the lorry-receipt masthead
// emblems) from client/public into server/src/assets, so the browser-printed
// documents and the PDFKit-drawn ones (tax invoice, purchase verification
// statement, lorry receipt) carry the same marks.
//
//   npm run sync:signature
//
// Run it again whenever any of these PNGs is replaced.
//
// The signature, stamp and Surya signature are DOWNSCALED on the way: the
// masters are ~2 MB scans, PDFKit embeds images at full resolution, and the
// marks print at well under an inch - so every invoice/contract/statement was
// carrying ~5 MB of artwork and taking seconds to build. 600 px wide is still
// over 600 dpi at the printed size.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM = path.join(ROOT, 'client', 'public');
const TO = path.join(ROOT, 'server', 'src', 'assets');
const sharp = createRequire(path.join(ROOT, 'server', 'package.json'))('sharp');
// Print-sized copies for PDFKit: file -> max width in px.
const RESIZE = { 'authorised-sign.png': 600, 'company-stamp.png': 600, 'surya-sign.png': 600 };
const FILES = ['authorised-sign.png', 'company-stamp.png', 'ganesha.png', 'balaji.png', 'surya-sign.png', 'shiva.png', 'kata-ganesha.jpg', 'ganesha.jpg', 'rvp-logo-dark.png'];

mkdirSync(TO, { recursive: true });

let missing = 0;
for (const f of FILES) {
  const src = path.join(FROM, f);
  if (!existsSync(src)) {
    console.error(`  missing  client/public/${f}`);
    missing += 1;
    continue;
  }
  if (RESIZE[f]) {
    await sharp(src)
      .resize({ width: RESIZE[f], withoutEnlargement: true })
      .png({ compressionLevel: 9, palette: false })
      .toFile(path.join(TO, f));
    console.log(`  resized  client/public/${f} -> server/src/assets/${f} (${RESIZE[f]} px wide)`);
    continue;
  }
  copyFileSync(src, path.join(TO, f));
  console.log(`  copied   client/public/${f} -> server/src/assets/${f}`);
}

if (missing) {
  console.error(`\n${missing} file(s) not found. Save the signature and stamp PNGs into client/public first.`);
  process.exit(1);
}
