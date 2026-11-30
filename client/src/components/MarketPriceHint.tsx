import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/**
 * One line under a price box comparing it with the day's market price from
 * Market Prices: a pappu sale against white pappu (delivered at the buyer's
 * destination, or ex-factory), a PO against black seed at our mill. Only a
 * hint - it never blocks the save. Silent when there is no recent price.
 */

interface Reference { rate: number | null; day?: string; basis?: string; comparable?: boolean }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (d: string) => { const [, m, dd] = d.split('-').map(Number); return `${dd} ${MONTHS[m - 1]}`; };
/** Within this many % the price is "in line" with the market. */
const TOLERANCE_PCT = 1;

export function MarketPriceHint({ kind, rate, destination, priceType }: {
  kind: 'SALE' | 'PO';
  rate: number;
  destination?: string | null;
  priceType?: 'BASE' | 'DELIVERY';
}) {
  const params = new URLSearchParams({ kind });
  if (destination) params.set('destination', destination);
  if (priceType) params.set('priceType', priceType);
  const { data } = useQuery({
    queryKey: ['market-prices', 'reference', kind, destination ?? '', priceType ?? ''],
    queryFn: () => api<Reference>(`/market-prices/reference?${params.toString()}`),
    staleTime: 5 * 60_000,
  });
  if (!data?.rate || !data.day) return null;

  const market = data.rate;
  const head = `Market ${data.day ? dayLabel(data.day) : ''}: ₹${market.toFixed(2)}/kg (${data.basis})`;
  if (!(rate > 0) || data.comparable === false) {
    return <p className="text-[11px] text-muted-foreground">{head}{data.comparable === false && rate > 0 ? ' - not the same basis, compare with care' : ''}</p>;
  }
  const diff = rate - market;
  const pct = (diff / market) * 100;
  // A sale below market, or a purchase above it, is the side worth a second look.
  const worse = kind === 'SALE' ? pct < -TOLERANCE_PCT : pct > TOLERANCE_PCT;
  const better = kind === 'SALE' ? pct > TOLERANCE_PCT : pct < -TOLERANCE_PCT;
  const rel = Math.abs(pct) <= TOLERANCE_PCT
    ? 'in line with market'
    : `₹${Math.abs(diff).toFixed(2)} ${diff > 0 ? 'above' : 'below'} market (${Math.abs(pct).toFixed(1)}%)`;
  return (
    <p className={`text-[11px] ${worse ? 'font-medium text-amber-700 dark:text-amber-400' : better ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground'}`}>
      {head} · this price is {rel}
    </p>
  );
}
