import type { PaperWidth } from '@/features/billing/bill';
import type { Lang } from '@/features/ordering/strings';

import type { PrinterMethod } from './printer-config';
import type { PrinterStatus } from './view';

/**
 * The printer page's words in English and Hindi (docs/DECISIONS.md P11-24), apart from the worker
 * panel's own (orders/strings.ts), which every page downloads. Hindi has every English key (the
 * compiler checks) and writes nuktas as separate marks. What Windows and Chrome call things stays
 * in English, as it stands on the screen. The tickets themselves are in English (paper.ts).
 */

type Words = { title: string; hint: string };

const en = {
  title: 'Kitchen printer',
  loading: 'Loading…',
  allStations: 'All stations',
  paper: { '80mm': '80 mm paper', '58mm': '58 mm paper' } satisfies Record<PaperWidth, string>,
  method: {
    system: 'printer on this computer',
    serial: 'Bluetooth printer',
  } satisfies Record<PrinterMethod, string>,
  /** What is going on, and what to do about it. */
  status: {
    checking: { title: 'Looking for the printer…', hint: 'This takes a few seconds.' },
    ready: { title: 'Ready', hint: 'New tickets print by themselves.' },
    printing: { title: 'Printing', hint: 'New tickets print by themselves.' },
    'printer-problem': {
      title: 'Printer problem',
      hint: 'Is the printer on, near this device, and has it paper? Tickets are safe: they print as soon as it works.',
    },
    offline: {
      title: 'Offline',
      hint: 'Check the internet connection. Tickets are safe: they print once it’s back.',
    },
    'signed-out': {
      title: 'Logged out',
      hint: 'Log in again, and printing goes on. Tickets wait until then.',
    },
    off: {
      title: 'Kitchen tickets are off',
      hint: 'Nothing prints until they are turned on again.',
    },
    elsewhere: {
      title: 'Already open in another window',
      hint: 'Tickets print from that one. Close it, and they print from here.',
    },
    'stations-gone': {
      title: 'Choose the stations again',
      hint: 'The stations this printer worked for were removed. Press Change.',
    },
    asked: {
      title: 'Chrome asks before it prints',
      hint: 'Tickets wait until someone presses Print. Close this window and open the Kitchen printer shortcut.',
    },
    stopped: { title: 'Stopped', hint: 'Nothing prints here until you press Start.' },
  } satisfies Record<PrinterStatus | 'stopped', Words>,
  printingTicket: (ticket: string) => `Printing ${ticket}`,
  keepOpen: 'Keep this page open. The screen stays on by itself.',
  /** What this page can't see (docs/DECISIONS.md P11-24). */
  nothingComes: {
    system: 'Nothing comes out? Check that the printer is on and has paper: this page can’t tell.',
    serial: 'Nothing comes out? Check that the printer has paper: this page can’t tell.',
  } satisfies Record<PrinterMethod, string>,
  tryNow: 'Try now',
  logIn: 'Log in',
  showHow: 'Show me how',
  testTicket: 'Test ticket',
  testSent: 'Test ticket printed',
  testFailed: 'The test ticket didn’t print. Check the printer.',
  change: 'Change',
  stop: 'Stop',
  start: 'Start',
  off: {
    hint: 'An owner or manager turns them on in the admin panel: Settings → Kitchen tickets.',
    settings: 'Open settings',
  },
  lists: {
    waiting: 'Waiting',
    noneWaiting: 'No tickets waiting',
    isWaiting: 'waiting',
    isPrinting: 'printing',
    older: 'Older tickets',
    olderHint:
      'They waited longer than 15 minutes, so they don’t print by themselves. Does the kitchen still need them?',
    printAll: 'Print all',
    clear: 'Clear',
    cleared: (count: number) => (count === 1 ? '1 ticket cleared' : `${count} tickets cleared`),
    printAfterAll: 'Print after all',
    printed: 'Last printed',
    nonePrinted: 'Nothing printed in the last 12 hours',
    reprint: 'reprint',
    printAgain: 'Print again',
    notNeeded: 'Nothing on this ticket is wanted any more, so it doesn’t print again.',
  },
  setup: {
    intro: 'Set this device up once. After that, every new ticket prints by itself.',
    paused: 'Nothing prints here while you change this.',
    step: (step: number, of: number) => `Step ${step} of ${of}`,
    back: 'Back',
    next: 'Next',
    cancel: 'Cancel',
    impossible: {
      title: 'This browser can’t print tickets',
      hint: 'Open this page in Chrome on a Windows PC, or in an up-to-date Chrome on an Android phone or tablet.',
    },
    stations: {
      title: 'Which stations print here?',
      hint: 'One printer for the whole kitchen? Leave them all ticked. Use one device for each station.',
      none: 'Tick at least one station.',
    },
    connection: {
      title: 'How is the printer connected?',
      system: {
        title: 'Printer installed on this computer',
        hint: 'With a USB cable, or over the network',
      },
      serial: { title: 'Bluetooth printer', hint: 'Without a cable, paired with this device' },
      needsPc: 'For a USB or network printer, open this page in Chrome on a Windows PC.',
    },
    shortcut: {
      title: 'Make a shortcut on this computer',
      hint: 'Chrome prints without asking only when it is opened with this shortcut.',
      makeDefault:
        'Make the kitchen printer the default one: Windows Settings → Bluetooth & devices → Printers & scanners.',
      create: 'Right-click an empty spot on the desktop and choose New → Shortcut.',
      paste: 'Copy this line and paste it into the box.',
      name: 'Press Next, type Kitchen printer as the name, and press Finish.',
      startup:
        'So that it opens by itself when the computer starts, also after a power cut: press Windows + R, type shell:startup, press Enter, and copy the shortcut into that folder.',
      open: 'Open the shortcut, log in once, and finish the set-up in the new window. Then close this one.',
      line: 'Line for the shortcut',
      copy: 'Copy',
      copied: 'Copied',
      copyFailed: 'Couldn’t copy. Select the line and copy it instead.',
      here: 'Carry on in this window',
      hereHint: 'Does Chrome print without asking in this window too? Then carry on here.',
    },
    twoPrinters: {
      title: 'This computer has two printers?',
      hint: 'Tickets go to the default printer. To send them to the other one, do this once:',
      close: 'Close the Kitchen printer window.',
      run: 'Press Windows + R, paste this line and press Enter.',
      line: 'Line to choose another printer',
      choose:
        'Print a test ticket. In the print window, choose the kitchen printer and press Print.',
      reopen: 'Close that window and open the shortcut again. It remembers the printer.',
    },
    bluetooth: {
      title: 'Choose the Bluetooth printer',
      turnOn: 'Switch the printer on.',
      pair: 'Pair it in this device’s Bluetooth settings. If it asks for a PIN, try 0000 or 1234.',
      pick: 'Press the button and pick the printer from the list.',
      choose: 'Choose printer',
      chosen: 'A printer is chosen.',
      chooseAnother: 'Choose another printer',
      noneChosen:
        'No printer was chosen. Is it missing from the list? Then pair it in the Bluetooth settings first.',
    },
    test: {
      title: 'Print a test ticket',
      paper: 'How wide is the paper?',
      widths: { '80mm': '80 mm (wide)', '58mm': '58 mm (narrow)' } satisfies Record<
        PaperWidth,
        string
      >,
      print: 'Print a test ticket',
      printing: 'Printing…',
      again: 'Print another test ticket',
      skip: 'Start without a test',
      question: 'Did it print by itself?',
      yes: 'Yes',
      no: 'No',
      works: 'It works. Press Start, and leave this page open on this device.',
      failed: 'It didn’t print',
      help: 'Then check this',
      askedFirst:
        'A print window opened first? Then Chrome wasn’t opened with the shortcut. Close this window and open the shortcut.',
      shortcutSteps: 'Show the shortcut steps',
      nothing:
        'Nothing came out? Check that the printer is on, has paper, and is the default printer in Windows.',
      bluetooth: 'Check that the printer is on, has paper, and is near this device.',
      cutOff: 'Words cut off at the side? Choose the other paper width.',
    },
  },
};

