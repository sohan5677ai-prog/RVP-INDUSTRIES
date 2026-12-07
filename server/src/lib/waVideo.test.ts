import { describe, it, expect } from 'vitest';
import { isFragmentedMp4, waCopyPath } from './waVideo.js';

function box(type: string, payload = 0): Buffer {
  const b = Buffer.alloc(8 + payload);
  b.writeUInt32BE(8 + payload, 0);
  b.write(type, 4, 'latin1');
  return b;
}

describe('isFragmentedMp4', () => {
  it('spots a MediaRecorder-style fragmented file (moof after moov)', () => {
    expect(isFragmentedMp4(Buffer.concat([box('ftyp', 4), box('moov', 16), box('moof', 8), box('mdat', 32)]))).toBe(true);
  });
  it('passes a progressive file', () => {
    expect(isFragmentedMp4(Buffer.concat([box('ftyp', 4), box('moov', 16), box('free'), box('mdat', 32)]))).toBe(false);
  });
  it('does not loop on garbage', () => {
    expect(isFragmentedMp4(Buffer.from('not an mp4 at all'))).toBe(false);
  });
});

describe('waCopyPath', () => {
  it('puts the WhatsApp copy next to the original', () => {
    expect(waCopyPath('cmx9y5uh/abc123.mp4')).toBe('cmx9y5uh/abc123_wa.mp4');
  });
  it('leaves non-MP4 paths alone', () => {
    expect(waCopyPath('cmx9y5uh/abc123.webm')).toBe('cmx9y5uh/abc123.webm');
  });
});
