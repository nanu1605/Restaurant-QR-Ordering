import { formatINR } from './money';

/**
 * Maps error codes raised by database functions (spec §9.3: errcode P0001 with a
 * CODE message, context in DETAIL) to messages that say what happened and what
 * to do next (spec §13). Customers get their own wording, in their language
 * (src/features/ordering/strings.ts).
 */

export type DbErrorLike = {
  code?: string;
  message: string;
  details?: string | null;
};

type Message = string | ((detail: string) => string);

function tableList(labels: string): string {
  const names = labels
    .split(',')
    .map((label) => label.trim())
    .filter(Boolean);
  return names.length === 1 ? `Table ${names[0]}` : `Tables ${names.join(', ')}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A day a DETAIL gives as YYYY-MM-DD, as the screens print one: 17 Dec 2026. Else as given. */
function dayText(day: string): string {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(day);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  return match && month ? `${Number(match[3])} ${month} ${match[1]}` : day;
}

/**
 * Why a signed PDF was refused (SIGNED_PDF_INVALID's DETAIL: src/features/invoices/signing.ts
 * SIGNED_PDF_PROBLEMS, the database's private.signed_pdf_problem).
 */
export const SIGNED_PDF_MESSAGES: Record<string, string> = {
  too_large:
    'A signed PDF is at most 1.5 MB. Upload the file the signing tool saved from the batch.',
  not_pdf: 'This file isn’t a PDF. Upload the signed PDF the signing tool saved.',
  not_appended:
    'This file isn’t the batch’s PDF with a signature added after it. Sign the file from the batch in append mode (an incremental update), without opening and saving it first.',
  no_signature: 'No signature was found in this file. Sign it, then upload the signed file.',
  byte_range:
    'The signature in this file isn’t laid out as a PDF signature should be. Sign the batch’s file again.',
  not_to_end:
    'Something was added after the signature (such as LTV data saved as a later revision), or the file is cut short. Sign the batch’s file again, adding nothing after signing.',
  contents:
    'The signature in this file is empty, a placeholder or out of place. Sign the batch’s file again.',
  not_incremental:
    'The signature wasn’t appended to the batch’s file as one update. Sign it again in append mode, in one step.',
  changes_document:
    'This file changes the document itself, not only adding a signature: its page, what the page shows, or a stamp, comment or other mark added to it. Sign the batch’s file again with the signing tool alone, adding nothing else.',
  signature_box:
    'The visible signature isn’t in the signature box (bottom right, above “Authorised signatory”). Sign the batch’s file again with the signature placed in that box.',
};

function signedPdfMessage(problem: string): string {
  return Object.hasOwn(SIGNED_PDF_MESSAGES, problem)
    ? SIGNED_PDF_MESSAGES[problem]!
    : 'This signed PDF can’t be used. Sign the batch’s file again.';
}

/**
 * Why a signature image was refused (SIGNATURE_IMAGE_INVALID's DETAIL:
 * src/features/invoices/signature-image.ts SIGNATURE_IMAGE_PROBLEMS, the database's
 * public.platform_upload_invoice_signature).
 */
export const SIGNATURE_IMAGE_MESSAGES: Record<string, string> = {
  too_large:
    'A signature image is at most 300 KB. Crop it close to the signature, or save it smaller, then upload it again.',
  not_png:
    'This file isn’t a PNG image. Save the signature as a PNG (a .png file), then upload that.',
  damaged:
    'This PNG is damaged or cut short. Save the signature as a PNG again, then upload the new file.',
  too_small:
    'This image is too small: it must be at least 200 pixels wide and 50 pixels high. Scan or photograph the signature at a higher resolution.',
  too_big:
    'This image is too big: it may be at most 3,000 pixels wide and 1,500 pixels high. Crop it close to the signature, or save it smaller.',
  unreadable:
    'This PNG can’t be drawn into an invoice’s PDF (an animated PNG, say). Open it in an image editor, save it again as a plain PNG, and upload that.',
};

function signatureImageMessage(problem: string): string {
  return Object.hasOwn(SIGNATURE_IMAGE_MESSAGES, problem)
    ? SIGNATURE_IMAGE_MESSAGES[problem]!
    : 'This image can’t be used. Save the signature as a PNG again, then upload it.';
}

const MESSAGES: Record<string, Message> = {
  FORBIDDEN: "You don't have permission to do that.",
  NOT_FOUND: 'That no longer exists. Refresh the page and try again.',
  INVALID_INPUT: 'Some details are not valid. Check them and try again.',
  RESTAURANT_READ_ONLY:
    'Changes are paused while the subscription is inactive. Service actions still work.',
  PLAN_NOT_FOUND: 'Your restaurant has no plan yet. Contact support.',
  PLAN_LIMIT_TABLES: (max) =>
    `Your plan allows up to ${max} tables. Upgrade to Growth for unlimited tables.`,
  PLAN_LIMIT_STAFF: (max) =>
    `Your plan allows up to ${max} staff logins. Upgrade for more, or deactivate one first.`,
  FEATURE_NOT_IN_PLAN: "This feature isn't included in your plan.",

  // Menu import (spec §20A)
  IMPORT_LIMIT_REACHED:
    'Five photo imports a day is the limit. Try again tomorrow, or import a CSV file.',
  IMPORT_NOT_OPEN: 'This import is already finished. Open the menu to see it.',
  IMPORT_TOO_LARGE: 'An import can add at most 500 dishes. Skip some rows or split the menu.',
  FOOD_TYPE_UNCONFIRMED: 'Confirm that you checked the veg and non-veg marks first.',
  PAGE_ALREADY_READ: 'This page has been read already.',
  VARIANTS_DIFFER: 'The options do not match the ones on the menu.',

  // Super-admin (spec §13.4)
  MFA_REQUIRED: 'Enter the code from your authenticator app first.',
  RESTAURANT_NOT_FOUND: 'That restaurant no longer exists.',
  SUBSCRIPTION_NOT_FOUND: 'This restaurant has no subscription yet.',
  NOT_TRIALING: 'Only a trial can be extended. Record a payment instead.',
  PLAN_INACTIVE: 'That plan is switched off. Choose an active plan.',
  INVALID_PERIOD: 'Check the period: the last day is on or after the first, within 3 years.',
  MEMBER_NOT_FOUND: 'That owner login no longer exists.',
  SLUG_TAKEN: 'That restaurant code is taken. Choose another.',
  NOTE_LOCKED: 'Only its author can edit a note, within 15 minutes of writing it.',
  TAG_EXISTS: 'There is a tag with that name already. Choose it from the list.',
  ADMIN_NOT_FOUND: 'That person is no longer on the MenuMesh team.',
  // Team and roles (docs/DECISIONS.md SA-70+).
  EMAIL_TAKEN: 'That email already has a MenuMesh login. Use another address.',
  TEAM_MEMBER_NOT_FOUND: 'That person isn’t on the team, or has already joined.',
  LAST_ADMIN: 'Make someone else an Admin first: the team needs one.',
  TEAM_SELF: 'You can’t turn yourself off. Ask another Admin.',
  INVITE_INVALID: 'This invite has expired or was already used. Ask an Admin for a new link.',
  // Offers and deals (docs/DECISIONS.md SA-77+).
  OFFER_NOT_FOUND: 'That offer code isn’t right. Check it and try again.',
  OFFER_EXPIRED: 'That offer has ended.',
  OFFER_NOT_FOR_PLAN: 'That offer isn’t for this plan or billing cycle.',
  OFFER_NEW_ONLY: 'That offer is for restaurants that haven’t paid yet.',
  OFFER_USED_UP: 'That offer has been used up.',
  OFFER_ALREADY_USED: 'This restaurant has already used that offer.',
  OFFER_CODE_TAKEN: 'An offer already uses that code. Choose another.',
  DEAL_SET_BY_TEAM: 'MenuMesh has already set your price, so a code can’t be used.',
  DEAL_NOT_FOUND: 'This restaurant has no special price to end.',
  DEAL_IN_AUTOPAY:
    'Its autopay charges this price. Cancel autopay first (Actions), then change the price.',
  OVERRIDE_NOT_FOUND: 'That override was already removed. Refresh the page.',
  // Announcements (docs/DECISIONS.md SA-82+).
  ANNOUNCEMENT_ENDED: 'That announcement has ended. Make a new one instead.',
  INVALID_SLUG: 'Restaurant codes are 3–32 lowercase letters, numbers or hyphens.',

  // Support sessions (docs/DECISIONS.md SA-46 to SA-52)
  SUPPORT_REFUSED: "MenuMesh support can't do this. Ask the restaurant owner.",
  SUPPORT_ACCESS_OPEN: 'Support access is already allowed. End it first to choose another time.',
  NO_SUPPORT_ACCESS:
    "The restaurant hasn't allowed support access, or it has ended. The owner can allow it in Settings.",
  SUPPORT_ACCESS_IN_USE: "Someone else on the team is using this restaurant's support access.",
  SUPPORT_SESSION_OPEN: 'You already have a support session open. End it first.',
  SUPPORT_HAS_MEMBERSHIP:
    "This account also has a restaurant login, so it can't start a support session. Use a team-only account.",

  // Subscriptions (spec §14)
  RAZORPAY_MANAGED:
    'This restaurant pays by Razorpay autopay. Cancel autopay at period end first; the owner then subscribes to the new plan.',
  RAZORPAY_SUBSCRIPTION_LIVE: 'Autopay is already set up. Refresh the page to see it.',
  RAZORPAY_SUBSCRIPTION_CHANGED: 'Its autopay changed just now. Refresh the page and try again.',
  RESTAURANT_SUSPENDED: 'This restaurant is suspended. Contact support to restore it first.',
  RESTAURANT_CLOSED: 'This restaurant’s account is closed. Reopen it first.',
  RESTAURANT_NOT_CLOSED: 'This restaurant isn’t closed. Refresh the page.',
  AUTOPAY_CAN_CHARGE: 'Its autopay changed while closing. Close again to cancel it first.',
  CLOSE_CODE_MISMATCH: 'That isn’t this restaurant’s code. Type it as shown.',
  PERSONAL_DATA_REMOVED: 'Its personal data has been removed, so this can’t be done.',
  EXPORT_TOO_SOON: 'A download was prepared in the last hour. Use that one, or try again later.',
  WEBHOOK_NOT_FAILED: 'This event has already been processed. Refresh the page.',

  // GST invoices: billing details, the supplier and signing (docs/DECISIONS.md SA-101 to SA-108)
  GSTIN_INVALID: 'That GSTIN isn’t valid. Check it against the GST registration certificate.',
  GSTIN_STATE_MISMATCH: 'Choose the GSTIN’s state: its first two digits are the state code.',
  SEZ_NEEDS_GSTIN: 'An SEZ unit or developer has a GSTIN of its own. Enter it.',
  SIGNING_MODE_UNAVAILABLE: (mode) =>
    mode === 'none'
      ? 'Unsigned invoices are for local testing only. Keep the daily PC batches.'
      : 'No signing service is set up yet. Keep the daily PC batches.',
  // The director's signature image (docs/DECISIONS.md SA-113)
  SIGNATURE_IMAGE_MISSING:
    'Upload the director’s signature image first: documents signed with it are drawn with it.',
  SIGNATURE_IMAGE_INVALID: signatureImageMessage,
  PAYMENT_ALREADY_RECORDED: 'This payment is recorded already. Refresh the page to see it.',
  RECEIVED_BEFORE_TAX_INVOICES: (day) =>
    `Money received before ${day ? dayText(day) : 'GST invoices began'} was invoiced by hand (the MMH series). Record it as invoiced by hand.`,
  SERIES_FULL: (series) =>
    `The ${series || 'year’s'} series has used all 99,999 numbers. Contact the developer to add a series.`,
  // Refunds and credit notes (docs/DECISIONS.md SA-110)
  REFUND_EXCEEDS_PAYMENT: (left) =>
    !/^\d+$/.test(left)
      ? 'That’s more than is left of this payment to refund.'
      : Number(left) > 0
        ? `Only ${formatINR(Number(left))} of this payment is left to refund.`
        : 'This payment has been refunded in full already.',
  REFUND_IN_RAZORPAY:
    'This payment came through Razorpay: refund it in the Razorpay Dashboard. The refund and its credit note are recorded when Razorpay reports it.',
  INVOICE_REPLACED: 'This invoice has been corrected and reissued. Use the newer invoice.',
  INVOICE_ALREADY_CREDITED: 'This invoice already has a credit note, so it can’t be reissued.',
  INVOICE_FULLY_CREDITED: 'This invoice has been credited in full already.',
  CREDIT_NOTE_TIME_LIMIT: (day) =>
    `Credit notes against this invoice could be issued until ${day ? dayText(day) : '30 November after its financial year'}. Ask the CA how to adjust it.`,
  REISSUE_YEAR_CLOSED: (year) =>
    `This invoice is from ${year ? `financial year ${year}` : 'a financial year'}, which has ended, so it can’t be reissued here. Ask the CA how to correct it.`,
  BILLING_DETAILS_REQUIRED:
    'Add the restaurant’s billing details first: the new invoice is made out to them.',
  // Record from Razorpay (docs/DECISIONS.md SA-111); PAYMENT_ALREADY_RECORDED is above.
  RAZORPAY_PAYMENT_NOT_CAPTURED: (status) =>
    `Razorpay shows this payment as ${status || 'not captured'}: no money was taken, so there is nothing to record.`,
  RAZORPAY_PAYMENT_NOT_OURS:
    'This payment names no MenuMesh restaurant, so it isn’t recorded here. Check the payment ID.',
  RAZORPAY_RECOVERY_FAILED: (code) =>
    `It couldn’t be recorded${code ? ` (${code})` : ''}. Nothing was saved: try again, or ask the developer.`,
  REFUND_ALREADY_RECORDED: 'This refund is recorded already. Refresh the page to see it.',
  REFUND_PAYMENT_NOT_RECORDED: (payment) =>
    `The payment this refunds${payment ? ` (${payment})` : ''} isn’t recorded in MenuMesh. Record it from Razorpay first, then the refund.`,
  RAZORPAY_REFUND_NOT_PROCESSED: (status) =>
    status === 'failed'
      ? 'Razorpay shows this refund as failed: no money went back, so there is nothing to record.'
      : `Razorpay shows this refund as ${status || 'not processed'}: record it once Razorpay has processed it.`,
  // Signing on the PC (docs/DECISIONS.md SA-108)
  SIGNED_PDF_NAME: (number) =>
    number
      ? `No invoice or credit note is numbered ${number}. Keep each file’s name as the batch gave it.`
      : 'This file’s name holds no document number, and it isn’t the signed PDF of a document waiting to be signed. Upload the files from the batch, named as the batch gave them (such as MM-2026-27-00001.pdf).',
  SIGNED_PDF_INVALID: signedPdfMessage,
  SIGNED_PDF_OTHER_DOCUMENT: (number) =>
    `This file is ${number || 'another document'}’s, not the one its name says. Keep each file’s name as the batch gave it.`,
  SIGNING_MODE_MISMATCH: (mode) =>
    mode === 'none'
      ? 'This document isn’t signed: its unsigned PDF is the one the restaurant receives.'
      : mode === 'image'
        ? 'This document is signed with the director’s signature image as its PDF is drawn: there is nothing to sign on the PC.'
        : mode === 'remote'
          ? 'This document is signed by the signing service, not on the PC.'
          : 'This document is signed on the PC: upload its signed PDF from the batch.',
  TAX_DOCUMENT_ALREADY_SIGNED: (number) =>
    `${number || 'This document'} is signed already, with another file, and that copy stays. Check which batch you are uploading.`,
  UNSIGNED_PDF_MISSING: (number) =>
    `The PDF of ${number || 'this document'} hasn’t been drawn yet. Download a batch, then sign the file from it.`,
  // Emailing invoices and credit notes (docs/DECISIONS.md SA-109)
  EMAIL_PENDING: (number) =>
    `The email of ${number || 'this document'} is on its way already: it is being sent, or will be within 5 minutes. Refresh the page then.`,
  EMAIL_NOT_QUEUED: (number) =>
    `${number || 'This document'} isn’t ready to email yet: it goes by itself once the copy the restaurant receives is ready (signed, for a document signed on the PC).`,
  NO_EMAIL_RECIPIENT: (number) =>
    `There’s no one to send ${number || 'it'} to: the restaurant has no active owner, and no email address or not a valid one. Add or correct its address first, or download the PDF and send it yourself.`,

  // Menu
  INVALID_CATEGORY_NAME: 'Enter a category name of up to 60 characters.',
  CATEGORY_NAME_TAKEN: (name) =>
    name ? `There is already a category called “${name}”.` : 'That category already exists.',
  CATEGORY_NOT_EMPTY: 'This category still has dishes. Choose where to move them first.',
  INVALID_ITEM_NAME: 'Enter a dish name of up to 80 characters.',
  INVALID_PRICE: 'Enter a price between ₹0 and ₹10,00,000.',
  INVALID_VARIANT_NAME: 'Give each option a name of up to 40 characters.',
  VARIANT_NAME_DUPLICATE: (name) => `Two options are called “${name}”. Give each its own name.`,
  ITEM_HAS_VARIANTS: 'This dish has options. Change the option prices instead.',
  INVALID_ADDON_GROUP_NAME: 'Enter a group name of up to 60 characters.',
  ADDON_GROUP_NAME_DUPLICATE: (name) =>
    name ? `There is already an add-on group called “${name}”.` : 'That group already exists.',
  INVALID_ADDON_NAME: 'Give each add-on a name of up to 40 characters.',
  ADDON_NAME_DUPLICATE: (name) => `Two add-ons are called “${name}”. Give each its own name.`,
  INVALID_IMAGE_PATH: 'The image could not be saved. Upload it again.',

  // Tables
  INVALID_TABLE_LABEL: 'Table names must be 1–30 characters.',
  TABLE_LABEL_DUPLICATE: 'The same table name appears twice.',
  TABLE_LABEL_TAKEN: (label) => `There is already a table called “${label}”.`,
  TABLE_HAS_OPEN_SESSION: 'This table has guests right now. Bill or close it first.',
  TABLE_BUSY: (label) =>
    label
      ? `Table ${label} has guests now. Choose another table.`
      : 'That table has guests now. Choose another table.',

  // Staff logins
  ROLE_NOT_ALLOWED: "You can't manage logins with that role.",
  CANNOT_CHANGE_SELF: "You can't change your own login here.",
  USERNAME_TAKEN: (username) => `The username “${username}” is already taken.`,
  INVALID_USERNAME: 'Usernames are 3–30 lowercase letters, numbers or underscores.',
  INVALID_DISPLAY_NAME: 'Enter a name of up to 80 characters.',
  USER_ALREADY_MEMBER: 'This account already belongs to a restaurant.',
  USER_NOT_FOUND: 'The login could not be created. Try again.',

  // Waiters
  INVALID_WAITER_NAME: "Enter the waiter's name (up to 80 characters).",
  INVALID_PHONE: 'Enter a 10-digit mobile number.',
  WAITER_CODE_TAKEN: (code) => `Employee code “${code}” belongs to another waiter.`,
  LOGIN_NOT_WAITER: 'Only active waiter logins can be linked.',
  LOGIN_ALREADY_LINKED: 'That login is already linked to another waiter.',
  WAITER_HAS_OPEN_TABLES: (labels) => `Reassign ${tableList(labels)} first.`,

  // Settings
  STATION_NAME_TAKEN: (name) =>
    `Two kitchen stations are called “${name}”. Give each its own name.`,
  UPI_VPA_REQUIRED: 'Enter your UPI ID to show a UPI QR on bills.',

  // Live orders (worker panel and admin Live orders)
  SESSION_NOT_OPEN: 'This order was billed or closed in the meantime. The board is up to date now.',
  ORDER_NOT_PENDING: 'Someone already approved or rejected this order.',
  ORDER_NOT_ACCEPTED:
    "This order can't be changed: it's waiting for approval, was rejected or was removed.",
  ORDER_NOT_ACTIVE: 'This order was already rejected or removed.',
  ITEM_NOT_ACTIVE: 'This dish was already cancelled or removed.',
  INVALID_STATUS_CHANGE: 'This dish has already moved on. The board is up to date now.',
  REQUIRES_MANAGER:
    'Ask a manager: only managers can remove served dishes or close a table that has orders.',
  REASON_REQUIRED: 'Choose or type a reason.',
  WAITER_BUSY: (labels) =>
    labels ? `This waiter is already handling ${tableList(labels)}.` : 'This waiter is busy.',
  WAITER_NOT_AVAILABLE: (name) => `${name || 'This waiter'} isn't on duty. Choose someone else.`,
  ORDERING_UNAVAILABLE:
    'New orders are paused while the subscription is inactive. Open tables can still be served.',
  ITEM_UNAVAILABLE: 'Some dishes are out of stock or no longer on the menu. We took them out.',
  TAKEAWAY_NOT_BILLED: 'Make the bill first, then hand the order over.',

  // Billing
  ORDERS_WAITING: 'Approve or reject the waiting order first.',
  NOTHING_TO_BILL: 'This order has nothing to bill. Close it without a bill instead.',
  WAITER_REQUIRED: 'Assign a waiter before generating the bill.',
  ALREADY_BILLED: 'This order was already billed.',
  BILL_CHANGED: 'The bill changed while you were checking it. Check the new total and try again.',
  BILL_VOID: 'This bill was voided.',
  BILL_ALREADY_PAID: 'A payment was already recorded for this bill.',
  PAYMENT_MISMATCH: (total) =>
    /^\d+$/.test(total)
      ? `Payments must add up to ${formatINR(Number(total))}.`
      : 'Payments must add up to the bill total.',
  // A bill paid in shares (docs/DECISIONS.md P11-23)
  SPLIT_LOCKED:
    'A share was received, so the dishes stay as they are. Divide the rest equally, or undo that payment first.',
  SPLIT_CLOSED: 'Guests can no longer change how this bill is split.',
  SPLIT_CHANGED: 'The shares changed just now. Check the new amounts and try again.',
  SHARE_RECEIVED: 'This share was already received.',
  NO_OTHER_SHARE: 'No other share is left to take it. Receive it, or divide what is due.',
  PAYMENT_UNDONE: 'This payment was already undone.',
  SPLIT_PAID: 'The whole bill is paid now. To correct a payment, void the bill.',
  REOPEN_NOT_ALLOWED: (why) =>
    why === 'table_busy'
      ? "New guests have opened this table, so it can't be reopened. Void the bill without reopening."
      : why === 'table_inactive'
        ? "This table is switched off, so it can't be reopened. Void the bill without reopening."
        : 'The time to reopen it has passed. Void the bill without reopening.',
};

export const GENERIC_ERROR = 'Something went wrong. Try again.';

/** The CODE of a business-rule error, or null for anything else. */
export function dbErrorCode(error: DbErrorLike): string | null {
  if (error.code === 'P0001') return error.message;
  if (error.code === '42501') return 'FORBIDDEN';
  return null;
}

/** Human message for a database error, or null if the error is unexpected. */
export function dbErrorMessage(error: DbErrorLike): string | null {
  const code = dbErrorCode(error);
  if (!code) return null;
  const message = MESSAGES[code];
  if (message === undefined) return null;
  return typeof message === 'function' ? message(error.details?.trim() ?? '') : message;
}

/**
 * The words for a refusal a screen can see coming (a button it disables, a form it doesn't open),
 * the same as the database's when it refuses: one wording for both.
 */
export function refusalMessage(code: string, detail = ''): string {
  return dbErrorMessage({ code: 'P0001', message: code, details: detail }) ?? GENERIC_ERROR;
}
