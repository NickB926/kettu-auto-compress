import { showToast } from "@vendetta/ui/toasts";

import type { ProgressInfo } from "./external";
import { formatEta, formatProgressBar } from "./external";

type Listener = (info: ProgressInfo | null) => void;

let listener: Listener | null = null;
let lastInfo: ProgressInfo | null = null;
let lastToastAt = 0;
let lastToastPct = -1;

export function setProgressListener(fn: Listener | null) {
  listener = fn;
  if (fn && lastInfo) fn(lastInfo);
}

export function reportProgress(info: ProgressInfo | null) {
  lastInfo = info;
  try {
    listener?.(info);
  } catch {}

  if (!info) return;

  const now = Date.now();
  const pct = Math.round(info.percent);
  const done = pct >= 100;
  // Toast on start, every ~5%, or every 1.2s — Discord often drops multiline.
  const jumped = Math.abs(pct - lastToastPct) >= 5;
  if (!done && !jumped && now - lastToastAt < 1200) return;
  lastToastAt = now;
  lastToastPct = pct;

  const bar = formatProgressBar(pct);
  const eta = formatEta(info.etaSecs);
  // Single-line toast (mobile truncates newlines).
  const msg = eta
    ? `Gofile ${bar} ${eta}`
    : `Gofile ${bar}`;
  try {
    showToast(msg);
  } catch {}
}

export function clearProgress() {
  lastInfo = null;
  lastToastPct = -1;
  try {
    listener?.(null);
  } catch {}
}

/** No-op host — progress is shown via toasts (reliable on Kettu/Revenge). */
export function mountProgressHost(): () => void {
  return () => {
    clearProgress();
  };
}
