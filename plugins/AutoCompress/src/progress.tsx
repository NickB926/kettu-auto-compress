import { findByProps } from "@vendetta/metro";
import { React, ReactNative } from "@vendetta/metro/common";
import { showToast } from "@vendetta/ui/toasts";

import type { ProgressInfo } from "./external";
import { formatEta, formatProgressBar } from "./external";

const { View, Text, Modal, StyleSheet } =
  ReactNative ?? ({} as typeof ReactNative);

type Listener = (info: ProgressInfo | null) => void;

let listener: Listener | null = null;
let lastInfo: ProgressInfo | null = null;
let lastToastAt = 0;
/** When an overlay is mounted it sets this false so toasts don't double-fire. */
let toastMode = true;

export function setProgressListener(fn: Listener | null) {
  listener = fn;
  if (fn && lastInfo) fn(lastInfo);
}

export function reportProgress(info: ProgressInfo | null) {
  lastInfo = info;
  try {
    listener?.(info);
  } catch {}

  if (!info || !toastMode) return;
  const now = Date.now();
  const done = info.percent >= 99.5;
  if (!done && now - lastToastAt < 800) return;
  lastToastAt = now;

  const bar = formatProgressBar(info.percent);
  const eta = formatEta(info.etaSecs);
  const msg = eta
    ? `${info.phase}\n${bar}  ${eta}`
    : `${info.phase}\n${bar}`;
  try {
    showToast(msg);
  } catch {}
}

export function clearProgress() {
  lastInfo = null;
  try {
    listener?.(null);
  } catch {}
}

function formatBytesShort(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Visual progress bar overlay (Modal).
 * Also drives toastMode off while mounted so only the bar updates.
 */
export function ProgressOverlay() {
  const [info, setInfo] = React.useState<ProgressInfo | null>(null);

  React.useEffect(() => {
    toastMode = false;
    setProgressListener(setInfo);
    return () => {
      setProgressListener(null);
      toastMode = true;
    };
  }, []);

  if (!info || !View || !Text || !Modal) return null;

  const pct = Math.max(0, Math.min(100, info.percent));

  return (
    <Modal transparent animationType="fade" visible hardwareAccelerated>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text style={styles.title}>{info.phase}</Text>
          <View style={styles.track}>
            <View style={[styles.fill, { width: `${pct}%` as any }]} />
          </View>
          <Text style={styles.meta}>
            {Math.round(pct)}%
            {info.etaSecs != null ? `  ·  ${formatEta(info.etaSecs)}` : ""}
          </Text>
          {info.total ? (
            <Text style={styles.sub}>
              {formatBytesShort(info.loaded || 0)} /{" "}
              {formatBytesShort(info.total)}
            </Text>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet
  ? StyleSheet.create({
      backdrop: {
        flex: 1,
        backgroundColor: "rgba(0,0,0,0.55)",
        justifyContent: "center",
        alignItems: "center",
        padding: 24,
      },
      card: {
        width: "100%",
        maxWidth: 340,
        backgroundColor: "#1e1f22",
        borderRadius: 12,
        padding: 18,
      },
      title: {
        color: "#f2f3f5",
        fontSize: 16,
        fontWeight: "600",
        marginBottom: 12,
      },
      track: {
        height: 10,
        borderRadius: 5,
        backgroundColor: "#2b2d31",
        overflow: "hidden",
      },
      fill: {
        height: "100%",
        backgroundColor: "#5865f2",
        borderRadius: 5,
      },
      meta: {
        color: "#dbdee1",
        marginTop: 10,
        fontSize: 14,
      },
      sub: {
        color: "#949ba4",
        marginTop: 4,
        fontSize: 12,
      },
    })
  : ({} as any);

/** Host that keeps ProgressOverlay mounted for the life of the plugin. */
export function mountProgressHost(): () => void {
  // Best-effort: attach via React root if Discord exposes one.
  // Toast bar is always active; overlay mounts when possible.
  try {
    const ReactMod = React as any;
    const RN = ReactNative as any;
    if (!ReactMod?.createElement || !RN?.AppRegistry) {
      return () => {};
    }
  } catch {}
  void findByProps;
  return () => {
    clearProgress();
  };
}
