/** KSA standard VAT rate. The only rate a ZATCA invoice line is issued at in
 *  this version (every line is category `S`; design spec §4.5). */
export const SAUDI_STANDARD_VAT_RATE = 15;

/**
 * What a Saudi tenant is told on the tax settings page when its VAT settings
 * cannot produce a ZATCA tax invoice — or `null` when there is nothing to say.
 *
 * Not a hard block: the settings stay the owner's to choose (and the page is
 * shared with Egyptian tenants, for whom this is always `null`). But a sale
 * made with VAT off cannot be invoiced at all, and that should be said HERE,
 * where the switch is, rather than discovered later on the Fiscal page.
 */
export function saudiVatWarning(
  country: string | null | undefined, pricing: { vatEnabled: boolean; vatRate: number },
): string | null {
  if (country !== "SA") return null;
  if (!pricing.vatEnabled) {
    return "VAT is switched off. A ZATCA tax invoice cannot be issued for a sale made without VAT, so such sales will be listed as “could not be issued” on the Fiscal page. Saudi VAT-registered businesses charge 15%.";
  }
  if (pricing.vatRate !== SAUDI_STANDARD_VAT_RATE) {
    return `The VAT rate is ${pricing.vatRate}%. The Saudi standard rate is ${SAUDI_STANDARD_VAT_RATE}%, and ZATCA tax invoices are issued at the rate set here — check this with your tax adviser before selling.`;
  }
  return null;
}
