/**
 * The tab a PDF opens in has to be opened synchronously on the click (else the
 * popup blocker eats it), so it sits empty while the server builds the file.
 * Give it a title and a "preparing" line so it doesn't look broken.
 */
export function showPdfPlaceholder(win: Window | null, label: string) {
  if (!win) return;
  try {
    const safe = label.replace(/[<>&"]/g, '');
    win.document.title = `${safe} - preparing PDF…`;
    win.document.body.innerHTML =
      `<div style="font:15px system-ui,sans-serif;color:#555;display:flex;align-items:center;justify-content:center;height:90vh">`
      + `Preparing ${safe} PDF…</div>`;
  } catch {
    /* cross-origin or closed - nothing to show */
  }
}