export type PrinterStrings = typeof en;

const hi: PrinterStrings = {
  title: 'किचन प्रिंटर',
  loading: 'लोड हो रहा है…',
  allStations: 'सभी स्टेशन',
  paper: { '80mm': '80 mm पेपर', '58mm': '58 mm पेपर' },
  method: { system: 'इस कंप्यूटर का प्रिंटर', serial: 'ब्लूटूथ प्रिंटर' },
  status: {
    checking: { title: 'प्रिंटर ढूँढ रहे हैं…', hint: 'इसमें कुछ सेकंड लगते हैं।' },
    ready: { title: 'तैयार', hint: 'नए टिकट अपने-आप प्रिंट होंगे।' },
    printing: { title: 'प्रिंट हो रहा है', hint: 'नए टिकट अपने-आप प्रिंट होंगे।' },
    'printer-problem': {
      title: 'प्रिंटर में दिक्कत',
      hint: 'देखें: प्रिंटर चालू है, इस डिवाइस के पास है और उसमें पेपर है? टिकट सुरक्षित हैं, प्रिंटर ठीक होते ही प्रिंट हो जाएँगे।',
    },
    offline: {
      title: 'ऑफ़लाइन',
      hint: 'इंटरनेट कनेक्शन जाँचें। टिकट सुरक्षित हैं, इंटरनेट लौटते ही प्रिंट हो जाएँगे।',
    },
    'signed-out': {
      title: 'लॉग आउट हो गया',
      hint: 'फिर से लॉग इन करें, प्रिंट होना चालू हो जाएगा। तब तक टिकट रुके रहेंगे।',
    },
    off: { title: 'किचन टिकट बंद हैं', hint: 'फिर से चालू होने तक कुछ प्रिंट नहीं होगा।' },
    elsewhere: {
      title: 'दूसरी विंडो में पहले से खुला है',
      hint: 'टिकट उसी से प्रिंट हो रहे हैं। उसे बंद करें, तो यहाँ से प्रिंट होंगे।',
    },
    'stations-gone': {
      title: 'स्टेशन फिर से चुनें',
      hint: 'जिन स्टेशनों के टिकट यहाँ प्रिंट होते थे, वे हटा दिए गए हैं। “बदलें” दबाएँ।',
    },
    asked: {
      title: 'Chrome प्रिंट से पहले पूछ रहा है',
      hint: 'कोई Print दबाए, तब तक टिकट रुके रहते हैं। यह विंडो बंद करें और Kitchen printer शॉर्टकट खोलें।',
    },
    stopped: { title: 'रुका हुआ है', hint: 'आप “शुरू करें” दबाएँगे, तभी यहाँ टिकट प्रिंट होंगे।' },
  },
  printingTicket: (ticket) => `${ticket} प्रिंट हो रहा है`,
  keepOpen: 'यह पेज खुला रखें। स्क्रीन अपने-आप चालू रहेगी।',
  nothingComes: {
    system:
      'कुछ नहीं निकल रहा? देखें कि प्रिंटर चालू है और उसमें पेपर है: यह पेज ख़ुद नहीं जान सकता।',
    serial: 'कुछ नहीं निकल रहा? देखें कि प्रिंटर में पेपर है: यह पेज ख़ुद नहीं जान सकता।',
  },
  tryNow: 'अभी कोशिश करें',
  logIn: 'लॉग इन करें',
  showHow: 'तरीक़ा देखें',
  testTicket: 'टेस्ट टिकट',
  testSent: 'टेस्ट टिकट प्रिंट हुआ',
  testFailed: 'टेस्ट टिकट प्रिंट नहीं हुआ। प्रिंटर देखें।',
  change: 'बदलें',
  stop: 'रोकें',
  start: 'शुरू करें',
  off: {
    hint: 'मालिक या मैनेजर इन्हें एडमिन पैनल में Settings → Kitchen tickets से चालू करते हैं।',
    settings: 'सेटिंग खोलें',
  },
  lists: {
    waiting: 'प्रिंट होने बाक़ी',
    noneWaiting: 'कोई टिकट बाक़ी नहीं',
    isWaiting: 'बाक़ी है',
    isPrinting: 'प्रिंट हो रहा है',
    older: 'पुराने टिकट',
    olderHint:
      'ये 15 मिनट से ज़्यादा रुके रहे, इसलिए अपने-आप प्रिंट नहीं होंगे। क्या किचन को ये अब भी चाहिए?',
    printAll: 'सब प्रिंट करें',
    clear: 'हटाएँ',
    cleared: (count) => (count === 1 ? '1 टिकट हटाया गया' : `${count} टिकट हटाए गए`),
    printAfterAll: 'फिर भी प्रिंट करें',
    printed: 'पिछले प्रिंट हुए टिकट',
    nonePrinted: 'पिछले 12 घंटे में कुछ प्रिंट नहीं हुआ',
    reprint: 'दोबारा',
    printAgain: 'फिर से प्रिंट करें',
    notNeeded: 'इस टिकट की अब ज़रूरत नहीं है, इसलिए यह फिर से प्रिंट नहीं होगा।',
  },
  setup: {
    intro: 'इस डिवाइस को बस एक बार सेट करें। फिर हर नया टिकट अपने-आप प्रिंट होगा।',
    paused: 'जब तक आप यह बदल रहे हैं, यहाँ कुछ प्रिंट नहीं होगा।',
    step: (step, of) => `स्टेप ${step} / ${of}`,
    back: 'पीछे',
    next: 'आगे',
    cancel: 'रहने दें',
    impossible: {
      title: 'इस ब्राउज़र से टिकट प्रिंट नहीं हो सकते',
      hint: 'यह पेज Windows PC पर Chrome में खोलें, या Android फ़ोन या टैबलेट पर अपडेट किए हुए Chrome में।',
    },
    stations: {
      title: 'यहाँ किन स्टेशनों के टिकट प्रिंट हों?',
      hint: 'पूरे किचन का एक ही प्रिंटर है? तो सब पर टिक रहने दें। हर स्टेशन के लिए एक ही डिवाइस रखें।',
      none: 'कम से कम एक स्टेशन पर टिक करें।',
    },
    connection: {
      title: 'प्रिंटर कैसे जुड़ा है?',
      system: { title: 'इस कंप्यूटर में लगा प्रिंटर', hint: 'USB केबल या नेटवर्क से' },
      serial: { title: 'ब्लूटूथ प्रिंटर', hint: 'बिना केबल, इस डिवाइस से पेयर किया हुआ' },
      needsPc: 'USB या नेटवर्क वाले प्रिंटर के लिए यह पेज Windows PC पर Chrome में खोलें।',
    },
    shortcut: {
      title: 'इस कंप्यूटर पर शॉर्टकट बनाएँ',
      hint: 'Chrome इसी शॉर्टकट से खोलने पर बिना पूछे प्रिंट करता है।',
      makeDefault:
        'किचन के प्रिंटर को डिफ़ॉल्ट प्रिंटर बनाएँ: Windows Settings → Bluetooth & devices → Printers & scanners.',
      create: 'डेस्कटॉप की खाली जगह पर राइट-क्लिक करें और New → Shortcut चुनें।',
      paste: 'यह लाइन कॉपी करें और बॉक्स में पेस्ट करें।',
      name: 'Next दबाएँ, नाम में Kitchen printer लिखें और Finish दबाएँ।',
      startup:
        'कंप्यूटर चालू होने पर यह अपने-आप खुले, बिजली जाने के बाद भी, इसके लिए: Windows + R दबाएँ, shell:startup लिखें, Enter दबाएँ और शॉर्टकट को उस फ़ोल्डर में कॉपी करें।',
      open: 'शॉर्टकट खोलें, एक बार लॉग इन करें और बाक़ी सेटिंग नई विंडो में पूरी करें। फिर यह विंडो बंद कर दें।',
      line: 'शॉर्टकट की लाइन',
      copy: 'कॉपी करें',
      copied: 'कॉपी हो गया',
      copyFailed: 'कॉपी नहीं हो पाया। लाइन को चुनकर ख़ुद कॉपी करें।',
      here: 'इसी विंडो में आगे बढ़ें',
      hereHint: 'Chrome इस विंडो में भी बिना पूछे प्रिंट करता है? तो यहीं आगे बढ़ें।',
    },
    twoPrinters: {
      title: 'इस कंप्यूटर में दो प्रिंटर हैं?',
      hint: 'टिकट डिफ़ॉल्ट प्रिंटर पर जाते हैं। दूसरे प्रिंटर पर भेजने के लिए एक बार यह करें:',
      close: 'Kitchen printer वाली विंडो बंद करें।',
      run: 'Windows + R दबाएँ, यह लाइन पेस्ट करें और Enter दबाएँ।',
      line: 'दूसरा प्रिंटर चुनने की लाइन',
      choose: 'टेस्ट टिकट प्रिंट करें। प्रिंट विंडो में किचन का प्रिंटर चुनें और Print दबाएँ।',
      reopen: 'वह विंडो बंद करें और शॉर्टकट फिर से खोलें। प्रिंटर याद रहेगा।',
    },
    bluetooth: {
      title: 'ब्लूटूथ प्रिंटर चुनें',
      turnOn: 'प्रिंटर चालू करें।',
      pair: 'उसे इस डिवाइस की ब्लूटूथ सेटिंग में पेयर करें। PIN माँगे, तो 0000 या 1234 डालकर देखें।',
      pick: 'बटन दबाएँ और लिस्ट में से प्रिंटर चुनें।',
      choose: 'प्रिंटर चुनें',
      chosen: 'प्रिंटर चुन लिया गया है।',
      chooseAnother: 'दूसरा प्रिंटर चुनें',
      noneChosen:
        'कोई प्रिंटर नहीं चुना गया। लिस्ट में नहीं दिख रहा? तो पहले ब्लूटूथ सेटिंग में पेयर करें।',
    },
    test: {
      title: 'टेस्ट टिकट प्रिंट करें',
      paper: 'पेपर कितना चौड़ा है?',
      widths: { '80mm': '80 mm (चौड़ा)', '58mm': '58 mm (पतला)' },
      print: 'टेस्ट टिकट प्रिंट करें',
      printing: 'प्रिंट हो रहा है…',
      again: 'एक और टेस्ट टिकट प्रिंट करें',
      skip: 'बिना टेस्ट शुरू करें',
      question: 'क्या यह अपने-आप प्रिंट हुआ?',
      yes: 'हाँ',
      no: 'नहीं',
      works: 'सब ठीक है। “शुरू करें” दबाएँ और इस डिवाइस पर यह पेज खुला छोड़ दें।',
      failed: 'प्रिंट नहीं हुआ',
      help: 'तो यह देखें',
      askedFirst:
        'पहले प्रिंट विंडो खुली? यानी Chrome शॉर्टकट से नहीं खुला है। यह विंडो बंद करें और शॉर्टकट खोलें।',
      shortcutSteps: 'शॉर्टकट का तरीक़ा देखें',
      nothing:
        'कुछ नहीं निकला? देखें कि प्रिंटर चालू है, उसमें पेपर है, और Windows में वही डिफ़ॉल्ट प्रिंटर है।',
      bluetooth: 'देखें कि प्रिंटर चालू है, उसमें पेपर है और वह इस डिवाइस के पास है।',
      cutOff: 'किनारे पर शब्द कट रहे हैं? तो दूसरी चौड़ाई चुनें।',
    },
  },
};

export const PRINTER_STRINGS: Record<Lang, PrinterStrings> = { en, hi };
