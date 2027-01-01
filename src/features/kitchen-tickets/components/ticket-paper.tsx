import type { CSSProperties } from 'react';

import type { PaperWidth } from '@/features/billing/bill';

import { fitText, type PrintedTicket, type Sizes } from '../paper';

/**
 * A kitchen ticket as the browser prints it (docs/DECISIONS.md P11-24), as wide as the paper's
 * printable part and with sizes in millimetres, black on white in both themes. Inline styles only,
 * so it looks the same wherever it stands: on paper (system-print.ts) or on a screen.
 */

/** The paper's printable width, and the size of its small print. */
const PAPER_MM = {
  '80mm': { width: 72, small: 5 },
  '58mm': { width: 48, small: 4.5 },
} as const;

/** Letter sizes in millimetres, half a millimetre apart, for a text of that many lines at most. */
const steps = (from: number, to: number, lines: number): [size: number, lines: number][] =>
  Array.from({ length: (from - to) * 2 + 1 }, (_, step) => [from - step / 2, lines]);

/** In one line while that is very large, else in two or three. */
const HEADING: Sizes<number> = [
  ...steps(17, 9, 1),
  ...steps(12, 8, 2),
  ...steps(8, 7, 3),
  [6.5, Infinity],
];
const BANNER: Sizes<number> = [...steps(9, 5, 1), [5, Infinity]];
const DISH = 6.5;
const LARGE: Sizes<number> = [
  [DISH, 2],
  [5, Infinity],
];
const DETAILS: Sizes<number> = [...steps(5, 3.5, 1), [3.5, Infinity]];

/** How wide letters are in bold, as a part of their size. The first that fits counts. */
const LETTER_WIDTHS: [RegExp, number][] = [
  [/[ ijlI.,:;'!|()[\]-]/, 0.32],
  [/[MWmw@%]/, 0.95],
  [/[a-z0-9BCEFKLPRSTXYZ]/, 0.6],
  // Signs over, under and beside a letter. Those of the south that stand beside it are wide.
  [/\p{Mn}|(?=\p{M})[\u0900-\u0aff]/u, 0.2],
  // The other capitals, and the letters of Hindi, Bengali, Punjabi and Gujarati.
  [/[\p{Script=Latin}\u0900-\u0aff]/u, 0.74],
  [/./u, 1.15],
];

/** About how wide a text is: enough to choose its size by. The browser itself breaks the lines. */
function roughWidth(text: string, size: number): number {
  const widths = Array.from(
    text,
    (letter) => LETTER_WIDTHS.find(([letters]) => letters.test(letter))![1],
  );
  return widths.reduce((sum, width) => sum + width, 0) * size;
}

const sizeOf = (text: string, sizes: Sizes<number>, room: number): CSSProperties => ({
  fontSize: `${fitText(text, sizes, room, roughWidth).size}mm`,
});

const SHEET: CSSProperties = {
  display: 'table',
  tableLayout: 'fixed',
  margin: '0 auto',
  padding: '1mm 0 2mm',
  color: '#000',
  background: '#fff',
  colorScheme: 'light',
  fontFamily: 'system-ui, sans-serif',
  fontWeight: 500,
  lineHeight: 1.25,
  textAlign: 'left',
  overflowWrap: 'anywhere',
};
/** Printed again on top of every page, should a printer's driver cut a long ticket into pages. */
const HEAD: CSSProperties = { display: 'table-header-group', breakInside: 'avoid' };
const CENTER: CSSProperties = { textAlign: 'center', fontWeight: 700, textWrap: 'balance' };
/** Browsers leave backgrounds out of print unless told to keep them. */
const INVERSE: CSSProperties = {
  ...CENTER,
  margin: '1mm 0',
  padding: '0.5mm 0',
  color: '#fff',
  background: '#000',
  lineHeight: 1.15,
  printColorAdjust: 'exact',
  WebkitPrintColorAdjust: 'exact',
};
const RULE: CSSProperties = { margin: '1.5mm 0', borderTop: '0.5mm dashed #000' };
const ROW: CSSProperties = { display: 'flex', alignItems: 'baseline', gap: '1.5mm' };
const DETAILS_ROW: CSSProperties = {
  ...ROW,
  flexWrap: 'wrap',
  justifyContent: 'space-between',
  marginTop: '1mm',
};
const QUANTITY: CSSProperties = {
  textAlign: 'right',
  fontSize: `${DISH}mm`,
  fontWeight: 700,
  whiteSpace: 'nowrap',
};

/** One part of it. The blank keeps words apart where the ticket is read as plain text. */
function Part({ style, children }: { style?: CSSProperties; children: string }) {
  return <div style={style}>{`${children} `}</div>;
}

type TicketPaperProps = { ticket: PrintedTicket; paper: PaperWidth };

export function TicketPaper({ ticket, paper }: TicketPaperProps) {
  const { width, small } = PAPER_MM[paper];
  // Names start under each other, however many digits a quantity has.
  const quantityWidth = Math.max(...ticket.dishes.map((d) => roughWidth(d.quantity, DISH)), 0);
  const nameWidth = width - quantityWidth - 1.5;

  return (
    <div style={{ ...SHEET, width: `${width}mm`, fontSize: `${small}mm` }}>
      <div style={HEAD}>
        <Part style={{ ...CENTER, ...sizeOf(ticket.station, LARGE, width) }}>{ticket.station}</Part>
        {ticket.banners.map((banner) => (
          <Part key={banner} style={{ ...INVERSE, ...sizeOf(banner, BANNER, width) }}>
            {banner}
          </Part>
        ))}
        {ticket.from && (
          <Part style={{ ...CENTER, ...sizeOf(ticket.from, LARGE, width) }}>{ticket.from}</Part>
        )}
        <Part style={{ ...CENTER, ...sizeOf(ticket.heading, HEADING, width), lineHeight: 1.15 }}>
          {ticket.heading}
        </Part>
        {ticket.about && (
          <Part style={{ ...CENTER, ...sizeOf(ticket.about, LARGE, width) }}>{ticket.about}</Part>
        )}
        <div style={{ ...DETAILS_ROW, ...sizeOf(ticket.details.join(' '), DETAILS, width) }}>
          {ticket.details.map((detail) => (
            <Part key={detail}>{detail}</Part>
          ))}
        </div>
        {ticket.dishes.length > 0 && <div style={RULE} />}
      </div>
      <div style={{ display: 'table-row-group' }}>
        {ticket.dishes.map((dish, index) => (
          <div key={index} style={{ ...ROW, marginBottom: '1.5mm', breakInside: 'avoid' }}>
            <Part style={{ ...QUANTITY, flex: `0 0 ${quantityWidth}mm` }}>{dish.quantity}</Part>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Part style={{ ...sizeOf(dish.name, LARGE, nameWidth), fontWeight: 700 }}>
                {dish.name}
              </Part>
              {dish.extras.map(({ mark, text }, extra) => (
                <div key={extra} style={{ ...ROW, fontWeight: mark === '>' ? 700 : 500 }}>
                  <Part>{mark}</Part>
                  <Part>{text}</Part>
                </div>
              ))}
            </div>
          </div>
        ))}
        {/* Also without a note: a ticket that ends in a line is a whole one. */}
        <div style={RULE} />
        {ticket.note && <Part style={{ fontWeight: 700 }}>{ticket.note}</Part>}
      </div>
    </div>
  );
}
