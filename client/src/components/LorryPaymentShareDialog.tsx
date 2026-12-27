import { rupees } from '@/lib/format';
import { useState, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FieldCaption, Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import type { CompanyProfile } from '@/lib/types';
import {
  LorryPaymentData,
  LORRY_PAYMENT_LANGUAGES,
  formatLorryPaymentReceiptText,
  buildWhatsAppWebUrl,
} from '@/lib/lorryPaymentTemplate';
import { companyVehicleNumbers, findCompanyVehicle } from '@/lib/calc';
import { Copy, Check, ExternalLink, Loader2, Truck, UserCheck, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';

type AlertMember = { name: string; phone: string };

function parseAlertMembers(raw?: string | null): AlertMember[] {
  try {
    const arr = raw ? JSON.parse(raw) : [];
    if (Array.isArray(arr)) {
      return arr.map((m: any) => ({ name: String(m?.name ?? '').trim(), phone: String(m?.phone ?? '').trim() })).filter((m) => m.name || m.phone);
    }
  } catch { /* malformed */ }
  return [];
}

interface LorryPaymentShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: LorryPaymentData | null;
  initialPhone?: string | null;
}

export function LorryPaymentShareDialog({
  open,
  onOpenChange,
  data,
  initialPhone = '',
}: LorryPaymentShareDialogProps) {
  if (!open || !data) return null;

  return (
    <LorryPaymentShareDialogInner
      key={`${data.lorryNumber}-${String(data.date ?? '')}-${initialPhone || data.driverPhone || ''}`}
      open={open}
      onOpenChange={onOpenChange}
      data={data}
      initialPhone={initialPhone}
    />
  );
}

function LorryPaymentShareDialogInner({
  open,
  onOpenChange,
  data,
  initialPhone = '',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: LorryPaymentData;
  initialPhone?: string | null;
}) {
  const { data: company } = useQuery({
    queryKey: ['company'],
    queryFn: () => api<CompanyProfile>('/settings/company'),
    staleTime: 5 * 60_000,
  });

  const isKnm = useMemo(() => {
    if (data?.isKnm) return true;
    if (!data?.lorryNumber) return false;
    const knmList = companyVehicleNumbers(company?.companyVehicles);
    if (knmList.includes(data.lorryNumber.trim().toLowerCase())) return true;
    if (findCompanyVehicle(data.lorryNumber, company?.companyVehicles)) return true;
    if (data.driverName && /knm/i.test(data.driverName)) return true;
    return false;
  }, [data?.isKnm, data?.lorryNumber, data?.driverName, company?.companyVehicles]);

  // Single-owner fleet (e.g. Madhupuri Transport): the receipt belongs to the
  // owner who is actually paid, so the driver auto-fill is switched off here.
  // The caller usually knows (freight dues reads the trip's transport); when it
  // doesn't - the Payments page only has a lorry number - the contact lookup
  // below says so, and that answer flips the dialog over to the owner too.
  const [ownerPayeeFromLookup, setOwnerPayeeFromLookup] = useState(false);
  const isOwnerPayee = !isKnm && (!!data?.isOwnerPayee || ownerPayeeFromLookup);

  const [selectedLang, setSelectedLang] = useState<'EN' | 'TE' | 'HI' | 'TA'>('EN');
  const [phone, setPhone] = useState(() => (isKnm ? '9440416639' : (initialPhone || data?.driverPhone || '')).trim());
  const [driverName, setDriverName] = useState(() => (isKnm ? 'KNM Transport (Reddy)' : (data?.driverName || '')).trim());
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);

  const shabariRecipient = useMemo<AlertMember | null>(() => {
    const parsed = parseAlertMembers(company?.alertRecipients);
    const found = parsed.find((m) => /shab/i.test(m.name));
    if (found && found.phone) {
      return { name: found.name || 'Shabari', phone: found.phone };
    }
    if (company?.ownerWhatsappNumber) {
      return { name: 'Shabari', phone: company.ownerWhatsappNumber };
    }
    return { name: 'Shabari', phone: '9902953300' };
  }, [company?.alertRecipients, company?.ownerWhatsappNumber]);

  // Only query the backend if phone number wasn't already in data
  useEffect(() => {
    if (isKnm) {
      setPhone('9440416639');
      setDriverName('KNM Transport (Reddy)');
      return;
    }
    if (!isKnm && data?.isOwnerPayee) return;
    if (!phone && data.lorryNumber) {
      api<{
        driverPhone?: string | null;
        driverName?: string | null;
        ownerPhone?: string | null;
        isKnm?: boolean;
        isOwnerPayee?: boolean;
      }>(`/whatsapp/lorry/contact-info?lorryNumber=${encodeURIComponent(data.lorryNumber)}`)
        .then((res) => {
          if (res?.isKnm) {
            setPhone('9440416639');
            setDriverName('KNM Transport (Reddy)');
          } else if (res?.isOwnerPayee) {
            setOwnerPayeeFromLookup(true);
            setPhone(res.driverPhone ? res.driverPhone.trim() : '');
            setDriverName(res.driverName ? res.driverName.trim() : '');
          } else {
            if (res?.driverPhone) {
              setPhone((prev) => prev || res.driverPhone!.trim());
            }
            if (res?.driverName) {
              setDriverName((prev) => prev || res.driverName!.trim());
            }
          }
        })
        .catch(() => {});
    }
  }, [isKnm, data?.isOwnerPayee, phone, data.lorryNumber]);

  const messageText = formatLorryPaymentReceiptText(data, selectedLang);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(messageText);
      setCopied(true);
      toast.success('Lorry receipt message copied to clipboard!');
      setTimeout(() => setCopied(false), 2500);
    } catch {
      toast.error('Could not copy to clipboard');
    }
  };

  const handleOpenWhatsAppWeb = (target?: string) => {
    const targetPhone = (target ?? phone).trim() || initialPhone || '';
    if (!targetPhone) {
      toast.error('Please enter a recipient phone number');
      return;
    }
    const url = buildWhatsAppWebUrl(targetPhone, messageText);
    window.open(url, '_blank');
  };

  const handleSendApi = async () => {
    const targetPhone = phone.trim() || initialPhone || '';
    if (!targetPhone) {
      toast.error('Please enter a recipient phone number');
      return;
    }

    // An agency can be two people - Madhupuri has a manager and an owner - and
    // both are told about every payment to it. The second number rides along
    // with whatever is in the box, so editing the recipient above still works:
    // it replaces the first target, it does not cancel the second.
    const targets = [targetPhone];
    const second = (data.driverPhone2 ?? '').trim();
    if (second && second !== targetPhone) targets.push(second);

    setSending(true);
    try {
      const lorryDetails = {
        date: data.date,
        lorryNumber: data.lorryNumber,
        destination: data.destination,
        grossFreight: data.grossFreight,
        kata: data.kata,
        hamali: data.hamali,
        otherDeductions: data.otherDeductions,
        netPayable: data.netPayable,
        amountPaid: data.amountPaid,
        reference: data.reference,
        balance: data.balance,
        isKnm,
      };

      // One call per recipient, in sequence. The endpoint takes a single
      // targetPhone, and each send is logged against its own number - so a
      // failure to one of the two is visible rather than hidden behind the
      // other's success.
      const results: { phone: string; ok: boolean; message?: string }[] = [];
      for (const to of targets) {
        try {
          const res = await api<{ ok: boolean; message: string }>('/whatsapp/lorry-payment/send-summary', {
            method: 'POST',
            body: { lorryDetails, targetPhone: to, language: selectedLang },
          });
          results.push({ phone: to, ok: !!res.ok, message: res.message });
        } catch (err: any) {
          results.push({ phone: to, ok: false, message: err?.message });
        }
      }

      const sent = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);

      if (sent.length === 0) {
        toast.error(failed[0]?.message || 'Failed to send WhatsApp message');
        return;
      }

      if (failed.length > 0) {
        // Partial delivery is its own outcome: say who missed out, because
        // "sent" over a half-failure is how one of the two silently stops
        // being told anything.
        toast.warning(
          `Receipt sent to ${sent.map((r) => r.phone).join(', ')}, but FAILED for ${failed
            .map((r) => r.phone)
            .join(', ')}. Send that one again.`
        );
      } else {
        toast.success(
          targets.length > 1
            ? `WhatsApp receipt sent to both ${driverName || 'agency'} contacts (${targets.join(', ')}) & copy delivered to Shabari!`
            : results[0]?.message ||
              (isKnm
                ? 'WhatsApp receipt sent to KNM Transport (Reddy) & copy delivered to Shabari!'
                : isOwnerPayee
                ? `WhatsApp receipt sent to ${driverName || 'the fleet owner'} & copy delivered to Shabari!`
                : 'WhatsApp receipt sent to driver & copy delivered to Shabari!')
        );
      }
      onOpenChange(false);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to send WhatsApp message');
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base sm:text-lg">
            <div className="p-1.5 rounded-md bg-emerald-100 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400">
              <Truck className="h-4 w-4" />
            </div>
            Lorry Freight Payment Receipt
            <Badge variant="outline" className="ml-auto font-mono text-xs">
              {data.lorryNumber}
            </Badge>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-1">
          {/* Quick Stats Banner */}
          <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 rounded-lg bg-muted/40 p-2.5 text-xs">
            <div>
              <span className="text-muted-foreground block text-xs">Gross Freight</span>
              <span className="font-semibold font-mono">{rupees(data.grossFreight)}</span>
            </div>
            <div>
              <span className="text-muted-foreground block text-xs">Net Payable</span>
              <span className="font-semibold font-mono text-primary">{rupees(data.netPayable)}</span>
            </div>
            <div>
              <span className="text-muted-foreground block text-xs">Amount Paid</span>
              <span className="font-semibold font-mono text-emerald-600 dark:text-emerald-400">{rupees(data.amountPaid)}</span>
            </div>
            <div className="col-span-3 sm:col-span-1">
              <span className="text-muted-foreground block text-xs">Balance Due</span>
              <span className={`font-semibold font-mono ${data.balance > 0 ? 'text-rose-600 dark:text-rose-400 font-bold' : 'text-emerald-600'}`}>
                {rupees(data.balance)}
              </span>
            </div>
          </div>

          {/* Language Selector Tabs */}
          <div className="space-y-1.5">
            <FieldCaption id="lorry-payment-share-dialog-select-language-template" className="text-xs font-semibold text-muted-foreground">Select Language Template</FieldCaption>
            <div role="group" aria-labelledby="lorry-payment-share-dialog-select-language-template" className="grid grid-cols-4 gap-1.5 p-1 rounded-lg bg-muted/50 border">
              {LORRY_PAYMENT_LANGUAGES.map((lang) => {
                const isActive = selectedLang === lang.key;
                return (
                  <button
                    key={lang.key}
                    type="button"
                    onClick={() => setSelectedLang(lang.key)}
                    className={`py-1.5 px-2 text-xs font-medium rounded-md transition-all flex flex-col items-center justify-center ${
                      isActive
                        ? 'bg-background text-foreground shadow-sm font-semibold border'
                        : 'text-muted-foreground hover:text-foreground hover:bg-muted/80'
                    }`}
                  >
                    <span>{lang.native}</span>
                    <span className="text-xs text-muted-foreground font-normal">{lang.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Message Preview */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <FieldCaption className="text-xs font-semibold text-muted-foreground">WhatsApp Message Preview</FieldCaption>
              <Button
                variant="ghost"
                size="sm"
                onClick={handleCopy}
                className="h-6 px-2 text-xs gap-1 text-muted-foreground hover:text-foreground"
              >
                {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <div className="relative rounded-lg border bg-emerald-950/10 dark:bg-emerald-950/20 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground max-h-56 overflow-y-auto border-emerald-500/20">
              {messageText}
            </div>
          </div>

          {/* Recipient Phone Input & Auto-Fill Info */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label htmlFor="target-phone" className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                {isKnm
                  ? 'KNM Transport WhatsApp Mobile (Reddy)'
                  : isOwnerPayee
                  ? 'Owner WhatsApp Mobile'
                  : 'Driver WhatsApp Mobile'}
                {driverName && (
                  <Badge variant="secondary" className="font-normal text-xs py-0 px-1.5">
                    <UserCheck className="h-3 w-3 mr-1 text-emerald-600" />
                    {driverName}
                  </Badge>
                )}
              </Label>
              {phone && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400 font-medium">
                  {isKnm
                    ? 'Auto-filled for KNM Transport (Reddy 9440416639)'
                    : isOwnerPayee
                    ? 'Owner of the fleet - driver numbers are not used'
                    : `Auto-filled for ${data.lorryNumber}`}
                </span>
              )}
            </div>
            <Input
              id="target-phone"
              type="tel"
              placeholder={
                isKnm
                  ? '9440416639 (Reddy - KNM Transport)'
                  : isOwnerPayee
                  ? 'e.g. 9876543210 (Fleet owner)'
                  : 'e.g. 9876543210 (Driver / Transporter)'
              }
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              className="text-sm font-mono"
            />

            {/* Internal Copy Banner (Shabari Only) */}
            <div className="rounded-md bg-emerald-500/10 border border-emerald-500/20 p-2.5 space-y-2 text-xs text-foreground">
              <div className="flex items-start gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="leading-tight">
                  <span className="font-semibold text-emerald-900 dark:text-emerald-200">
                    Internal Copy (Shabari Only):
                  </span>{' '}
                  <span className="text-muted-foreground text-xs">
                    Automatic copy will be delivered only to Shabari {shabariRecipient?.phone ? `(${shabariRecipient.phone})` : ''} on WhatsApp. No other alert members are messaged.
                  </span>
                </div>
              </div>

              {shabariRecipient?.phone && (
                <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-emerald-500/15">
                  <span className="text-xs font-medium text-emerald-800 dark:text-emerald-300">
                    WhatsApp Web copy:
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleOpenWhatsAppWeb(shabariRecipient.phone)}
                    className="h-5 px-1.5 text-xs gap-1 border-emerald-500/30 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20"
                    title={`Send WhatsApp Web copy to Shabari (${shabariRecipient.phone})`}
                  >
                    <WhatsAppIcon className="h-2.5 w-2.5 fill-emerald-600" />
                    Shabari ({shabariRecipient.phone})
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>

        <DialogFooter className="flex-col sm:flex-row gap-2 pt-2 border-t">
          <Button variant="outline" size="sm" onClick={handleCopy} className="gap-1.5 text-xs w-full sm:w-auto">
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'Copied to Clipboard' : 'Copy Message'}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => handleOpenWhatsAppWeb()}
            className="gap-1.5 text-xs text-emerald-600 dark:text-emerald-400 border-emerald-600/30 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 w-full sm:w-auto"
          >
            <WhatsAppIcon className="h-3.5 w-3.5 fill-emerald-600" />
            WhatsApp Web
            <ExternalLink className="h-3 w-3 opacity-60" />
          </Button>
          <Button
            size="sm"
            onClick={() => handleSendApi()}
            disabled={sending}
            className="gap-1.5 text-xs bg-emerald-600 hover:bg-emerald-700 text-white w-full sm:w-auto ml-auto"
          >
            {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <WhatsAppIcon className="h-3.5 w-3.5" />}
            {sending ? 'Sending…' : 'Send WhatsApp'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
