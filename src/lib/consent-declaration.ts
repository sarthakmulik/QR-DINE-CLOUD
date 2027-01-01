export const IMPORT_CONSENT_DECLARATION_VERSION = "v1_2027_01";

export function buildImportConsentDeclaration(hotelName: string): string {
  const safeName = String(hotelName || "this restaurant").trim() || "this restaurant";
  return `I confirm that every contact with a consent date in this import explicitly agreed to receive promotional WhatsApp offers from ${safeName}, that I hold verifiable consent records, and that this list was not purchased or collected solely from billing receipts.`;
}
