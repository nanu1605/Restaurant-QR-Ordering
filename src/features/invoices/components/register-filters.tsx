import Form from 'next/form';
import Link from 'next/link';

import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import {
  ALL_MONTHS,
  REGISTER_KIND_LABELS,
  REGISTER_KINDS,
  REGISTER_PATH,
  type RegisterFilters,
} from '../register-list';

const SELECT_CLASS =
  'h-11 w-full rounded-lg border border-input bg-surface px-2.5 text-base text-ink outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:h-9 md:text-sm';

/**
 * The GST register's filters (docs/DECISIONS.md SA-112): a month (India) or every month, a kind, a
 * search by number, restaurant or GSTIN, and the documents whose email failed. A GET form: the
 * filters are the page's URL, as on Payments.
 */
export function RegisterFilterForm({
  filters,
  months,
}: {
  filters: RegisterFilters;
  /** The months to choose from, newest first (registerMonths). */
  months: { value: string; label: string }[];
}) {
  return (
    <Form
      key={JSON.stringify(filters)}
      action={REGISTER_PATH}
      role="search"
      aria-label="GST register"
      className="grid gap-3 rounded-lg border border-line bg-surface p-3 sm:grid-cols-2 lg:grid-cols-4"
    >
      <label className="flex flex-col gap-1 text-sm font-medium text-ink">
        Month
        <select name="month" defaultValue={filters.month} className={SELECT_CLASS}>
          {months.map((month) => (
            <option key={month.value} value={month.value}>
              {month.label}
            </option>
          ))}
          <option value={ALL_MONTHS}>Every month</option>
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm font-medium text-ink">
        Kind
        <select name="kind" defaultValue={filters.kind ?? ''} className={SELECT_CLASS}>
          <option value="">Tax invoices and credit notes</option>
          {REGISTER_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {REGISTER_KIND_LABELS[kind]}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm font-medium text-ink sm:col-span-2">
        Search
        <Input
          type="search"
          name="q"
          defaultValue={filters.q}
          maxLength={80}
          placeholder="Number, restaurant or GSTIN"
          className="h-11 md:h-9"
        />
      </label>
      <label className="flex min-h-11 items-center gap-2 text-sm text-ink sm:col-span-2 md:min-h-9 lg:col-span-4">
        <input
          type="checkbox"
          name="email"
          value="failing"
          defaultChecked={filters.email === 'failing'}
          className="size-4 accent-brand"
        />
        Only documents whose email failed
      </label>
      <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-4">
        <Button type="submit" size="touch">
          Apply
        </Button>
        <Link href={REGISTER_PATH} className={buttonVariants({ variant: 'ghost', size: 'touch' })}>
          Clear
        </Link>
      </div>
    </Form>
  );
}
