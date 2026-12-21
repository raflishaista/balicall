import {useEffect} from 'react';
import type {RefObject} from 'react';

export function usePageFocus(page: string, target: RefObject<HTMLElement|null>) {
  useEffect(() => {
    // Navigation announces the new content; unrelated updates do not move focus.
    // A modal already in the top layer keeps ownership of keyboard focus.
    // Use preventScroll so focusing <main> never tucks its top controls behind the sticky header.
    if (!document.querySelector('dialog[open]')) {
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo(0, 0);
      }
      target.current?.focus({ preventScroll: true });
    }
  }, [page, target]);
}
