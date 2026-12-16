import { APP_DOMAIN, APP_NAME } from '@/lib/config';

import { escapeHtml } from './resend';

/**
 * The look every email shares (docs/DECISIONS.md B-8): the logo and name over a white card with
 * the logo's orange along its top, centred on the website's paper and at most 560 px wide. Text
 * in B-2's ink and muted, links in its deeper orange, and the main link a button in the logo
 * orange with ink text, as on the panels. Mail apps run no scripts and keep few styles, so it is
 * tables and inline styles, with <style> blocks for phones and dark mode where the app reads
 * them. Builders escape their own values; each email's plain-text part stays its own.
 */

/**
 * The logo: the app icon (src/app/icon.tsx, the hexagon on transparent), always from the public
 * site. Staging is behind a login, so mail apps couldn't load an image from there.
 */
export const EMAIL_LOGO_URL = `https://${APP_DOMAIN}/icon/192`;
const SITE_URL = `https://${APP_DOMAIN}`;

// B-2's palette (globals.css), light; the dark one is in DARK_CSS.
const INK = '#1c1917';
const MUTED = '#57534e';
const PAPER = '#faf8f5';
const SURFACE = '#ffffff';
const LINE = '#e7e2dc';
const ORANGE = '#ff6606';
const BRAND = '#c2410c';
const ACCENT = '#fff3ea';
const ACCENT_LINE = '#ffd2b3';

const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Noto Sans', 'Noto Sans Devanagari', 'Nirmala UI', Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

const BASE_CSS = [
  'body{margin:0;padding:0;-webkit-text-size-adjust:100%;}',
  '.mm-body p{margin:0 0 16px;}',
  '.mm-body ul,.mm-body ol{margin:0 0 16px;padding-left:24px;}',
  '.mm-body li{margin:0 0 6px;}',
  `.mm-body a{color:${BRAND};}`,
  `.mm-body a.mm-button{color:${INK};}`,
  '@media (max-width:620px){.mm-outer{padding:24px 10px !important;}.mm-card{padding:28px 22px !important;}}',
].join('\n');

// Its own block: a mail app that refuses a rule it doesn't know keeps the base styles.
const DARK_CSS = [
  ':root{color-scheme:light dark;supported-color-schemes:light dark;}',
  '@media (prefers-color-scheme:dark){',
  '.mm-bg{background-color:#121110 !important;}',
  '.mm-card{background-color:#1c1a18 !important;border-color:#3a3531 !important;}',
  '.mm-body,.mm-body p,.mm-body li,.mm-body td,.mm-h1,.mm-name{color:#f5f2ee !important;}',
  '.mm-muted,.mm-muted a,.mm-body th{color:#b5afa9 !important;}',
  '.mm-body a{color:#ff8a3d !important;}',
  `.mm-body a.mm-button{color:${INK} !important;}`,
  '.mm-code,.mm-chip,.mm-step{background-color:#33261c !important;border-color:#5a3a22 !important;color:#f5f2ee !important;}',
  '.mm-rule{border-color:#3a3531 !important;}',
  '}',
].join('\n');

// Keeps the inbox's preview to the preview text, not the header and body after it.
const PREVIEW_PAD = '&#847;&zwnj;&nbsp;'.repeat(40);

/** The email's first, largest line. */
export const emailHeading = (text: string) =>
  `<h1 class="mm-h1" style="margin:0 0 16px;font-family:${FONT};font-size:22px;line-height:30px;font-weight:700;color:${INK};">${escapeHtml(text)}</h1>`;

/** A paragraph for each line, escaped. */
export const emailParagraphs = (lines: string[]) =>
  lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n');

/** The email's main link, as a button. */
export function emailButton(label: string, url: string) {
  return [
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">',
    `<tr><td bgcolor="${ORANGE}" style="border-radius:8px;background-color:${ORANGE};">`,
    `<a class="mm-button" href="${escapeHtml(url)}" style="display:inline-block;padding:12px 24px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:700;color:${INK};text-decoration:none;border-radius:8px;">${escapeHtml(label)}</a>`,
    '</td></tr></table>',
  ].join('');
}

/** A one-time code, large and centred: its digits stay one word, so a long press copies them. */
export function emailCode(code: string) {
  return [
    '<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:8px auto 24px;">',
    `<tr><td class="mm-code" style="padding:14px 20px 14px 28px;background-color:${ACCENT};border:1px solid ${ACCENT_LINE};border-radius:10px;font-family:${MONO};font-size:32px;line-height:40px;font-weight:700;letter-spacing:8px;color:${INK};">${escapeHtml(code)}</td></tr>`,
    '</table>',
  ].join('');
}

/** A value to copy, inside a sentence: the restaurant code. */
export const emailChip = (text: string) =>
  `<span class="mm-chip" style="padding:2px 8px;background-color:${ACCENT};border:1px solid ${ACCENT_LINE};border-radius:6px;font-family:${MONO};font-size:15px;font-weight:700;white-space:nowrap;">${escapeHtml(text)}</span>`;

