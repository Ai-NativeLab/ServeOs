"use client";
import { useRouter } from "next/navigation";
import { CountSheet } from "./CountSheet";

/**
 * The count sheet with the app router attached. Split from `CountSheet` so the
 * sheet itself takes navigation as a prop and renders without a router.
 */
export function CountSheetScreen(props: Omit<React.ComponentProps<typeof CountSheet>, "onNavigate">) {
  const router = useRouter();
  return <CountSheet {...props} onNavigate={(href) => router.push(href)} />;
}
