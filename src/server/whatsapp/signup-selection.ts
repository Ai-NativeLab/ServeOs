/** What a signup token covers, as read back from Meta server-to-server. */
export type SignupNumber = { phoneNumberId: string; displayPhoneNumber: string };
export type SignupAssets = { wabaId: string; numbers: SignupNumber[] }[];

/** What Meta's popup told the BROWSER the merchant picked. A hint, validated
 *  against `SignupAssets` and never trusted on its own. */
export type SignupSelection = { wabaId?: string; phoneNumberId?: string };

export type SelectedNumber = SignupNumber & {
  wabaId: string;
  /** Other numbers on the same business account, when the selection named the
   *  account but not the number. Empty when the number is unambiguous. */
  alternatives: SignupNumber[];
};

/** The selection does not match anything the token covers, or there is nothing
 *  to tell several candidates apart. */
export class SignupSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignupSelectionError";
  }
}

/**
 * Picks the business account and number a completed signup should link.
 *
 * Pure, and shared by the real provider and the fake so both resolve a
 * selection identically. Every identifier it returns exists in `assets` — the
 * selection can only choose among what the token covers, so a tampered browser
 * message can at worst pick a different number of the SAME merchant.
 */
export function selectSignupNumber(assets: SignupAssets, selection: SignupSelection): SelectedNumber {
  const withNumbers = assets.filter((a) => a.numbers.length > 0);
  if (withNumbers.length === 0) throw new SignupSelectionError("the signup covers no phone number");

  let account = selection.wabaId ? assets.find((a) => a.wabaId === selection.wabaId) : undefined;
  if (selection.wabaId && !account) throw new SignupSelectionError("the selected business account is not covered by this signup");

  if (selection.phoneNumberId) {
    const owner = (account ? [account] : assets)
      .find((a) => a.numbers.some((n) => n.phoneNumberId === selection.phoneNumberId));
    if (!owner) throw new SignupSelectionError("the selected phone number is not covered by this signup");
    const number = owner.numbers.find((n) => n.phoneNumberId === selection.phoneNumberId)!;
    return { wabaId: owner.wabaId, ...number, alternatives: [] };
  }

  if (!account) {
    if (withNumbers.length > 1) throw new SignupSelectionError("several business accounts and nothing selected");
    account = withNumbers[0];
  }
  if (account.numbers.length === 0) throw new SignupSelectionError("the selected business account has no phone number");
  const [first, ...alternatives] = account.numbers;
  return { wabaId: account.wabaId, ...first, alternatives };
}
