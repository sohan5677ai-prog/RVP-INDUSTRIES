import { Navigate, useSearchParams } from 'react-router-dom';
import { Landmark } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import TdsReport from '@/pages/Reports/TdsReport';

/**
 * TDS (194Q). The GST parts that used to live here moved into the GST Hub:
 * GST Summary → 3B & Payment, GSTR-1 & HSN → GSTR-1, GSTR-2B → GSTR-2A / 2B.
 * Old ?tab= links are sent there.
 */
const MOVED: Record<string, string> = {
  gst: '/gst-hub/3b?view=summary',
  gstr1: '/gst-hub/sales?view=upload',
  gstr2b: '/gst-hub/gstr2?view=bills',
};

export default function TaxesPage() {
  const [params] = useSearchParams();
  const moved = MOVED[params.get('tab') ?? ''];
  if (moved) return <Navigate to={moved} replace />;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Landmark}
        title="TDS Report"
        description="TDS under section 194Q on purchases. GST reports are in the GST Hub."
      />
      <TdsReport embedded />
    </div>
  );
}
