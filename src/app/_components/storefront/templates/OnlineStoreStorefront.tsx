import { StorefrontShell, type StorefrontTemplateProps } from "./StorefrontShell";
import { VERTICAL_ACCENTS, getVerticalStorefrontCopy } from "@/server/verticals";
import { ShopBrowser } from "./shop/ShopBrowser";

/**
 * The `store` template (S1): the shop template for a seller without premises.
 * Its one branch is implicit and always open, so nothing here speaks of
 * branches or opening hours — no "Open" label, no branch picker, no pre-order
 * mode. A paused store still shows the shell's paused banner. The hero's
 * estimate line is the shipping estimate (`etaLabel`, built from the zones).
 */
export function OnlineStoreStorefront(props: Omit<StorefrontTemplateProps, "accent" | "config" | "catalog">) {
  return (
    <StorefrontShell
      {...props}
      openLabel={null}
      minOrderLabel={null}
      accent={VERTICAL_ACCENTS.online_store}
      config={getVerticalStorefrontCopy("online_store", props.locale ?? "en")}
      catalog={
        <ShopBrowser
          menu={props.menu}
          branchId={props.activeBranch?.id ?? null}
          slug={props.slug}
          orderingEnabled={props.orderingEnabled && !props.paused}
          preorderOnly={false}
          branches={props.branchSummaries}
          currency={props.tenant.currency}
        />
      }
    />
  );
}
