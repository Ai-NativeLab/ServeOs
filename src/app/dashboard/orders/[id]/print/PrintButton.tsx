"use client";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";

/** The browser's own print dialog — which is also "Save as PDF" on every platform. */
export function PrintButton({ label }: { label: string }) {
  return (
    <Button type="button" onClick={() => window.print()}>
      <Printer className="size-4" strokeWidth={1.5} /> {label}
    </Button>
  );
}
