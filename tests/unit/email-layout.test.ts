import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  EMAIL_LOGO_URL,
  emailButton,
  emailChip,
  emailCode,
  emailLayout,
  emailRows,
  emailSteps,
  fillHtml,
} from '@/lib/email/layout';

/** The shared email layout (docs/DECISIONS.md B-8). */

describe('emailLayout', () => {
  const page = emailLayout({
    lang: 'hi',
    title: 'Tom & <Jerry>',
    preview: 'Ready <now>',
    heading: 'Hi <you>',
    body: '<p>Body</p>',
    note: 'Ignore <this>',
  });

  it('is a whole document in the email’s language, with every value escaped', () => {
    expect(page).toMatch(/^<!doctype html>\n<html lang="hi" dir="ltr">/);
    expect(page).toContain('<title>Tom &amp; &lt;Jerry&gt;</title>');
    expect(page).toContain('aria-label="Tom &amp; &lt;Jerry&gt;" lang="hi"');
    expect(page).toContain('>Hi &lt;you&gt;</h1>\n<p>Body</p>');
    expect(page).toContain('Ignore &lt;this&gt;</p>');
    expect(page).not.toMatch(/<(?:Jerry|now|you|this)>/);
    expect(page).toMatch(/<\/html>$/);
  });

  it('hides the preview text, before everything else in the body', () => {
    expect(page).toMatch(/<div style="display:none;[^"]*">Ready &lt;now&gt;&#847;/);
    expect(page.indexOf('Ready &lt;now&gt;')).toBeLessThan(page.indexOf(EMAIL_LOGO_URL));
  });

  it('shows the logo from the public site and links the site in the footer', () => {
    expect(EMAIL_LOGO_URL).toBe('https://menumesh.in/icon/192');
    expect(page).toContain(`<img src="${EMAIL_LOGO_URL}" width="36" height="36" alt=""`);
    expect(page).toContain('MenuMesh · <a href="https://menumesh.in"');
    // The logo is the 192 px app icon: src/app/icon.tsx must keep drawing it.
    expect(readFileSync('src/app/icon.tsx', 'utf8')).toMatch(/const SIZES = \[[^\]]*\b192\b/);
  });

  it('centres short emails, leaves the rest left-aligned, and drops what isn’t given', () => {
    const plain = emailLayout({ title: 't', preview: 'p', body: '<p>b</p>' });
    expect(plain).toMatch(/^<!doctype html>\n<html lang="en"/);
    expect(plain).toContain('text-align:left;');
    expect(plain).not.toContain('<h1');
    expect(plain).not.toContain('<p style="margin:0 0 8px;">');
    expect(emailLayout({ title: 't', preview: 'p', body: '', centered: true })).toContain(
      'text-align:center;',
    );
  });

  it('keeps the dark-mode styles in a block of their own', () => {
    const styles = [...page.matchAll(/<style>\n([^]*?)\n<\/style>/g)].map((match) => match[1]!);
    expect(styles).toHaveLength(2);
    expect(styles[0]).not.toContain('prefers-color-scheme');
    expect(styles[1]).toContain('@media (prefers-color-scheme:dark)');
  });
});

describe('the layout’s parts', () => {
  it('escapes the button’s label and link', () => {
    const button = emailButton('Open <it>', 'https://x.test/?a=1&b="2"');
    expect(button).toContain('href="https://x.test/?a=1&amp;b=&quot;2&quot;"');
    expect(button).toContain('>Open &lt;it&gt;</a>');
    expect(button).toContain('class="mm-button"');
  });

  it('shows a code as one word, so a long press copies all of it', () => {
    expect(emailCode('042917')).toMatch(/class="mm-code"[^>]*>042917<\/td>/);
    expect(emailChip('tom-and-jerry')).toMatch(/>tom-and-jerry<\/span>$/);
  });

  it('escapes rows and steps', () => {
    const rows = emailRows([['Name <n>', 'Tom & <Jerry>']]);
    expect(rows).toContain('>Name &lt;n&gt;</th>');
    expect(rows).toContain('>Tom &amp; &lt;Jerry&gt;</td>');
    const steps = emailSteps([
      ['Add <menu>', 'https://x.test/a?b=1&c=2'],
      ['Tables', 'https://x.test/t'],
    ]);
    expect(steps).toContain('href="https://x.test/a?b=1&amp;c=2"');
    expect(steps).toContain('>Add &lt;menu&gt;</a>');
    expect(steps).toMatch(/>1<\/span>[^]*>2<\/span>/);
  });
});

describe('fillHtml', () => {
  it('escapes the template and the text values, and puts the HTML values in as they are', () => {
    expect(
      fillHtml('<{name}> code {slug}, {missing}', { name: 'A & B' }, { slug: '<span>c</span>' }),
    ).toBe('&lt;A &amp; B&gt; code <span>c</span>, {missing}');
  });

  it('puts each language’s slot where that language has it', () => {
    expect(fillHtml('आपके रेस्टोरेंट का कोड {slug} है।', {}, { slug: '<b>x</b>' })).toBe(
      'आपके रेस्टोरेंट का कोड <b>x</b> है।',
    );
  });
});
