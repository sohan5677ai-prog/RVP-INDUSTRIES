import { useRef } from 'react';

let nextKey = 0;

/**
 * Stable React keys for an editable list whose rows have no id of their own.
 * Keying by position hands a removed row's focus and open menus to the row that
 * slides into its place; call `remove` / `move` alongside the list change.
 */
export function useRowKeys(count: number) {
  const keys = useRef<string[]>([]);
  while (keys.current.length < count) keys.current.push(`row-${nextKey++}`);
  if (keys.current.length > count) keys.current.length = count;

  return {
    keys: keys.current,
    remove: (index: number) => {
      keys.current = keys.current.filter((_, i) => i !== index);
    },
    move: (from: number, to: number) => {
      const next = [...keys.current];
      [next[from], next[to]] = [next[to], next[from]];
      keys.current = next;
    },
  };
}
