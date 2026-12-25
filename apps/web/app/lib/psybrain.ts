// Links to PsyBrain and the two anonymous counts kept about them (shown, clicked). Like the reading depth
// they only reach the access log (deploy/psybrain.sh); no reader or session is identified.
export type PsyBrainPlace = "topic" | "item" | "header";

/** The address with its origin marked, so PsyBrain can count arrivals on its side. */
export function psyBrainHref(url: string, place: PsyBrainPlace): string {
  const u = new URL(url);
  u.searchParams.set("utm_source", "psyhot");
  u.searchParams.set("utm_medium", "referral");
  u.searchParams.set("utm_content", place);
  return u.toString();
}

export function psyBrainEventUrl(action: "view" | "click", place: PsyBrainPlace, paper: string | null): string {
  return `/_ev?${new URLSearchParams({ k: "psybrain", a: action, w: place, ...(paper ? { id: paper } : {}) })}`;
}

export function countPsyBrain(action: "view" | "click", place: PsyBrainPlace, paper: string | null) {
  if (typeof navigator === "undefined" || navigator.doNotTrack === "1") return;
  try { navigator.sendBeacon?.(psyBrainEventUrl(action, place, paper)); } catch { /* counting never interrupts reading */ }
}
