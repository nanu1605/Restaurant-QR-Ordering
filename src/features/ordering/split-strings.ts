import type { Lang } from './strings';
import type { ShareState } from './types';

/**
 * The words of a split bill, in English and Hindi (docs/DECISIONS.md P11-23): the card above a
 * guest's bill, and the list behind the bill's own link. Apart from strings.ts, which every guest's
 * phone downloads, because they load with the card, only once there is a bill to split.
 */
const en = {
  /** The quiet button above a bill that isn't split. */
  start: 'Split the bill',
  yourShare: 'Your share',
  share: (number: number) => `Share ${number}`,
  /** For a phone without a share of its own, and behind the bill's link. */
  allShares: 'How the bill is split',
  how: 'How to split',
  byDishes: 'By dishes',
  equally: 'Equally',
  people: (count: number) => `${count} ${count === 1 ? 'person' : 'people'}`,
  fewer: 'One person less',
  more: 'One person more',
  stop: 'Don’t split',
  /** On a dish this phone ordered, then the dish for screen readers. */
  shareDish: 'Share?',
  shareDishFor: (dish: string) => `${dish}, with everyone`,
  sharedByAll: 'Shared by all',
  takeBack: 'Take back',
  partOfShared: 'Part of shared dishes',
  rest: 'Tax, discount and charges',
  moved: 'From a share moved to the others',
  upiId: 'UPI ID',
  amount: 'Amount',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Couldn’t copy. Press and hold the text to copy it.',
  payByUpi: 'Pay this amount to the UPI ID in any UPI app, or pay at the counter.',
  payAtCounter: 'Pay your share at the counter or to your server.',
  /** With the amount, so a guest who typed it from memory sees what they are saying. */
  paid: (amount: string) => `I’ve paid ${amount}`,
  /** In place of that button, once the share isn't what the guest copied any more. */
  changedSinceCopy: (then: string, now: string) =>
    `When you copied, your share was ${then}. It’s ${now} now. If you’ve paid already, please ask the staff. If not, copy the new amount.`,
  claimed: 'You said you’ve paid. The staff will confirm it here.',
  claimedOther: (paid: string, now: string) =>
    `You said you paid ${paid}. Your share is ${now} now: please ask the staff.`,
  received: 'The staff have received your share. Thank you!',
  billPaid: 'The whole bill is paid. Thank you!',
  nothing: 'You have nothing to pay.',
  closed: 'The split can’t be changed here any more. Ask the staff if something isn’t right.',
  noShare: 'This phone has no share of its own. Ask the staff if that isn’t right.',
  state: {
    unpaid: 'Not paid yet',
    claimed: 'Waiting for staff to confirm',
    received: 'Paid',
  } satisfies Record<ShareState, string>,
  /** Read out when the split changes while the guest watches. */
  nowYouPay: (amount: string) => `Your share is ${amount} now.`,
  errors: {
    NOT_FOUND: 'This bill isn’t here any more. Refresh the page.',
    BILL_ALREADY_PAID: 'This bill is paid already.',
    SPLIT_CLOSED:
      'The split can’t be changed any more: someone has paid, or the staff printed the shares. Please ask the staff.',
    SPLIT_CHANGED: 'Your share has just changed. Check the new amount and try again.',
    SHARE_RECEIVED: 'The staff have received this share already.',
    NOT_YOUR_ITEM: 'Only the phone that ordered this dish can share it.',
    INVALID_INPUT: 'That didn’t work. Refresh the page and try again.',
    FEATURE_NOT_IN_PLAN: 'This bill can’t be split here. Please ask the staff.',
  },
};

