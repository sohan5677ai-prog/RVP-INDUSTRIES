import type { KeyboardEvent } from 'react';

/**
 * Lets a clickable element that is not a <button> be worked from the keyboard:
 * Enter and Space do what a click does. Pair with `tabIndex={0}`. Keys pressed
 * inside a nested button or field are left alone.
 */
export function activateOnKey(e: KeyboardEvent<HTMLElement>) {
  if (e.target !== e.currentTarget) return;
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  e.currentTarget.click();
}
