import { findByProps } from "@vendetta/metro";
import { toasts } from "@vendetta/metro/common";
import { showToast } from "@vendetta/ui/toasts";

/**
 * Newer Discord (359+) queues toasts: each one waits for the previous to finish.
 * One progress toast per second piled up dozens that kept playing after the
 * upload was done. All progress toasts share this toastKey, so a new one replaces
 * the queued one instead of lining up, and clearProgress() drops what's left.
 */
const PROGRESS_KEY = "autocompress-progress";
const SURFACE = "app";

function toastStore(): any {
  try {
    return findByProps("useToastStore", "popToast");
  } catch {
    return null;
  }
}

function showProgressToast(msg: string) {
  const T = toastStore();
  if (T?.useToastStore && typeof (toasts as any)?.open === "function") {
    (toasts as any).open(PROGRESS_KEY, {
      key: PROGRESS_KEY,
      toastKey: PROGRESS_KEY,
      text: msg,
      content: msg,
    });
    return;
  }
  showToast(msg); // older Discord without the toast queue
}

function dropProgressToasts() {
  try {
    const T = toastStore();
    const store = T?.useToastStore;
    if (!store?.getState) return;
    const s = store.getState();
    const queued: any[] = s.queuedToastsMap?.get?.(SURFACE) ?? [];
    const kept = queued.filter((e) => e?.toast?.toastKey !== PROGRESS_KEY);
    if (kept.length !== queued.length) {
      const q = new Map(s.queuedToastsMap);
      q.set(SURFACE, kept);
      store.setState({ queuedToastsMap: q });
    }
    if (s.currentToastMap?.get?.(SURFACE)?.toast?.toastKey === PROGRESS_KEY) {
      T.popToast(SURFACE);
    }
  } catch {}
}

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
    showProgressToast(msg);
  } catch {}
}

export function clearProgress() {
  lastInfo = null;
  lastToastKey = "";
  dropProgressToasts();
  try {
    listener?.(null);
  } catch {}
}

export function mountProgressHost(): () => void {
  return () => {
    clearProgress();
  };
}