const hi: typeof en = {
  start: 'बिल बाँटें',
  yourShare: 'आपका हिस्सा',
  share: (number) => `हिस्सा ${number}`,
  allShares: 'बिल कैसे बँटा है',
  how: 'बिल कैसे बाँटना है',
  byDishes: 'डिश के हिसाब से',
  equally: 'बराबर-बराबर',
  people: (count) => `${count} ${count === 1 ? 'व्यक्ति' : 'लोग'}`,
  fewer: 'एक व्यक्ति कम',
  more: 'एक व्यक्ति और',
  stop: 'बिल न बाँटें',
  shareDish: 'साझा करें?',
  shareDishFor: (dish) => `${dish}, सबके साथ`,
  sharedByAll: 'सबमें साझा',
  takeBack: 'वापस लें',
  partOfShared: 'साझा डिश में आपका हिस्सा',
  rest: 'टैक्स, डिस्काउंट और शुल्क',
  moved: 'दूसरों में बाँटे गए हिस्से से',
  upiId: 'UPI ID',
  amount: 'रकम',
  copy: 'कॉपी करें',
  copied: 'कॉपी हो गया',
  copyFailed: 'कॉपी नहीं हो पाया। कॉपी करने के लिए टेक्स्ट को दबाकर रखें।',
  payByUpi: 'यह रकम किसी भी UPI ऐप से इस UPI ID पर भेजें, या काउंटर पर भुगतान करें।',
  payAtCounter: 'अपने हिस्से का भुगतान काउंटर पर या अपने वेटर को करें।',
  paid: (amount) => `मैंने ${amount} का भुगतान कर दिया`,
  changedSinceCopy: (then, now) =>
    `कॉपी करते समय आपका हिस्सा ${then} था, अब ${now} है। भुगतान कर दिया है, तो कृपया स्टाफ़ से पूछें। अभी नहीं किया, तो नई रकम कॉपी करें।`,
  claimed: 'आपने बताया है कि भुगतान हो गया। स्टाफ़ जाँचकर यहीं पुष्टि करेगा।',
  claimedOther: (paid, now) =>
    `आपने ${paid} का भुगतान बताया था। अब आपका हिस्सा ${now} है: कृपया स्टाफ़ से पूछें।`,
  received: 'स्टाफ़ को आपका हिस्सा मिल गया। धन्यवाद!',
  billPaid: 'पूरे बिल का भुगतान हो गया है। धन्यवाद!',
  nothing: 'आपको कुछ नहीं देना है।',
  closed: 'अब यहाँ बँटवारा बदला नहीं जा सकता। कुछ ग़लत लगे तो स्टाफ़ से पूछें।',
  noShare: 'इस फ़ोन का अपना कोई हिस्सा नहीं है। कुछ ग़लत लगे तो स्टाफ़ से पूछें।',
  state: {
    unpaid: 'भुगतान बाक़ी',
    claimed: 'स्टाफ़ की पुष्टि बाक़ी',
    received: 'भुगतान हो गया',
  },
  nowYouPay: (amount) => `अब आपका हिस्सा ${amount} है।`,
  errors: {
    NOT_FOUND: 'यह बिल अब यहाँ नहीं है। पेज रीफ़्रेश करें।',
    BILL_ALREADY_PAID: 'इस बिल का भुगतान पहले ही हो चुका है।',
    SPLIT_CLOSED:
      'अब बँटवारा बदला नहीं जा सकता: किसी ने भुगतान कर दिया है, या स्टाफ़ ने हिस्से प्रिंट कर दिए हैं। कृपया स्टाफ़ से पूछें।',
    SPLIT_CHANGED: 'आपका हिस्सा अभी-अभी बदला है। नई रकम देखकर फिर से कोशिश करें।',
    SHARE_RECEIVED: 'स्टाफ़ को यह हिस्सा पहले ही मिल चुका है।',
    NOT_YOUR_ITEM: 'इस डिश को सिर्फ़ वही फ़ोन साझा कर सकता है जिससे इसे ऑर्डर किया गया था।',
    INVALID_INPUT: 'यह नहीं हो पाया। पेज रीफ़्रेश करके फिर से कोशिश करें।',
    FEATURE_NOT_IN_PLAN: 'यह बिल यहाँ नहीं बाँटा जा सकता। कृपया स्टाफ़ से पूछें।',
  },
};

export const SPLIT_STRINGS: Record<Lang, typeof en> = { en, hi };
export type SplitStrings = typeof en;