const ROW_CELL = `padding:10px 0;border-bottom:1px solid ${LINE};vertical-align:top;`;

/** Label and value rows, for the team's notices; values keep their line breaks. */
export function emailRows(rows: Array<[string, string]>) {
  return [
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 24px;">',
    ...rows.map(
      ([label, value]) =>
        `<tr><th align="left" class="mm-rule" style="${ROW_CELL}padding-right:16px;width:1%;white-space:nowrap;font-weight:600;color:${MUTED};">${escapeHtml(label)}</th><td class="mm-rule" style="${ROW_CELL}white-space:pre-wrap;">${escapeHtml(value)}</td></tr>`,
    ),
    '</table>',
  ].join('\n');
}

const STEP_CELL = `padding:10px 0;border-top:1px solid ${LINE};vertical-align:top;`;

/** Numbered steps, each a link. */
export function emailSteps(steps: Array<[string, string]>) {
  return [
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 8px;">',
    ...steps.map(
      ([label, url], index) =>
        `<tr><td class="mm-rule" style="${STEP_CELL}width:36px;"><span class="mm-step" style="display:inline-block;width:24px;height:24px;line-height:24px;border-radius:12px;background-color:${ACCENT};color:${BRAND};font-size:13px;font-weight:700;text-align:center;">${index + 1}</span></td><td class="mm-rule" style="${STEP_CELL}"><a href="${escapeHtml(url)}" style="color:${BRAND};font-weight:600;text-decoration:none;">${escapeHtml(label)}</a></td></tr>`,
    ),
    '</table>',
  ].join('\n');
}

/**
 * fill() for email HTML: the template and `text` values escaped, `html` values as they are (the
 * caller built and escaped them). A slot with neither stays as it is.
 */
export function fillHtml(
  template: string,
  text: Record<string, string>,
  html: Record<string, string> = {},
): string {
  return template
    .split(/\{(\w+)\}/)
    .map((part, index) => {
      if (index % 2 === 0) return escapeHtml(part);
      if (Object.hasOwn(html, part)) return html[part]!;
      return escapeHtml(Object.hasOwn(text, part) ? text[part]! : `{${part}}`);
    })
    .join('');
}

export type EmailLayout = {
  lang?: 'en' | 'hi';
  /** The document's title: the subject. */
  title: string;
  /** What the inbox shows after the subject, before the email is opened. */
  preview: string;
  /** The first, largest line. */
  heading?: string;
  /** The card's content: HTML whose values the builder escaped. */
  body: string;
  /** Short emails (a code) centre their text. */
  centered?: boolean;
  /** A small grey line under the card: what to do if the email wasn't expected. */
  note?: string;
};

/** The whole HTML document for one email. */
export function emailLayout({
  lang = 'en',
  title,
  preview,
  heading,
  body,
  centered = false,
  note,
}: EmailLayout): string {
  return `<!doctype html>
<html lang="${lang}" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(title)}</title>
<style>
${BASE_CSS}
</style>
<style>
${DARK_CSS}
</style>
</head>
<body class="mm-bg" style="margin:0;padding:0;background-color:${PAPER};">
<div role="article" aria-roledescription="email" aria-label="${escapeHtml(title)}" lang="${lang}" dir="ltr">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:${PAPER};">${escapeHtml(preview)}${PREVIEW_PAD}</div>
<table role="presentation" class="mm-bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${PAPER};">
<tr><td align="center" class="mm-outer" style="padding:32px 16px;">
<!--[if mso]><table role="presentation" width="560" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
<tr><td align="center" style="padding:0 0 20px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td valign="middle" style="padding:0 10px 0 0;"><img src="${EMAIL_LOGO_URL}" width="36" height="36" alt="" style="display:block;width:36px;height:36px;border:0;outline:none;"></td>
<td valign="middle" class="mm-name" style="font-family:${FONT};font-size:22px;line-height:28px;font-weight:700;letter-spacing:-0.3px;color:${INK};">${APP_NAME}</td>
</tr></table>
</td></tr>
<tr><td style="height:4px;line-height:4px;font-size:4px;background-color:${ORANGE};border-radius:12px 12px 0 0;">&nbsp;</td></tr>
<tr><td class="mm-card" style="padding:32px 36px;background-color:${SURFACE};border:1px solid ${LINE};border-top:0;border-radius:0 0 12px 12px;">
<div class="mm-body" style="font-family:${FONT};font-size:16px;line-height:24px;color:${INK};text-align:${centered ? 'center' : 'left'};">
${heading ? `${emailHeading(heading)}\n` : ''}${body}
</div>
</td></tr>
<tr><td align="center" class="mm-muted" style="padding:24px 16px 0;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED};">
${note ? `<p style="margin:0 0 8px;">${escapeHtml(note)}</p>\n` : ''}<p style="margin:0;">${APP_NAME} · <a href="${SITE_URL}" style="color:${MUTED};text-decoration:underline;">${APP_DOMAIN}</a></p>
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</div>
</body>
</html>`;
}
