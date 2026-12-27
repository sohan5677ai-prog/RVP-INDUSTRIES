import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NAV_SECTIONS, findNavItem, isItemVisible } from './nav';

const items = NAV_SECTIONS.flatMap((s) => s.items);
const routes = [...readFileSync(new URL('../App.tsx', import.meta.url), 'utf8').matchAll(/path="([^"]+)"/g)].map((m) => m[1]);

describe('menu', () => {
  it('uses every icon, name and address once', () => {
    for (const key of ['icon', 'label', 'to'] as const) {
      expect(new Set(items.map((i) => i[key])).size, key).toBe(items.length);
    }
  });

  it('only links to pages that exist', () => {
    const missing = items
      .flatMap((i) => [i.to, ...(i.also ?? [])])
      .filter((to) => !routes.includes(to) && !to.startsWith('/gst-hub/'));
    expect(missing).toEqual([]);
  });

  it('finds the item for a page, its sub-pages and its older addresses', () => {
    expect(findNavItem('/')?.item.label).toBe('Home');
    expect(findNavItem('/stock-in')).toMatchObject({ item: { label: 'Stock In' }, heading: 'Purchases' });
    expect(findNavItem('/purchases/abc/statement')?.item.label).toBe('Stock In Detail');
    expect(findNavItem('/reports/electricity')?.item.label).toBe('Income & Expenses');
    expect(findNavItem('/nowhere')).toBeNull();
  });

  it('hides Users from ordinary users only', () => {
    const users = items.find((i) => i.to === '/users')!;
    expect(isItemVisible(users, 'USER')).toBe(false);
    expect(isItemVisible(users, 'OWNER')).toBe(true);
  });
});
