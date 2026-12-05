import { Download, FileSpreadsheet } from 'lucide-react';
import type { Metadata } from 'next';

import { EmptyState } from '@/components/shared/empty-state';
import { PageHeader } from '@/components/shared/page-header';
import { Pager } from '@/components/shared/pager';
import { buttonVariants } from '@/components/ui/button';
import { RegisterFilterForm } from '@/features/invoices/components/register-filters';
import {
  RegisterFlagLegend,
  RegisterTable,
  RegisterTotalsTable,
} from '@/features/invoices/components/register-table';
import { getTaxInvoicesFromDay, listTaxDocuments } from '@/features/invoices/queries';
import { ARCHIVE_MAX_PDF_BYTES, monthPeriod } from '@/features/invoices/register';
import {
  ALL_MONTHS,
  readRegisterFilters,
  REGISTER_KIND_LABELS,
  REGISTER_PATH,
  registerArchiveHref,
  registerExportHref,
  registerFinancialYear,
  registerMonths,
  registerParams,
} from '@/features/invoices/register-list';
import { Section } from '@/features/platform/components/restaurant-sections';
import { todayInIndia } from '@/features/platform/platform';
import { hasPlatformPermission, requirePlatformPermission } from '@/lib/auth/guards';
import { hrefWithParams } from '@/lib/date-range';

export const metadata: Metadata = {
  title: 'GST register',
};

const DOWNLOAD_CLASS = buttonVariants({ variant: 'outline', size: 'touch' });

/**
 * The GST register (docs/DECISIONS.md SA-112; docs/SUPER_ADMIN_PLAN.md 14a, in the Money group):
 * MenuMesh's tax invoices and credit notes, a month at a time by India date or in every month, with
 * their status, email and flags, the month's totals, and the CA's files: the month's export and the
 * financial year's archive with every PDF. For the team members who see money (money.view); a
 * failed email can be sent again with money.record.
 */
export default async function RegisterPage({ searchParams }: PageProps<'/super/money/register'>) {
  await requirePlatformPermission('money.view');
  const today = todayInIndia();
  const filters = readRegisterFilters(await searchParams, today);
  const [list, firstDay, canRecord] = await Promise.all([
    listTaxDocuments(filters),
    getTaxInvoicesFromDay(),
    hasPlatformPermission('money.record'),
  ]);
  const months = registerMonths(firstDay, today, filters.month);
  const month = filters.month === ALL_MONTHS ? null : monthPeriod(filters.month);
  const year = registerFinancialYear(filters, today);
  const documents = list.totals.invoice.count + list.totals.credit_note.count;
  const narrowed = !!(filters.kind || filters.q || filters.email);

  return (
    <>
      <PageHeader
        title="GST register"
        description="MenuMesh’s tax invoices and credit notes, by the India date they were issued. The taxable value is before GST; the total includes it."
      />

      <RegisterFilterForm filters={filters} months={months} />

      <section
        aria-labelledby="register-totals"
        className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-4"
      >
        <h2 id="register-totals" className="text-sm font-medium text-ink-muted">
          {month ? month.title : 'Every month'}
          {filters.kind ? `, ${REGISTER_KIND_LABELS[filters.kind].toLowerCase()}` : ''}
          {narrowed ? ' that match' : ''}: {documents} {documents === 1 ? 'document' : 'documents'}
        </h2>
        <RegisterTotalsTable totals={list.totals} />
      </section>

      {list.rows.length === 0 ? (
        <EmptyState
          icon={FileSpreadsheet}
          title="No tax invoices or credit notes here"
          description={
            narrowed
              ? 'Nothing matches these filters. Clear them, or choose every month.'
              : 'None were issued in this month. Choose another, or every month.'
          }
        />
      ) : (
        <RegisterTable rows={list.rows} canRecord={canRecord} />
      )}
      <Pager
        page={list.page}
        pageSize={list.pageSize}
        total={list.total}
        hrefFor={(page) => hrefWithParams(REGISTER_PATH, registerParams({ ...filters, page }))}
      />
      {list.rows.length > 0 && <RegisterFlagLegend />}

      <Section title="Files for the CA">
        <p className="text-sm text-ink-muted">
          The month’s export holds the register and the GSTR-1 summaries as CSV files. The archive
          adds every document’s PDF, the signed copy where there is one. One download holds at most{' '}
          {Math.round(ARCHIVE_MAX_PDF_BYTES / 1024 / 1024)} MB of PDFs, about 1,500 signed
          documents: a larger year is refused, and then downloads a month at a time.
        </p>
        <div className="flex flex-wrap gap-2">
          {month && (
            <a href={registerExportHref(month.label)} download className={DOWNLOAD_CLASS}>
              <Download aria-hidden />
              Export {month.title} for the CA
            </a>
          )}
          <a href={registerArchiveHref(year)} download className={DOWNLOAD_CLASS}>
            <Download aria-hidden />
            Archive of financial year {year}, with PDFs
          </a>
          {month && (
            <a href={registerArchiveHref(year, month.label)} download className={DOWNLOAD_CLASS}>
              <Download aria-hidden />
              Archive of {month.title}, with PDFs
            </a>
          )}
        </div>
        {!month && (
          <p className="text-sm text-ink-muted">Choose a month above to export it for the CA.</p>
        )}
      </Section>
    </>
  );
}
