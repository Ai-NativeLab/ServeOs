import { describe, it, expect } from "vitest";
import { selectSignupNumber, SignupSelectionError, type SignupAssets } from "./signup-selection";

const A1 = { phoneNumberId: "pn-a1", displayPhoneNumber: "+20 10 0000 0001" };
const A2 = { phoneNumberId: "pn-a2", displayPhoneNumber: "+20 10 0000 0002" };
const B1 = { phoneNumberId: "pn-b1", displayPhoneNumber: "+20 10 0000 0003" };
const one: SignupAssets = [{ wabaId: "waba-a", numbers: [A1] }];
const two: SignupAssets = [{ wabaId: "waba-a", numbers: [A1, A2] }, { wabaId: "waba-b", numbers: [B1] }];

/**
 * What the merchant picked in Meta's popup arrives from the BROWSER, so it is
 * only ever a pointer into what the token itself (read server-to-server) is
 * allowed to touch — never an identifier trusted on its own.
 */
describe("selectSignupNumber", () => {
  it("links the number the merchant selected, not the first one", () => {
    expect(selectSignupNumber(two, { wabaId: "waba-a", phoneNumberId: "pn-a2" })).toEqual({
      wabaId: "waba-a", ...A2, alternatives: [],
    });
  });

  it("links the selected business account, not the first one", () => {
    expect(selectSignupNumber(two, { wabaId: "waba-b" })).toEqual({ wabaId: "waba-b", ...B1, alternatives: [] });
  });

  it("finds the business account from the selected number alone", () => {
    expect(selectSignupNumber(two, { phoneNumberId: "pn-b1" })).toMatchObject({ wabaId: "waba-b", phoneNumberId: "pn-b1" });
  });

  it("needs no selection when there is only one number to choose", () => {
    expect(selectSignupNumber(one, {})).toEqual({ wabaId: "waba-a", ...A1, alternatives: [] });
  });

  it("refuses a business account the token does not cover", () => {
    expect(() => selectSignupNumber(two, { wabaId: "waba-someone-else" })).toThrow(SignupSelectionError);
  });

  it("refuses a phone number that is not on the token's business accounts", () => {
    expect(() => selectSignupNumber(two, { wabaId: "waba-a", phoneNumberId: "pn-someone-else" })).toThrow(SignupSelectionError);
    expect(() => selectSignupNumber(two, { wabaId: "waba-b", phoneNumberId: "pn-a1" })).toThrow(SignupSelectionError);
  });

  it("with an account selected but no number, offers that account's other numbers as alternatives", () => {
    // Coexistence signup reports only the business account. The caller then
    // links whichever of these is not connected yet.
    expect(selectSignupNumber(two, { wabaId: "waba-a" })).toEqual({ wabaId: "waba-a", ...A1, alternatives: [A2] });
  });

  it("refuses to guess between several business accounts with nothing selected", () => {
    expect(() => selectSignupNumber(two, {})).toThrow(SignupSelectionError);
  });

  it("refuses a token that covers no number at all", () => {
    expect(() => selectSignupNumber([{ wabaId: "waba-a", numbers: [] }], {})).toThrow(SignupSelectionError);
    expect(() => selectSignupNumber([], {})).toThrow(SignupSelectionError);
  });
});
