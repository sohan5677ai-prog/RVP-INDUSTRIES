import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { mintApproveToken } from '../lib/hamaliApproveToken.js';
import { PAPPU_BAG_KG } from '../schemas/manualHamaliCost.schema.js';
import { resolveAlertRecipients, sendWhatsAppTemplate } from './whatsapp.service.js';

/**
 * Owner heads-up when the hamali crew submits daily work entries
 * (template hamali_work_done_report -> HAMALI_WORK_UPDATE, see
 * docs/whatsapp-hamali-work-template.md).
 *
 * The crew usually enters several lines in a row, so sends are debounced: the
 * owner gets ONE message summarising everything submitted in the burst, not one
 * per line. The WhatsApp message is only a nudge - the owner still approves in
 * Accounts -> Hamali Ledger -> Crew entries, which is what books the cost on
 * the Hamali Report.
 */

const QUIET_MS = 3 * 60 * 1000;

const LABEL: Record<string, string> = {
  BAG_CUTTING_NORMAL: 'Bag Cutting (A)',
  BAG_CUTTING_DISTANCE: 'Bag Cutting (B)',
  PAPPU_NET: 'Pappu Net',
  TPS_BROKENS_PACKING: 'TPS Brokens Packing',
  TAMARIND_PRECLEANER: 'Pre-cleaner',
  PRECLEANER_DUST: 'Pre-cleaner Dust',
  PAPPU_TRANSFER: 'Pappu Transfer',
};

const pendingIds = new Set<string>();
let timer: NodeJS.Timeout | null = null;

/** Call after a crew entry is saved. Never throws. */
export function noteHamaliWorkSubmitted(entryId: string): void {
  pendingIds.add(entryId);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, QUIET_MS);
  timer.unref?.();
}

function ddmm(d: Date): string {
  const [, m, day] = d.toISOString().slice(0, 10).split('-');
  return `${day}-${m}`;
}

async function flush(): Promise<void> {
  const ids = [...pendingIds];
  pendingIds.clear();
  if (!ids.length) return;
  try {
    // Entries the crew took back in the meantime are simply gone.
    const rows = await prisma.hamaliWorkEntry.findMany({
      where: { id: { in: ids }, status: 'PENDING' },
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
    });
    if (!rows.length) return;
    const to = await resolveAlertRecipients();
    if (!to.length) return;

    // Total per work type, e.g. "Pappu Net 300 bags".
    const totals = new Map<string, number>();
    for (const r of rows) {
      const bags = r.bags ?? (r.weightKg ? Math.round(r.weightKg / PAPPU_BAG_KG) : 0);
      totals.set(r.type, (totals.get(r.type) ?? 0) + bags);
    }
    // One line: Meta drops a variable that contains a newline. No pipes either -
    // Fast2SMS uses them to separate the variables.
    const summary = [...totals.entries()]
      .map(([t, n]) => `${LABEL[t] ?? t} ${n.toLocaleString('en-IN')} bags`)
      .join(', ');

    const first = rows[0].date;
    const last = rows[rows.length - 1].date;
    const dates = ddmm(first) === ddmm(last) ? ddmm(first) : `${ddmm(first)} to ${ddmm(last)}`;
    const names = [...new Set(rows.map((r) => r.enteredBy?.trim()).filter((n): n is string => !!n))];

    await sendWhatsAppTemplate({
      templateKey: 'HAMALI_WORK_UPDATE',
      to,
      // {{1}} work date(s), {{2}} entered by, {{3}} number of entries, {{4}} what was done, button token last.
      variables: [
        dates, names.join(', ') || 'Hamali crew', rows.length, summary,
        // Dynamic button: /hamali-approve/{{1}} - one press approves exactly this burst.
        mintApproveToken(
          new Date(Math.min(...rows.map((r) => r.createdAt.getTime()))),
          new Date(Math.max(...rows.map((r) => r.createdAt.getTime()))),
        ),
      ],
      relatedType: 'HamaliWorkEntry',
      relatedId: rows[0].id,
    });
  } catch (err) {
    logger.error('[hamali-work] owner notification failed', err);
  }
}
