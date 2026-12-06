import { Clock, PauseCircle } from "lucide-react";
import type { BranchOpenState } from "@/server/branches/slots";
import type { I18n } from "@/lib/i18n";

export function OpenStateBanner({ state, paused, t }: { state: BranchOpenState; paused: boolean; t: I18n["t"] }) {
  if (paused) {
    return (
      <div className="flex items-center gap-2.5 border-b border-border bg-muted px-4 py-2.5 text-sm text-muted-foreground sm:px-6">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-background text-muted-foreground">
          <PauseCircle className="size-3.5" strokeWidth={1.75} />
        </span>
        {t("store.notTakingOrders")}
      </div>
    );
  }
  if (state.open) {
    if (!state.closesAt) return null;
    return (
      <div className="flex items-center gap-2.5 border-b border-border bg-muted px-4 py-2.5 text-sm text-muted-foreground sm:px-6">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-status-ready/15 text-status-ready-fg">
          <Clock className="size-3.5" strokeWidth={1.75} />
        </span>
        {t("store.openCloses", { time: state.closesAt })}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2.5 border-b border-border bg-accent px-4 py-2.5 text-sm font-medium text-ink sm:px-6">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-background/70 text-primary-ink">
        <Clock className="size-3.5" strokeWidth={1.75} />
      </span>
      {state.opensAt ? t("store.closedPreorderAt", { time: state.opensAt }) : t("store.closedPreorder")}
    </div>
  );
}
