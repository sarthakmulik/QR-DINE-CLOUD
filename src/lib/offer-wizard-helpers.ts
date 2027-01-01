export const CUSTOMER_NAME_TOKEN = "[Customer Name]";

export interface OfferExamplePreset {
  id: "festival" | "weekend" | "new_dish";
  label: string;
  tagline: string;
  title: string;
  messageText: string;
  discountText: string;
  couponCode: string;
  defaultDaysValid: number;
}

export const OFFER_EXAMPLE_PRESETS: OfferExamplePreset[] = [
  {
    id: "festival",
    label: "Festival Special",
    tagline: "Seasonal celebration",
    title: "Festive Feast Special",
    messageText:
      "Celebrate this festive season with your family over freshly prepared specials and desserts at our restaurant!",
    discountText: "20% OFF",
    couponCode: "FESTIVE20",
    defaultDaysValid: 7,
  },
  {
    id: "weekend",
    label: "Weekend Offer",
    tagline: "Bring diners Sat–Sun",
    title: "Weekend Family Treat",
    messageText:
      "Drop by this weekend with [Customer Name] and friends for sizzling starters, biryanis, and warm hospitality!",
    discountText: "15% OFF",
    couponCode: "WEEKEND15",
    defaultDaysValid: 5,
  },
  {
    id: "new_dish",
    label: "New Dish Launch",
    tagline: "Spotlight a new menu item",
    title: "Try Our New Chef Special",
    messageText:
      "We just added handcrafted signature dishes to our menu and saved a welcome treat for your next visit!",
    discountText: "Free Dessert",
    couponCode: "",
    defaultDaysValid: 10,
  },
];

/**
 * Converts visible `[Customer Name]` tokens into WhatsApp's `{{1}}` placeholder
 * before calling the existing backend template API.
 */
export function toBackendOfferMessage(uiText: string): string {
  return String(uiText || "")
    .replace(/\[\s*customer\s*name\s*\]/gi, "{{1}}")
    .trim();
}

/**
 * Converts WhatsApp `{{1}}` placeholders back into plain `[Customer Name]`
 * so non-technical owners never see `{{1}}`.
 */
export function toDisplayOfferMessage(rawText: string): string {
  return String(rawText || "").replace(/\{\{\s*1\s*\}\}/g, CUSTOMER_NAME_TOKEN);
}

/**
 * Maps server error strings into plain, non-technical copy without exposing
 * terms like `WABA`, `Meta Header`, or `{{1}}`.
 */
export function sanitizeOfferCopyForOwner(text: string | null | undefined): string {
  if (!text) return "";
  return String(text)
    .replace(/\{\{\s*1\s*\}\}/g, CUSTOMER_NAME_TOKEN)
    .replace(/\{\{\s*\d+\s*\}\}/g, CUSTOMER_NAME_TOKEN)
    .replace(/Title \(Meta Header\)/gi, "Offer Headline")
    .replace(/\bMeta Header\b/gi, "Offer Headline")
    .replace(/\bWABA\b/gi, "WhatsApp Business account")
    .replace(/\bMeta\b/g, "WhatsApp")
    .replace(/\bqrdine_promo_offer_v1\b/gi, "quick offer");
}

export function formatReadableIstDate(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate || "—";
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });
}

export function getOfferDraftWarning(messageText: string): string | null {
  const trimmed = messageText.trim();
  if (!trimmed) return null;

  if (/(?:https?:\/\/|www\.)\S+/i.test(trimmed)) {
    return "Please remove website links from the message. A one-tap Unsubscribe button is added automatically.";
  }

  if (/\{|\}/.test(trimmed)) {
    return `Please avoid curly braces. Use the "Insert customer name" button if you want to include the guest's name.`;
  }

  const backend = toBackendOfferMessage(trimmed);
  if (/^\{\{1\}\}/.test(backend) || /\{\{1\}\}[.!?,:;\s]*$/.test(backend)) {
    return `Put at least one word before and after ${CUSTOMER_NAME_TOKEN} (for example: "Hi ${CUSTOMER_NAME_TOKEN}, come enjoy..."), or remove it and we'll greet guests automatically.`;
  }

  const staticWords = backend
    .replace(/\{\{\d+\}\}/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => /[A-Za-z0-9]/.test(w));

  if (staticWords.length < 5) {
    return "Write at least 5 words so WhatsApp approval does not reject it as too short.";
  }

  return null;
}

export function renderPhonePreviewBody(input: {
  hotelName: string;
  messageText: string;
  discountText: string;
  couponCode?: string | null;
  validUntil: string;
  sampleGuestName?: string;
}): string {
  const guest = input.sampleGuestName?.trim() || "Asha";
  const hotel = input.hotelName?.trim() || "Your Restaurant";
  const backendText = toBackendOfferMessage(input.messageText);
  const hasToken = /\{\{1\}\}/.test(backendText);
  const renderedMessage = (backendText || "Come enjoy freshly prepared specials with your family tonight!")
    .replace(/\{\{1\}\}/g, guest);
  const expiry = input.validUntil ? formatReadableIstDate(input.validUntil) : "31 Jan 2027";
  const discount = input.discountText?.trim() || "20% OFF";
  const couponSuffix = input.couponCode?.trim() ? ` using code ${input.couponCode.trim().toUpperCase()}` : "";

  if (hasToken) {
    return `Special offer from ${hotel}: ${renderedMessage}\n\nOffer: ${discount}${couponSuffix}. Valid until ${expiry}.`;
  }
  return `Hi ${guest}, ${hotel} has an offer for you: ${renderedMessage}\n\nOffer: ${discount}${couponSuffix}. Valid until ${expiry}.`;
}

export function getFriendlyTemplateStatus(status: string): {
  label: string;
  toneClass: string;
} {
  switch (status) {
    case "APPROVED":
      return {
        label: "Approved & Ready",
        toneClass: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
      };
    case "REJECTED":
      return {
        label: "Needs Changes",
        toneClass: "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300",
      };
    case "ERROR":
      return {
        label: "Could Not Submit",
        toneClass: "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300",
      };
    default:
      return {
        label: "Waiting for Approval",
        toneClass: "bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
      };
  }
}

export function getDefaultFutureDateIst(daysAhead = 7): string {
  const istNow = new Date(Date.now() + 5.5 * 3600_000 + daysAhead * 86400_000);
  return istNow.toISOString().slice(0, 10);
}
