import { useEffect } from 'react';

/** Names the browser tab for a page shown outside the main layout. It is also
 *  the file name the browser suggests when that page is saved as a PDF. */
export function usePageTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · RVP Industries`;
  }, [title]);
}
