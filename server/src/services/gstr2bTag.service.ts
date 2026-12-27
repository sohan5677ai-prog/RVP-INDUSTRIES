import { prisma } from '../lib/prisma.js';
import { Gstr2bReconciliationService as Recon } from './gstr2bReconciliation.service.js';

/**
 * Tags for 2B invoices that have no ERP purchase behind them: machinery,
 * flight tickets, CA fees and so on. The 3B already claims them (it reads 2B),
 * so tagged non-trade bills stop showing as "missing in books"; BLOCKED ones
 * (Sec 17(5)) are taken out of the claim and listed for table 4(B)(1).
 */
export const TAG_CATEGORIES = ['CAPITAL_GOODS', 'EXPENSE', 'BLOCKED', 'TRADE'] as const;
export type TagCategory = (typeof TAG_CATEGORIES)[number];

export type Tag = { category: TagCategory; note: string | null; taggedBy: string | null; updatedAt: string };

export const tagKey = (gstin: string, invoiceNumber: string) =>
  `${Recon.normalizeGstin(gstin)}|${Recon.bareInvoiceNumber(invoiceNumber)}`;

/** Tagged as not a seed purchase: nothing left to book in the ERP. */
export const isSettledTag = (t: Tag | undefined | null) => !!t && t.category !== 'TRADE';

/** Tags for the given suppliers (or all), by tagKey. */
export async function loadTags(gstins?: string[]): Promise<Map<string, Tag>> {
  const norm = gstins ? [...new Set(gstins.map((g) => Recon.normalizeGstin(g)).filter(Boolean))] : undefined;
  if (norm && norm.length === 0) return new Map();
  const rows = await prisma.gstr2bTag
    .findMany({ where: norm ? { supplierGstin: { in: norm } } : undefined })
    .catch((err: unknown) => {
      // Tags are extra information: before their table has been created, the
      // GST Hub must carry on as if nothing were tagged. Any other fault counts.
      if (tableMissing(err)) return [];
      throw err;
    });
  return new Map(
    rows.map((r) => [
      `${r.supplierGstin}|${r.invoiceKey}`,
      { category: r.category as TagCategory, note: r.note, taggedBy: r.taggedBy, updatedAt: r.updatedAt.toISOString() },
    ]),
  );
}

const tableMissing = (err: unknown) => (err as { code?: string } | null)?.code === 'P2021';

export class TagError extends Error {
  status = 400;
}

/** Set or clear (category null) the tag on one 2B invoice. */
export async function setTag(
  input: { supplierGstin?: unknown; invoiceNumber?: unknown; category?: unknown; note?: unknown },
  userName?: string | null,
) {
  const supplierGstin = Recon.normalizeGstin(String(input.supplierGstin ?? ''));
  const invoiceKey = Recon.bareInvoiceNumber(String(input.invoiceNumber ?? ''));
  if (supplierGstin.length !== 15) throw new TagError('Supplier GSTIN is missing or wrong.');
  if (!invoiceKey) throw new TagError('Invoice number is missing.');
  const where = { supplierGstin_invoiceKey: { supplierGstin, invoiceKey } };
  if (input.category === null || input.category === '' || input.category === undefined) {
    await prisma.gstr2bTag.deleteMany({ where: { supplierGstin, invoiceKey } });
    return null;
  }
  const category = String(input.category) as TagCategory;
  if (!TAG_CATEGORIES.includes(category)) throw new TagError(`Unknown tag "${category}".`);
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 300) : null;
  return await prisma.gstr2bTag.upsert({
    where,
    create: { supplierGstin, invoiceKey, category, note, taggedBy: userName ?? null },
    update: { category, note, taggedBy: userName ?? null },
  }).catch((err: unknown) => {
    if (tableMissing(err)) throw new TagError('Tagging is not switched on yet: its database table has not been created.');
    throw err;
  });
}
