import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

/**
 * WhatsApp-safe copies of inspection videos.
 *
 * The inspector page records with the browser's MediaRecorder, which always
 * writes a *fragmented* MP4 (moov + mvex, then moof/mdat pairs). The codecs
 * are fine (H.264 + AAC) and every browser plays it, but WhatsApp's media
 * engine rejects the layout: Meta answers 131053 "Media file scrutiny for the
 * file failed with mediaEngineStatus: 0". Re-muxing into a plain progressive
 * MP4 (one moov with full sample tables, moved to the front) fixes it - a
 * stream copy, no re-encode, about a second for a 2 MB clip.
 */

/** True when the buffer is an MP4 whose top level carries movie fragments. */
export function isFragmentedMp4(buf: Buffer): boolean {
  let p = 0;
  while (p + 8 <= buf.length) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    if (type === 'moof') return true;
    if (size === 1) {
      if (p + 16 > buf.length) break;
      size = Number(buf.readBigUInt64BE(p + 8));
    } else if (size === 0) {
      break; // box runs to the end of the file
    }
    if (size < 8) break;
    p += size;
  }
  return false;
}

/** Path to the bundled ffmpeg binary, or null when it is not installed. */
function ffmpegPath(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const p = require('ffmpeg-static') as string | null;
    return p || null;
  } catch {
    return null;
  }
}

/** Stream-copy `input` into a progressive, faststart MP4. Throws on failure. */
export async function remuxToProgressiveMp4(input: Buffer, timeoutMs = 60_000): Promise<Buffer> {
  const bin = ffmpegPath();
  if (!bin) throw new Error('ffmpeg-static is not installed');
  const dir = await mkdtemp(join(tmpdir(), 'wa-video-'));
  const inPath = join(dir, 'in.mp4');
  const outPath = join(dir, 'out.mp4');
  try {
    await writeFile(inPath, input);
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-y', '-i', inPath, '-map', '0', '-c', 'copy', '-movflags', '+faststart', outPath], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      proc.stderr.on('data', (d) => { stderr += String(d); });
      const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error('ffmpeg timed out')); }, timeoutMs);
      proc.on('error', (e) => { clearTimeout(timer); reject(e); });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(0, 300)}`));
      });
    });
    return await readFile(outPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Where the WhatsApp copy of `<dir>/<name>.mp4` lives: `<dir>/<name>_wa.mp4`. */
export function waCopyPath(storagePath: string): string {
  return storagePath.replace(/\.mp4$/i, '_wa.mp4');
}
