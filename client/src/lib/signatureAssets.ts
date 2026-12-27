import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { api } from './api';

/* -------------------------------------------------------------------------- */
/* Authorised-signature artwork                                               */
/*                                                                            */
/* The stamp and signatures are NOT files on the website: anything in         */
/* client/public can be downloaded by a stranger. They come from the server,  */
/* signed in only, and are held in memory as data URLs, which also work in    */
/* the print iframes and blob: windows documents are rendered into.           */
/* -------------------------------------------------------------------------- */

interface SignatureArt {
  sign: string | null;
  stamp: string | null;
  suryaSign: string | null;
}

/** 1x1 transparent GIF, so a missing mark never prints as a broken image. */
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

let art: SignatureArt | null = null;
let inFlight: Promise<SignatureArt | null> | null = null;
/** Bumped on sign-out, so a slow answer cannot refill the cache afterwards. */
let generation = 0;

/** Fetch the artwork if it is not held yet. Safe to call repeatedly. */
export function ensureSignatureArt(): Promise<SignatureArt | null> {
  if (art) return Promise.resolve(art);
  if (inFlight) return inFlight;
  const mine = generation;
  const request: Promise<SignatureArt | null> = api<SignatureArt>('/signature-art')
    .then((res) => {
      if (mine !== generation) return null;
      art = res;
      return res;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlight === request) inFlight = null;
    });
  inFlight = request;
  return request;
}

/** For kata printing: wait for the artwork, but never hold up a lorry over it. */
export function signatureArtForPrint(): Promise<unknown> {
  return Promise.race([ensureSignatureArt(), new Promise((resolve) => setTimeout(resolve, 3000))]);
}

/** Called on sign-out. */
export function clearSignatureArt() {
  generation += 1;
  art = null;
  inFlight = null;
}

/** Loads the artwork and re-renders once it lands. */
export function useSignatureArt(): SignatureArt | null {
  const [held, setHeld] = useState(art);
  useEffect(() => {
    let active = true;
    void ensureSignatureArt().then((next) => {
      if (active) setHeld(next);
    });
    return () => {
      active = false;
    };
  }, []);
  return held;
}

/** The letterhead mark. The dark variant is the one that prints on white. */
export const LOGO_SRC = '/rvp-logo-dark.webp';

export const signatureUrl = () => art?.sign ?? BLANK;
export const stampUrl = () => art?.stamp ?? BLANK;
export const suryaSignUrl = () => art?.suryaSign ?? BLANK;
/** Absolute URL - needed by documents rendered into a blob: window, where a
 *  root-relative path has no origin to resolve against. */
export const logoUrl = () => new URL(LOGO_SRC, window.location.origin).href;

export interface SignatureBlockOptions {
  /** Rendered as "for <companyName>" above the mark. Omit to drop the line. */
  companyName?: string | null;
  /** Line under the mark. Pass null to drop it. */
  caption?: string | null;
  /** Rendered height of the ink, in px. */
  signHeight?: number;
  /** Rendered height of the round seal, in px. */
  stampSize?: number;
}

/**
 * The signature block as a raw HTML string, for documents built by string
 * concatenation rather than React (the party statement).
 */
export function signatureBlockHtml({
  companyName,
  caption = 'Authorised Signatory',
  signHeight = 55,
  stampSize = 95,
}: SignatureBlockOptions = {}): string {
  if (!art) {
    // The document is built in one go, so it cannot wait. Say so rather than
    // let an unsigned copy go out unnoticed.
    void ensureSignatureArt();
    toast.warning('The stamp and signature had not loaded yet. Close this document and open it again.');
  }
  const boxH = Math.max(signHeight, stampSize);
  return `
  <div class="sig-block">
    ${companyName ? `<div class="sig-for">for ${companyName}</div>` : ''}
    <div class="sig-mark" style="height:${boxH}px">
      <img class="sig-stamp" src="${stampUrl()}" alt="" style="height:${stampSize}px">
      <img class="sig-ink" src="${signatureUrl()}" alt="" style="height:${signHeight}px">
    </div>
    ${caption ? `<div class="sig-caption">${caption}</div>` : ''}
  </div>`;
}

/** Styles for `signatureBlockHtml`. Inline once into the document's <style>. */
export const SIGNATURE_BLOCK_CSS = `
.sig-block { text-align: right; }
.sig-for { font-weight: 700; }
.sig-mark { position: relative; display: block; }
.sig-mark img {
  position: absolute;
  bottom: 0;
  width: auto;
  object-fit: contain;
  mix-blend-mode: multiply;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
.sig-stamp { right: 0; opacity: .88; }
.sig-ink   { right: 14px; bottom: 8px; }
.sig-caption { border-top: 1px solid #cbd5e1; padding-top: 2px; }
`;
