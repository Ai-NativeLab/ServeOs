import { StorefrontThemeFonts } from "@/app/_components/storefront/StorefrontThemeFonts";

/** A storefront route: it loads the theme font families (and only storefront routes do). */
export default function AccountLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <StorefrontThemeFonts />
      {children}
    </>
  );
}
