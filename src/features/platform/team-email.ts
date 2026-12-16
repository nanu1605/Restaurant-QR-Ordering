import { APP_NAME } from '@/lib/config';
import { emailButton, emailLayout, emailParagraphs } from '@/lib/email/layout';
import { escapeHtml } from '@/lib/email/resend';

import { INVITE_DAYS, TEAM_ROLE_LABELS, type TeamRole } from './team';

/** The invite to the team (docs/DECISIONS.md SA-70+): the link and what comes after it. */
export function teamInviteEmail({
  name,
  invitedBy,
  role,
  link,
}: {
  name: string;
  invitedBy: string;
  role: TeamRole;
  link: string;
}) {
  const greeting = `Hi ${name},`;
  const added = `${invitedBy} has added you to the ${APP_NAME} team as ${TEAM_ROLE_LABELS[role]}.`;
  const then = `Then set up an authenticator app on your phone; the team panel asks for its code each time you sign in. The link works for ${INVITE_DAYS} days.`;
  const ignore = 'If you weren’t expecting this, ignore this email.';
  const subject = `You’re invited to the ${APP_NAME} team`;
  return {
    subject,
    text: [greeting, added, `Open this link to choose your password: ${link}`, then, ignore].join(
      '\n\n',
    ),
    html: emailLayout({
      title: subject,
      preview: added,
      heading: subject,
      body: [
        emailParagraphs([greeting, added]),
        emailButton('Choose your password', link),
        // The link itself too, for a mail app that drops the button.
        `<p>Or open this link: <a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`,
        emailParagraphs([then]),
      ].join('\n'),
      note: ignore,
    }),
  };
}
