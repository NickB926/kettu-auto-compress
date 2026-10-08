import { findByProps } from "@vendetta/metro";
import { instead, before } from "@vendetta/patcher";
import { ReactNative } from "@vendetta/metro/common";
import { showToast } from "@vendetta/ui/toasts";

import { compressUpload, resolveUploadSize } from "./compress";
import { ensureSettings, maxBytes, MB } from "./config";
import {
  captureSnapshot,
  uploadExternal,
  type FileSnapshot,
} from "./external";
import { clearProgress, reportProgress } from "./progress";
import {
  formatBytes,
  getUploadSize,
  isImageUpload,
  isVideoUpload,
} from "./utils";

const SNAP_KEY = "__acSnapshot";

function toast(msg: string) {
  try {
    showToast(msg);
  } catch {}
}

function externalEnabled(): boolean {
  return ensureSettings().fallbackExternal !== false;
}

function cancelUpload(media: any) {
  try {
    if (typeof media.setStatus === "function") {
      try {
        media.setStatus("CANCELLED");
      } catch {}
      try {
        media.setStatus("CANCELED");
      } catch {}
    }
    if (typeof media.cancel === "function") media.cancel();
    if (typeof media.removeFromMsgDraft === "function") media.removeFromMsgDraft();
    if (typeof media.delete === "function") media.delete();
  } catch {}
}

function getChannelId(
  media?: any,
  snap?: FileSnapshot | null
): string | undefined {
  if (media?.channelId) return media.channelId;
  if (snap?.channelId) return snap.channelId;
  try {
    return (
      findByProps("getChannelId", "getCurrentlySelectedChannelId")?.getChannelId?.() ??
      findByProps("getLastSelectedChannelId")?.getLastSelectedChannelId?.() ??
      findByProps("getChannelId")?.getChannelId?.()
    );
  } catch {
    return undefined;
  }
}

/** Clear Discord's stuck "Sending…" bubble after we hijack the upload. */
function purgePending(channelId?: string, media?: any) {
  if (!channelId) return;
  try {
    const Pending = findByProps("getPendingMessages", "deletePendingMessage");
    if (!Pending?.getPendingMessages || !Pending?.deletePendingMessage) return;

    const pending = Pending.getPendingMessages(channelId);
    if (!pending) return;

    const targetId =
      media?.messageId ?? media?.id ?? media?.nonce ?? media?.uniqueId;

    for (const [id, message] of Object.entries(pending) as [string, any][]) {
      const state = String(message?.state ?? "").toUpperCase();
      const hasAttach =
        !!message?.message?.attachments?.length ||
        !!message?.attachments?.length ||
        !!message?.uploads?.length ||
        !!message?.files?.length;

      const matchTarget = targetId && String(id) === String(targetId);
      const stuck =
        state.includes("SEND") ||
        state.includes("FAIL") ||
        state.includes("UPLOAD") ||
        state.includes("PENDING") ||
        state === "0" ||
        state === "1";

      if (matchTarget || (stuck && hasAttach) || stuck) {
        try {
          Pending.deletePendingMessage(channelId, id);
        } catch {}
      }
    }
  } catch (e) {
    console.warn("[AutoCompress] purgePending failed:", e);
  }
}

async function sendLink(channelId: string | undefined, content: string) {
  const MessageSender = findByProps("sendMessage");
  const payload = { content };

  if (channelId && MessageSender?.sendMessage) {
    try {
      const nonce = Date.now().toString();
      await MessageSender.sendMessage(channelId, payload, void 0, { nonce });
      return true;
    } catch (e) {
      console.warn("[AutoCompress] sendMessage failed:", e);
      try {
        await MessageSender.sendMessage(channelId, payload);
        return true;
      } catch {}
    }
  }
  try {
    (ReactNative as any)?.Clipboard?.setString?.(content);
    toast("Link copied (couldn't auto-send — paste it)");
    return false;
  } catch {
    toast(content);
    return false;
  }
}

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Oversized files → Gofile upload (progress bar + ETA) → post Gofile link.
 */
async function tryExternal(
  media: any,
  size: number,
  snap: FileSnapshot | null,
  _orig: (...a: any[]) => any,
  _args: any[]
): Promise<{ prepResult: any } | "link" | false> {
  if (!externalEnabled()) return false;
  if (!snap?.uri) {
    toast("AutoCompress: no local file URI");
    return false;
  }

  const channelId = getChannelId(media, snap);
  const sizeLabel = formatBytes(size) || "file";

  reportProgress({
    phase: `Uploading ${sizeLabel} to Gofile`,
    percent: 0,
  });

  const result = await uploadExternal(snap, (info) => {
    reportProgress(info);
  });

  clearProgress();

  if (!result.link) {
    toast(`Gofile failed: ${result.error ?? "unknown"}`);
    cancelUpload(media);
    purgePending(channelId, media);
    return false;
  }

  cancelUpload(media);
  purgePending(channelId, media);
  setTimeout(() => purgePending(channelId, media), 250);
  setTimeout(() => purgePending(channelId, media), 1000);
  await delay(500);
  await sendLink(channelId, result.link.trim());
  purgePending(channelId, media);
  toast("Sent Gofile link");
  return "link";
}

