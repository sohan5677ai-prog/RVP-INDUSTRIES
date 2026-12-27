import { useState, useMemo } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, FileSpreadsheet, RefreshCcw, Tag, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { usePagedRows } from '@/lib/usePagedRows';
import { useDebounce } from '@/lib/useDebounce';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { ExportButtons } from '@/components/ExportButtons';
import type { ExportColumn } from '@/lib/export';
import type { JournalEntry } from '@/lib/types';
import { rupees, shortDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table';

// One flattened row per journal line, carrying the voucher context - the export
// is a flat ledger, not the nested voucher cards shown on screen.
type JournalRow = {
  date: string; voucher: string; reference: string;
  code: string; account: string; costCenter: string;
  debit: number; credit: number;
};

const JOURNAL_EXPORT_COLUMNS: ExportColumn<JournalRow>[] = [
  { header: 'Date', value: (r) => shortDate(r.date) },
  { header: 'Voucher', value: (r) => r.voucher },
  { header: 'Reference', value: (r) => r.reference },
  { header: 'Account Code', value: (r) => r.code },
  { header: 'Account Name', value: (r) => r.account },
  { header: 'Cost Center', value: (r) => r.costCenter },
  { header: 'Debit', value: (r) => (r.debit ? rupees(r.debit) : ''), excel: (r) => r.debit || null, numFmt: '#,##0.00', align: 'right' },
  { header: 'Credit', value: (r) => (r.credit ? rupees(r.credit) : ''), excel: (r) => r.credit || null, numFmt: '#,##0.00', align: 'right' },
];

export default function JournalEntries() {
  const [search, setSearch] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  const debouncedSearch = useDebounce(search, 250);

  const queryParams = useMemo(() => {
    const params = new URLSearchParams();
    params.set('all', 'true');
    if (debouncedSearch.trim()) params.set('search', debouncedSearch.trim());
    if (startDate) params.set('startDate', startDate);
    if (endDate) params.set('endDate', endDate);
    return params.toString();
  }, [debouncedSearch, startDate, endDate]);

  const { data: entries, isLoading, refetch, isRefetching } = useQuery({
    queryKey: ['journal-entries', queryParams],
    queryFn: () => api<JournalEntry[]>(`/ledger/entries?${queryParams}`),
  });

  const journalRows = useMemo<JournalRow[]>(
    () => (entries ?? []).flatMap((e) =>
      e.lines.map((line) => ({
        date: e.date,
        voucher: e.description,
        reference: e.reference ?? '',
        code: line.account?.code ?? '',
        account: line.account?.name ?? '',
        costCenter: line.costCenter ?? '',
        debit: Number(line.debit) || 0,
        credit: Number(line.credit) || 0,
      })),
    ),
    [entries],
  );

  // Each voucher is a heavy card with its own inner table; render them
  // progressively so a long audit log doesn't mount everything on open.
  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows: visible = [] } = usePagedRows(entries ?? [], 25);

  const hasFilters = Boolean(search || startDate || endDate);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={BookOpen}
        title="General Journal"
        description="Audit log of all double-entry transaction journals posted by the system"
        actions={
          <div className="flex items-center gap-2">
            <ExportButtons
              filename="Journal_Vouchers"
              title="General Journal"
              subtitle={`${entries?.length ?? 0} voucher(s)`}
              columns={JOURNAL_EXPORT_COLUMNS}
              rows={journalRows}
            />
            <Button
              variant="outline"
              onClick={() => refetch()}
              disabled={isLoading || isRefetching}
              className="gap-1.5"
            >
              <RefreshCcw className={`h-4 w-4 ${isRefetching ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
          </div>
        }
      />

      {/* Filter Toolbar */}
      <div className="flex flex-wrap items-end gap-3 p-4 bg-card rounded-lg border shadow-sm">
        <div className="flex-1 min-w-[220px] space-y-1">
          <Label htmlFor="journal-entries-search-vouchers" className="text-xs text-muted-foreground">Search Vouchers</Label>
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input id="journal-entries-search-vouchers"
              placeholder="Search description, reference, account..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8"
            />
          </div>
        </div>

        <div className="space-y-1">
          <Label htmlFor="journal-entries-from-date" className="text-xs text-muted-foreground">From Date</Label>
          <Input id="journal-entries-from-date"
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="w-40"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="journal-entries-to-date" className="text-xs text-muted-foreground">To Date</Label>
          <Input id="journal-entries-to-date"
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="w-40"
          />
        </div>

        {hasFilters && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setSearch('');
              setStartDate('');
              setEndDate('');
            }}
            className="gap-1 text-muted-foreground hover:text-foreground"
          >
            <X className="h-4 w-4" /> Clear
          </Button>
        )}
      </div>

      {isLoading && (
        <div className="text-center text-muted-foreground py-12">Loading audit logs…</div>
      )}

      {!isLoading && entries?.length === 0 && (
        <div className="text-center border rounded-lg bg-card text-muted-foreground py-16">
          <FileSpreadsheet className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
          <p>No journal entries have been recorded yet.</p>
          <p className="text-xs text-muted-foreground mt-1">Verify a purchase or complete a milling run to trigger automatic postings.</p>
        </div>
      )}

      <div className="space-y-4">
        {visible.map((entry) => (
          <div key={entry.id} className="border rounded-lg bg-card overflow-hidden shadow-sm">
            {/* Header info */}
            <div className="bg-muted/40 p-4 border-b flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-sm">
              <div className="space-y-1">
                <span className="font-semibold text-foreground">{entry.description}</span>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span>Entry Date: <span className="font-medium text-foreground">{shortDate(entry.date)}</span></span>
                  <span>System ID: <span className="font-mono">{entry.id}</span></span>
                </div>
              </div>
              <div className="text-left sm:text-right shrink-0">
                {entry.reference && (
                  <Badge variant="outline" className="font-mono text-xs uppercase bg-card">
                    Ref: {entry.reference}
                  </Badge>
                )}
              </div>
            </div>

            {/* Account ledger breakdown table */}
            <div className="p-0 overflow-x-auto">
              <Table className="w-full text-sm border-collapse">
                <TableHeader>
                  <TableRow className="bg-card text-xs font-semibold text-muted-foreground border-b text-left uppercase tracking-wider">
                    <TableHead className="p-3 pl-4 w-32">Account Code</TableHead>
                    <TableHead className="p-3">Account Name</TableHead>
                    <TableHead className="p-3 w-40">Cost Center</TableHead>
                    <TableHead className="p-3 text-right w-32">Debit (Dr)</TableHead>
                    <TableHead className="p-3 pr-4 text-right w-32">Credit (Cr)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="divide-y">
                  {entry.lines.map((line) => {
                    const isDebit = Number(line.debit) > 0;
                    return (
                      <TableRow key={line.id} className="hover:bg-muted/10 font-medium">
                        <TableCell className="p-3 pl-4 font-mono text-xs text-muted-foreground">{line.account?.code}</TableCell>
                        <TableCell className="p-3 text-foreground font-semibold">
                          {isDebit ? '' : '\u00A0\u00A0\u00A0\u00A0To\u00A0'}
                          {line.account?.name}
                        </TableCell>
                        <TableCell className="p-3">
                          {line.costCenter ? (
                            <span className="inline-flex items-center gap-1 text-xs font-bold text-muted-foreground uppercase border rounded px-1.5 py-0.5 bg-muted/40">
                              <Tag className="h-2.5 w-2.5" />
                              {line.costCenter}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </TableCell>
                        <TableCell className="p-3 text-right font-mono text-xs text-emerald-600 dark:text-emerald-500">
                          {isDebit ? rupees(Number(line.debit)) : ''}
                        </TableCell>
                        <TableCell className="p-3 pr-4 text-right font-mono text-xs text-indigo-500">
                          {!isDebit ? rupees(Number(line.credit)) : ''}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </div>
        ))}
      </div>
      <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
    </div>
  );
}
