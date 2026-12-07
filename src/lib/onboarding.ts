export type OnboardingStep = { key: string; label: string; href: string; done: boolean };

export type OnboardingInput = {
  branchCount: number;
  publishedProductCount: number;
  hasOpeningHours: boolean;
  acceptingOrders: boolean;
  /** The vertical's `premises` capability. Absent = true (the four premises trades). */
  premises?: boolean;
  /** Active shipping zones; only read when `premises` is false. */
  shippingZoneCount?: number;
};

export function onboardingSteps(input: OnboardingInput): OnboardingStep[] {
  // S1: a store without premises has one implicit, always-open branch, so the
  // branch and opening-hours steps would be chores with nothing behind them.
  // What it needs instead is somewhere to ship to.
  if (input.premises === false) {
    return [
      { key: "menu", label: "Publish products", href: "/dashboard/menu", done: input.publishedProductCount > 0 },
      { key: "shipping", label: "Add a shipping zone", href: "/dashboard/settings/shipping", done: (input.shippingZoneCount ?? 0) > 0 },
      { key: "live", label: "Start accepting orders", href: "/dashboard/settings/fulfillment", done: input.acceptingOrders },
    ];
  }
  return [
    { key: "branch", label: "Add a branch", href: "/dashboard/branches", done: input.branchCount > 0 },
    { key: "menu", label: "Publish menu items", href: "/dashboard/menu", done: input.publishedProductCount > 0 },
    { key: "hours", label: "Set opening hours", href: "/dashboard/settings/fulfillment", done: input.hasOpeningHours },
    { key: "live", label: "Start accepting orders", href: "/dashboard/settings/fulfillment", done: input.acceptingOrders },
  ];
}
