import 'server-only';

import { cookies } from 'next/headers';

import { APP_NAME } from '@/lib/config';
import {
  emailButton,
  emailChip,
  emailCode,
  emailLayout,
  emailParagraphs,
  emailSteps,
  fillHtml,
} from '@/lib/email/layout';
import { emailConfig, escapeHtml } from '@/lib/email/resend';
import { getPublicEnv } from '@/lib/env';
import { turnstileConfig } from '@/lib/turnstile';

import { SITE, type SiteLang } from './content';
import { fill, sitePath } from './i18n';

/**
 * The self-serve signup (docs/DECISIONS.md W-9): when it is open, and the
 * restaurant code and emails it makes.
 */

/** Signup needs the bot check and email (for the code); otherwise visitors book a demo. */
export function signupOpen(): boolean {
  return turnstileConfig() !== null && emailConfig() !== null;
}

/** The website's main call to action, in the page's language. */
export function siteCta(lang: SiteLang): { href: string; label: string } {
  const { cta } = SITE[lang];
  return signupOpen()
    ? { href: sitePath(lang, '/signup'), label: cta.signup }
    : { href: sitePath(lang, '/contact'), label: cta.demo };
}

/**
 * A restaurant code from its name ("Spice Route & Co." → "spice-route-and-co"),
 * with a suffix when the plain one is taken. Names without Latin letters get
 * "restaurant". Fits RESTAURANT_CODE_PATTERN.
 */
export function slugFromName(name: string, suffix?: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 24)
    .replace(/-+$/, '');
  const slug = base.length >= 3 ? base : 'restaurant';
  return suffix ? `${slug}-${suffix}` : slug;
}

/** The email with the 6-digit code; its language marks the whole email (emailLayout). */
export function signupCodeEmail(code: string, lang: SiteLang) {
  const t = SITE[lang].emails.code;
  const line = (template: string) => fill(template, { app: APP_NAME, code });
  const subject = line(t.subject);
  const useIt = line(t.useIt);
  const ignore = line(t.ignore);
  return {
    subject,
    text: [line(t.yourCode), useIt, ignore].join('\n\n'),
    html: emailLayout({
      lang,
      title: subject,
      preview: useIt,
      heading: line(t.heading),
      body: [emailCode(code), emailParagraphs([useIt])].join('\n'),
      centered: true,
      note: ignore,
    }),
  };
}

/** Where each of the welcome email's first steps leads, by position. */
const STEP_PATHS = ['/admin/menu', '/admin/tables', '/admin/staff', '/admin/subscription'];

/** The welcome email: how to log in, the code staff need, and the first steps. */
export function welcomeEmail(input: {
  ownerName: string;
  restaurantName: string;
  slug: string;
  appUrl: string;
  lang: SiteLang;
}) {
  const t = SITE[input.lang].emails.welcome;
  const app = input.appUrl.replace(/\/+$/, '');
  const loginUrl = `${app}/login`;
  const steps = t.steps.map((step, index): [string, string] => [
    step,
    `${app}${STEP_PATHS[index]}`,
  ]);
  const slots = {
    owner: input.ownerName,
    restaurant: input.restaurantName,
    app: APP_NAME,
    url: loginUrl,
    slug: input.slug,
  };
  const subject = fill(t.subject, { app: APP_NAME, restaurant: input.restaurantName });
  const ready = fill(t.ready, slots);
  return {
    subject,
    text: [
      ...[t.greeting, t.ready, t.login, t.staffCode].map((line) => fill(line, slots)),
      [t.firstSteps, ...steps.map(([step, url], index) => `${index + 1}. ${step}: ${url}`)].join(
        '\n',
      ),
    ].join('\n\n'),
    html: emailLayout({
      lang: input.lang,
      title: subject,
      preview: ready,
      // The sentence as the heading, without its full stop.
      heading: ready.replace(/[.।]$/, ''),
      body: [
        emailParagraphs([fill(t.greeting, slots)]),
        `<p>${fillHtml(t.login, slots, { url: `<a href="${escapeHtml(loginUrl)}">${escapeHtml(loginUrl)}</a>` })}</p>`,
        emailButton(t.loginButton, loginUrl),
        `<p>${fillHtml(t.staffCode, slots, { slug: emailChip(input.slug) })}</p>`,
        `<p><strong>${escapeHtml(t.firstSteps)}</strong></p>`,
        emailSteps(steps),
      ].join('\n'),
    }),
  };
}

/**
 * The signup in progress, between /signup and /signup/verify. Path '/' so the Hindi verify
 * page (/hi/signup/verify) gets it too.
 */
const SIGNUP_COOKIE = 'mm_signup';

export async function setSignupCookie(id: string) {
  (await cookies()).set(SIGNUP_COOKIE, id, {
    httpOnly: true,
    sameSite: 'lax',
    secure: getPublicEnv().NEXT_PUBLIC_APP_URL.startsWith('https://'),
    path: '/',
    maxAge: 60 * 60,
  });
}

export async function clearSignupCookie() {
  (await cookies()).delete({ name: SIGNUP_COOKIE, path: '/' });
}

/** The signup id from the cookie, if it looks like one. */
export async function signupIdFromCookie(): Promise<string | null> {
  const id = (await cookies()).get(SIGNUP_COOKIE)?.value ?? '';
  return /^[0-9a-f-]{36}$/.test(id) ? id : null;
}
