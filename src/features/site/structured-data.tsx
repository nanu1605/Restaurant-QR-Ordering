import { APP_NAME } from '@/lib/config';
import { getPublicEnv } from '@/lib/env';

import { SITE, type SiteLang } from './content';
import { fill, sitePath } from './i18n';
import type { SitePricing } from './pricing';

/**
 * Structured data for search engines and answer engines (docs/DECISIONS.md W-12), built from the
 * same content and plans the pages show.
 */

type Node = Record<string, unknown>;

const url = (path = '/') => new URL(path, getPublicEnv().NEXT_PUBLIC_APP_URL).href;

/** Paise as the rupee amount schema.org expects, e.g. 99900 → "999.00". */
const rupees = (paise: number) => (paise / 100).toFixed(2);

/** One JSON-LD script; `<` is escaped so no text can close the script early. */
export function JsonLd({ nodes }: { nodes: Node[] }) {
  const data = { '@context': 'https://schema.org', '@graph': nodes };
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }}
    />
  );
}

/** Google's site name and logo, with the company and the contact details the site shows (W-21). */
export function organization(): Node {
  return {
    '@type': 'Organization',
    name: APP_NAME,
    legalName: 'JAINAV INFOTECH PRIVATE LIMITED',
    url: url(),
    logo: url('/icon/512'),
    email: 'support@menumesh.in',
    telephone: '+91-92441-17127',
    address: {
      '@type': 'PostalAddress',
      streetAddress: '8A Brejeshwary Annex, Near Bangali Square',
      addressLocality: 'Indore',
      addressRegion: 'Madhya Pradesh',
      postalCode: '452016',
      addressCountry: 'IN',
    },
    contactPoint: {
      '@type': 'ContactPoint',
      contactType: 'customer support',
      email: 'support@menumesh.in',
      telephone: '+91-92441-17127',
      areaServed: 'IN',
      hoursAvailable: {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
        opens: '10:00',
        closes: '22:00',
      },
    },
  };
}

export function website(): Node {
  return { '@type': 'WebSite', name: APP_NAME, url: url() };
}

export function faqPage(items: readonly { q: string; a: string }[], lang: SiteLang = 'en'): Node {
  return {
    '@type': 'FAQPage',
    inLanguage: `${lang}-IN`,
    mainEntity: items.map(({ q, a }) => ({
      '@type': 'Question',
      name: q,
      acceptedAnswer: { '@type': 'Answer', text: a },
    })),
  };
}

/**
 * The product, with each plan monthly and yearly, before GST like the pricing page (W-11), in
 * the page's language.
 */
export function softwareApplication({ plans }: SitePricing, lang: SiteLang): Node {
  const t = SITE[lang];
  const offer = (name: string, paise: number, billingDuration: 'P1M' | 'P1Y') => ({
    '@type': 'Offer',
    name,
    url: url(sitePath(lang, '/pricing')),
    price: rupees(paise),
    priceCurrency: 'INR',
    priceSpecification: {
      '@type': 'UnitPriceSpecification',
      price: rupees(paise),
      priceCurrency: 'INR',
      billingDuration,
      valueAddedTaxIncluded: false,
    },
  });
  return {
    '@type': 'SoftwareApplication',
    name: APP_NAME,
    url: url(sitePath(lang, '/')),
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    description: t.tagline,
    offers: plans.flatMap((plan) => [
      offer(fill(t.offers.monthly, { plan: plan.name }), plan.monthlyPaise, 'P1M'),
      offer(fill(t.offers.yearly, { plan: plan.name }), plan.yearlyPaise, 'P1Y'),
    ]),
  };
}