async function handleCompress(
  media: any,
  args: any[],
  orig: (...a: any[]) => any
) {
  const settings = ensureSettings();
  const limit = maxBytes();
  const hardLimit = Math.min(limit, 24.5 * MB);
  const video = isVideoUpload(media);
  const image = isImageUpload(media);

  const snap = captureSnapshot(media);
  try {
    media[SNAP_KEY] = snap;
  } catch {}

  const cares =
    (settings.compressVideos && video) || (settings.compressImages && image);

  let size = await resolveUploadSize(media);
  if (snap && (!snap.size || snap.size <= 0) && size > 0) snap.size = size;

  if (!cares) return orig(...args);

  if (size > 0 && size <= hardLimit) return orig(...args);

  // Oversized: Gofile while URI is still valid.
  if (externalEnabled()) {
    const outcome = await tryExternal(
      media,
      size || snap?.size || 0,
      snap,
      orig,
      args
    );
    if (outcome === "link") return null;
    if (outcome && typeof outcome === "object" && "prepResult" in outcome) {
      return outcome.prepResult;
    }
  }

  try {
    const result = await compressUpload(media, orig, args, hardLimit);
    size = result.finalSize || getUploadSize(media) || size;

    if (result.proceeded && size > 0 && size <= hardLimit) {
      return result.prepResult;
    }

    const outcome = await tryExternal(
      media,
      size || 0,
      snap ?? captureSnapshot(media),
      orig,
      args
    );
    if (outcome === "link") return null;
    if (outcome && typeof outcome === "object" && "prepResult" in outcome) {
      return outcome.prepResult;
    }

    if (settings.blockOnFail) {
      toast(
        `Still ${formatBytes(size) || "too big"} — blocked (Gofile also failed)`
      );
      cancelUpload(media);
      return null;
    }

    return result.prepResult;
  } catch (err) {
    console.error("[AutoCompress] compress failed:", err);
    const outcome = await tryExternal(
      media,
      size || 0,
      snap ?? captureSnapshot(media),
      orig,
      args
    );
    if (outcome === "link") return null;
    if (outcome && typeof outcome === "object" && "prepResult" in outcome) {
      return outcome.prepResult;
    }

    if (settings.blockOnFail) {
      toast("Compression failed — blocked");
      cancelUpload(media);
      return null;
    }
    return orig(...args);
  }
}

/**
 * Discord shows the Nitro / free-tier size modal before our upload hook runs.
 * Raise every client-side size check so that popup never appears; oversized
 * files still go through handleCompress → Gofile.
 */
function patchClientSizeLimits(unpatches: Array<() => void>) {
  // Far above Nitro's 500 MB so Discord never blocks the attach flow.
  const BIG = 50 * 1024 * MB;
  const sizeKeys = [
    "getUserMaxFileSize",
    "getMaxFileSize",
    "getMaxAttachmentSize",
    "getMaxAttachmentSizeBytes",
    "getMaxFileSizeBytes",
    "getAttachmentSizeLimit",
    "getUploadSizeLimit",
    "maxFileSize",
  ];

  const seen = new Set<object>();
  const propSets = [
    ["getUserMaxFileSize"],
    ["getMaxFileSize"],
    ["getMaxAttachmentSize"],
    ["getMaxAttachmentSizeBytes"],
    ["getMaxFileSizeBytes"],
    ["getAttachmentSizeLimit"],
    ["maxFileSize"],
    ["canUseIncreasedAttachmentSize"],
    ["getPremiumType", "getMaxFileSize"],
    ["PremiumTypes", "getMaxFileSize"],
  ];

  for (const props of propSets) {
    try {
      const mod = findByProps(...props);
      if (!mod || seen.has(mod)) continue;
      seen.add(mod);

      for (const key of sizeKeys) {
        if (typeof mod[key] === "function") {
          unpatches.push(
            instead(key, mod, function () {
              return BIG;
            })
          );
        } else if (typeof mod[key] === "number") {
          try {
            mod[key] = BIG;
          } catch {}
        }
      }

      if (typeof mod.canUseIncreasedAttachmentSize === "function") {
        unpatches.push(
          instead("canUseIncreasedAttachmentSize", mod, function () {
            return true;
          })
        );
      }
    } catch {}
  }

  // Kill the "file is too large" / Nitro upsell modal if it still fires.
  if (!externalEnabled()) return;
  const alertKeys = [
    ["openAlert", "dismissAlert"],
    ["show", "close"],
    ["show", "dismiss"],
  ];
  for (const props of alertKeys) {
    try {
      const Alerts = findByProps(...props);
      const method = props[0];
      if (!Alerts || typeof Alerts[method] !== "function") continue;
      unpatches.push(
        instead(method, Alerts, function (args, orig) {
          try {
            const blob = JSON.stringify(args?.[0] ?? args ?? "");
            if (
              /too large|file size|attachment size|upload size|500\s*MB|25\s*MB|10\s*MB|nitro/i.test(
                blob
              ) &&
              /file|video|attachment|upload|size/i.test(blob)
            ) {
              console.log("[AutoCompress] suppressed size alert");
              return null;
            }
          } catch {}
          return orig.apply(this, args);
        })
      );
      break;
    } catch {}
  }
}

