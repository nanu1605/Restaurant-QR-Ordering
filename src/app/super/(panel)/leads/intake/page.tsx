import { ScrollText } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { EmptyState } from '@/components/shared/empty-state';
import { PageHeader } from '@/components/shared/page-header';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { LeadsSections } from '@/features/growth/components/leads-sections';
import { intakeResultLabel, platformLabel, type IntakeRow } from '@/features/growth/leads';
import { getIntakeLog } from '@/features/growth/queries';
import { formatDateTime } from '@/features/platform/platform';
import { requirePlatformPermission } from '@/lib/auth/guards';

export const metadata: Metadata = {
  title: 'Ad form log',
};

const linkClass = 'font-medium text-brand underline-offset-4 hover:underline';

/**
 * Every lead an ad lead form sent in the last 30 days (docs/SUPER_ADMIN_PLAN.md 13d,
 * docs/DECISIONS.md SA-116), newest first: added, not added or a test. One not added, and a test,
 * show the details they came with, so the team can add them by hand, until those are cleared 30
 * days after they came.
 */
export default async function AdFormLogPage() {
  await requirePlatformPermission('growth.manage');
  const { rows, total } = await getIntakeLog();

  return (
    <>
      <PageHeader
        title="Leads"
        description="Demo requests from the website, leads from ad forms and leads the team added. Times are India time."
      />
      <LeadsSections current="/super/leads/intake" />
      <p className="text-sm text-ink">
        Every lead an ad form sent, including ones that could not be added. Their details are kept
        30 days.
      </p>
      {rows.length === 0 ? (
        <EmptyState
          icon={ScrollText}
          title="No leads from ad forms yet"
          description="They appear here once a bridge or Google Ads sends one."
        />
      ) : (
        <>
          {total > rows.length && (
            <p className="text-sm text-ink-muted">
              Showing the newest {rows.length.toLocaleString('en-IN')} of{' '}
              {total.toLocaleString('en-IN')}.
            </p>
          )}
          <ul aria-label="Ad form log" className="flex flex-col gap-3 md:hidden">
            {rows.map((row) => (
              <li
                key={row.id}
                aria-label={`${platformLabel(row.platform)}, ${formatDateTime(row.received_at)}`}
                className="flex flex-col gap-1 rounded-lg border border-line bg-surface p-3 text-sm"
              >
                <p className="font-medium text-ink">{platformLabel(row.platform)}</p>
                <Result row={row} />
                <Details row={row} />
                <p className="text-ink-muted">Received {formatDateTime(row.received_at)}</p>
              </li>
            ))}
          </ul>
          <div className="hidden rounded-lg border border-line bg-surface md:block">
            <Table label="Ad form log">
              <TableHeader>
                <TableRow>
                  <TableHead>Received</TableHead>
                  <TableHead>Platform</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead>Details</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="align-top tabular-nums">
                      {formatDateTime(row.received_at)}
                    </TableCell>
                    <TableCell className="align-top">{platformLabel(row.platform)}</TableCell>
                    <TableCell className="align-top">
                      <Result row={row} />
                    </TableCell>
                    <TableCell className="max-w-80 align-top whitespace-normal">
                      <Details row={row} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </>
  );
}

/** Added (with its lead), not added and why, or a test. */
function Result({ row }: { row: IntakeRow }) {
  return (
    <div className="flex flex-col text-sm">
      <span className="text-ink">{intakeResultLabel(row)}</span>
      {row.status === 'created' &&
        (row.lead_id ? (
          <Link href={`/super/leads/${row.lead_id}`} className={linkClass}>
            Open lead
          </Link>
        ) : (
          <span className="text-ink-muted">Lead deleted</span>
        ))}
    </div>
  );
}

/**
 * What a lead not added, or a test, came with, one detail a line. An added one's details are its
 * lead's.
 */
function Details({ row }: { row: IntakeRow }) {
  if (row.status === 'created') return <span className="text-ink-muted">—</span>;
  if (!row.details) {
    return <span className="text-sm text-ink-muted">Details cleared after 30 days</span>;
  }
  const { name, phone, email, restaurant_name, city, campaign, form } = row.details;
  const place = [restaurant_name, city].filter(Boolean).join(', ');
  if (!name && !phone && !email && !place && !campaign && !form) {
    return <span className="text-ink-muted">—</span>;
  }
  return (
    <div className="flex flex-col text-sm">
      {name && <span className="[overflow-wrap:anywhere] text-ink">{name}</span>}
      {phone && <span className="text-ink tabular-nums">Mobile: {phone}</span>}
      {email && <span className="break-all text-ink">{email}</span>}
      {place && <span className="[overflow-wrap:anywhere] text-ink">{place}</span>}
      {campaign && (
        <span className="[overflow-wrap:anywhere] text-ink-muted">Campaign: {campaign}</span>
      )}
      {form && <span className="[overflow-wrap:anywhere] text-ink-muted">Form: {form}</span>}
    </div>
  );
}
