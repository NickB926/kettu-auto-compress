import { showToast } from "@vendetta/ui/toasts";

import type { ProgressInfo } from "./external";
import { formatEta, formatProgressBar } from "./external";

type Listener = (info: ProgressInfo | null) => void;

let listener: Listener | null = null;
let lastInfo: ProgressInfo | null = null;
let lastToastAt = 0;
let lastToastKey = "";

export function setProgressListener(fn: Listener | null) {
  listener = fn;
  if (fn && lastInfo) fn(lastInfo);
}

function formatElapsed(secs?: number): string {
  if (secs == null || !Number.isFinite(secs)) return "";
  const s = Math.max(0, Math.floor(secs));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

export function reportProgress(info: ProgressInfo | null) {
  lastInfo = info;
  try {
    listener?.(info);
  } catch {}

  if (!info) return;

  const now = Date.now();
  let msg: string;
  let key: string;

  if (info.indeterminate || (info.percent <= 0 && info.etaSecs == null)) {
    const elapsed = formatElapsed(info.elapsedSecs);
    msg = elapsed
      ? `Gofile uploading… ${elapsed}`
      : "Gofile uploading…";
    key = `ind:${Math.floor(info.elapsedSecs || 0)}`;
  } else {
    const pct = Math.round(info.percent);
    const bar = formatProgressBar(pct);
    const eta = formatEta(info.etaSecs);
    msg = eta ? `Gofile ${bar} ${eta} left` : `Gofile ${bar}`;
    key = `pct:${pct}`;
  }

  // Avoid toast spam; still update about once a second / every few %.
  if (key === lastToastKey && now - lastToastAt < 1000 && info.percent < 100) {
    return;
  }
  if (info.percent < 100 && now - lastToastAt < 800 && !info.indeterminate) {
    const prevPct = lastToastKey.startsWith("pct:")
      ? parseInt(lastToastKey.slice(4), 10)
      : -1;
    if (Math.abs(Math.round(info.percent) - prevPct) < 3) return;
  }

  lastToastAt = now;
  lastToastKey = key;
  try {
    showToast(msg);
  } catch {}
}

export function clearProgress() {
  lastInfo = null;
  lastToastKey = "";
  try {
    listener?.(null);
  } catch {}
}

export function mountProgressHost(): () => void {
  return () => {
    clearProgress();
  };
}