export function patchUploader(): () => void {
  const unpatches: Array<() => void> = [];
  let hooked = false;

  patchClientSizeLimits(unpatches);

  try {
    const mod = findByProps("CloudUpload");
    const CloudUpload = mod?.CloudUpload;
    if (CloudUpload?.prototype?.reactNativeCompressAndExtractData) {
      unpatches.push(
        instead(
          "reactNativeCompressAndExtractData",
          CloudUpload.prototype,
          function (args, orig) {
            const self = this;
            return handleCompress(self, args, (...a: any[]) =>
              orig.apply(self, a)
            );
          }
        )
      );
      hooked = true;

      if (typeof CloudUpload.prototype.handleError === "function") {
        unpatches.push(
          before("handleError", CloudUpload.prototype, function (args) {
            if (args?.[0] != 40005 && args?.[0] !== "40005") return;
            const self = this;
            const snap: FileSnapshot | null =
              self?.[SNAP_KEY] ?? captureSnapshot(self);

            if (externalEnabled()) {
              toast("Discord rejected file — uploading to Gofile…");
              tryExternal(
                self,
                getUploadSize(self) || snap?.size || 0,
                snap,
                async () => null,
                []
              ).catch((e) =>
                console.warn("[AutoCompress] 40005 recovery failed:", e)
              );
            } else {
              toast(
                "Discord rejected (over limit). Enable Gofile upload in settings."
              );
            }
            setTimeout(() => purgePending(getChannelId(self, snap), self), 300);
          })
        );
      }
    } else {
      console.warn("[AutoCompress] reactNativeCompressAndExtractData missing");
    }
  } catch (e) {
    console.error("[AutoCompress] CloudUpload hook failed:", e);
  }

  try {
    const uploadModule = findByProps("uploadLocalFiles");
    if (uploadModule?.uploadLocalFiles) {
      unpatches.push(
        instead("uploadLocalFiles", uploadModule, function (args, orig) {
          const bag = args?.[0];
          const key = bag?.items
            ? "items"
            : bag?.files
              ? "files"
              : bag?.uploads
                ? "uploads"
                : null;
          const files = key
            ? bag[key]
            : Array.isArray(bag)
              ? bag
              : null;
          if (!Array.isArray(files)) return orig.apply(this, args);

          const settings = ensureSettings();
          const hardLimit = Math.min(maxBytes(), 24.5 * MB);
          const keep: any[] = [];
          const external: any[] = [];

          for (const file of files) {
            const media = file?.file ?? file;
            if (!media) {
              keep.push(file);
              continue;
            }
            let snap: FileSnapshot | null = null;
            try {
              snap = captureSnapshot(media);
              media[SNAP_KEY] = snap;
            } catch {}
            const size = getUploadSize(media) || snap?.size || 0;
            const video = isVideoUpload(media);
            const image = isImageUpload(media);
            const cares =
              (settings.compressVideos && video) ||
              (settings.compressImages && image);
            if (
              externalEnabled() &&
              cares &&
              size > hardLimit
            ) {
              external.push({ media, size, snap });
            } else {
              keep.push(file);
            }
          }

          for (const item of external) {
            tryExternal(
              item.media,
              item.size,
              item.snap,
              async () => null,
              []
            ).catch((e) =>
              console.warn("[AutoCompress] early Gofile failed:", e)
            );
          }

          if (external.length && keep.length === 0) {
            // All files handled via Gofile — skip Discord upload entirely.
            return null;
          }
          if (key && bag) bag[key] = keep;
          else if (Array.isArray(args[0])) args[0] = keep;
          return orig.apply(this, args);
        })
      );
      hooked = true;
    }
  } catch (e) {
    console.warn("[AutoCompress] uploadLocalFiles hook failed:", e);
  }

  if (!hooked) {
    toast("AutoCompress: no upload hooks found (Discord update?)");
  }

  return () => {
    clearProgress();
    for (const u of unpatches) {
      try {
        u();
      } catch {}
    }
  };
}
