import { StorefrontShell, type StorefrontTemplateProps } from "./StorefrontShell";
import { VERTICAL_ACCENTS, getVerticalStorefrontCopy } from "@/server/verticals";

export function RestaurantStorefront(props: Omit<StorefrontTemplateProps, "accent" | "config">) {
  return (
    <StorefrontShell
      {...props}
      accent={VERTICAL_ACCENTS.restaurant}
      config={getVerticalStorefrontCopy("restaurant", props.locale ?? "en")}
    />
  );
}
