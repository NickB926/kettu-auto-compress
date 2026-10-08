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

  // Oversized anything → Gofile first (kills Nitro size popup path).
  if (externalEnabled() && size > hardLimit) {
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

  if (!cares) return orig(...args);

  if (size > 0 && size <= hardLimit) return orig(...args);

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

/** Far above Nitro's 500 MB so Discord never blocks the attach flow. */
const CLIENT_SIZE_CEILING = 50 * 1024 * MB;

function inflateUploadLimits(bag: any) {
  if (!bag || typeof bag !== "object") return;
  try {
    bag.maxFileSize = CLIENT_SIZE_CEILING;
    bag.fileSizeLimit = CLIENT_SIZE_CEILING;
    bag.maxSize = CLIENT_SIZE_CEILING;
    bag.sizeLimit = CLIENT_SIZE_CEILING;
    if (bag.limits && typeof bag.limits === "object") {
      bag.limits.fileSize = CLIENT_SIZE_CEILING;
      bag.limits.maxFileSize = CLIENT_SIZE_CEILING;
      bag.limits.attachmentSize = CLIENT_SIZE_CEILING;
    }
  } catch {}
}

function looksLikeSizeUpsell(value: unknown): boolean {
  try {
    if (typeof value === "string") {
      return /MAX_FILE_SIZE|FILE_SIZE|FILE_UPLOAD|UPLOAD_LIMIT|ATTACHMENT_SIZE|too large|file is too|upload.?limit|500\s*MB|250\s*MB|25\s*MB|10\s*MB|8\s*MB|nitro|PremiumUpsell|FileSize/i.test(
        value
      );
    }
    // ActionSheet openLazy(comp, key, props) — key is often enough.
    if (Array.isArray(value)) {
      for (const part of value) {
        if (typeof part === "string" && looksLikeSizeUpsell(part)) return true;
        if (part && typeof part === "object" && looksLikeSizeUpsell(part))
          return true;
      }
    }
    const blob =
      JSON.stringify(value, (_k, v) => {
        if (typeof v === "function") return undefined;
        if (typeof v === "symbol") return undefined;
        return v;
      }) ?? "";
    return /MAX_FILE_SIZE|FILE_SIZE_LIMIT|FILE_UPLOAD_LIMIT|UPLOAD_SIZE|ATTACHMENT_SIZE|too large|file is too|upload.?limit|500\s*MB|250\s*MB|25\s*MB|10\s*MB|8\s*MB|nitro.?upload|get\s*nitro|file size|attachment size|PremiumUpsell|FileSizeLimit|UploadLimit/i.test(
      blob
    );
  } catch {
    return false;
  }
}

function forceHugeLimit(mod: any, key: string, unpatches: Array<() => void>) {
  if (!mod || !(key in mod)) return;
  if (typeof mod[key] === "function") {
    unpatches.push(
      instead(key, mod, function () {
        return CLIENT_SIZE_CEILING;
      })
    );
    try {
      mod[key] = function () {
        return CLIENT_SIZE_CEILING;
      };
    } catch {}
  } else if (typeof mod[key] === "number") {
    try {
      mod[key] = CLIENT_SIZE_CEILING;
    } catch {}
  }
}

function forceFalse(mod: any, key: string, unpatches: Array<() => void>) {
  if (!mod || typeof mod[key] !== "function") return;
  unpatches.push(
    instead(key, mod, function () {
      return false;
    })
  );
}

function forceTrue(mod: any, key: string, unpatches: Array<() => void>) {
  if (!mod || typeof mod[key] !== "function") return;
  unpatches.push(
    instead(key, mod, function () {
      return true;
    })
  );
}

function patchSizeModule(mod: any, unpatches: Array<() => void>) {
  if (!mod || typeof mod !== "object") return;
  for (const key of Object.keys(mod)) {
    if (
      /max.?file.?size|file.?size.?limit|attachment.?size|upload.?size|getUserMaxFileSize|getMaxAttachmentSize|getMaxUploadSize|NitroMaxFileSize|MAX_FILE_SIZE/i.test(
        key
      )
    ) {
      forceHugeLimit(mod, key, unpatches);
    }
    if (
      /hasFilesExceeding|filesExceed|areFilesTooLarge|shouldShowFileSize|shouldShowNitroUpsell|isFileTooLarge|exceedsMaxFileSize|filesAreTooLarge/i.test(
        key
      )
    ) {
      forceFalse(mod, key, unpatches);
    }
    if (/canUseIncreasedAttachmentSize|canUploadLarge|hasPremiumUpload/i.test(key)) {
      forceTrue(mod, key, unpatches);
    }
  }
}

/**
 * Discord shows the Nitro / free-tier size modal before our upload hook runs.
 * Raise every client-side size check and kill the upsell sheet/alert.
 */
function patchClientSizeLimits(unpatches: Array<() => void>) {
  const seen = new Set<object>();
  const propSets = [
    ["getUserMaxFileSize"],
    ["getMaxFileSize"],
    ["getMaxAttachmentSize"],
    ["getMaxAttachmentSizeBytes"],
    ["getMaxFileSizeBytes"],
    ["getAttachmentSizeLimit"],
    ["getFileSizeLimit"],
    ["getMaxUploadSize"],
    ["maxFileSize"],
    ["canUseIncreasedAttachmentSize"],
    ["getPremiumType", "getMaxFileSize"],
    ["PremiumTypes", "getMaxFileSize"],
    ["MAX_FILE_SIZE"],
    ["NitroMaxFileSize"],
    ["hasFilesExceedingLimit"],
    ["isFileTooLarge"],
    ["exceedsMaxFileSize"],
  ];

  for (const props of propSets) {
    try {
      const mod = findByProps(...props);
      if (!mod || seen.has(mod)) continue;
      seen.add(mod);
      patchSizeModule(mod, unpatches);
    } catch {}
  }

  // Named modules on some Bunny/Revenge builds.
  try {
    const metro = require("@vendetta/metro") as any;
    const findByName = metro?.findByName;
    if (typeof findByName === "function") {
      for (const name of [
        "FileUploadUtils",
        "UploadUtils",
        "AttachmentUtils",
        "PremiumUtils",
        "NativeUtils",
      ]) {
        try {
          const mod = findByName(name) || findByName(name, false);
          if (mod && !seen.has(mod)) {
            seen.add(mod);
            patchSizeModule(mod, unpatches);
          }
        } catch {}
      }
    }
  } catch {}

  if (!externalEnabled()) return;

  // Alerts / action sheets / bottom sheets that upsell Nitro for big files.
  const sheetKeys = [
    ["openAlert", "dismissAlert"],
    ["show", "close"],
    ["show", "dismiss"],
    ["openLazy", "hideActionSheet"],
    ["openLazy", "close"],
    ["open", "hideActionSheet"],
    ["showActionSheet"],
    ["openBottomSheet", "closeBottomSheet"],
    ["openSheet", "closeSheet"],
  ];
  for (const props of sheetKeys) {
    try {
      const mod = findByProps(...props);
      if (!mod) continue;
      for (const method of props) {
        if (typeof mod[method] !== "function") continue;
        // Don't block hide/close — only open/show paths.
        if (/hide|close|dismiss/i.test(method)) continue;
        unpatches.push(
          instead(method, mod, function (args, orig) {
            // openLazy(promise, key, props) — key often names the upsell.
            const keyArg = typeof args?.[1] === "string" ? args[1] : "";
            if (
              looksLikeSizeUpsell(keyArg) ||
              looksLikeSizeUpsell(args)
            ) {
              console.log("[AutoCompress] suppressed size UI via", method, keyArg);
              return null;
            }
            return orig.apply(this, args);
          })
        );
      }
    } catch {}
  }

  // RN Alert.alert("File too large", ...)
  try {
    const Alert = (ReactNative as any)?.Alert;
    if (Alert && typeof Alert.alert === "function") {
      unpatches.push(
        instead("alert", Alert, function (args, orig) {
          if (looksLikeSizeUpsell(args)) {
            console.log("[AutoCompress] suppressed RN Alert size popup");
            return null;
          }
          return orig.apply(this, args);
        })
      );
    }
  } catch {}

  // Flux path used on some builds before CloudUpload starts.
  try {
    const Flux =
      findByProps("dispatch", "subscribe") ||
      findByProps("dirtyDispatch", "dispatch");
    if (Flux && typeof Flux.dispatch === "function") {
      unpatches.push(
        before("dispatch", Flux, (args) => {
          const action = args?.[0];
          const type = String(action?.type ?? "");
          if (/UPLOAD_ATTACHMENT|ADD_FILES|FILE_UPLOAD/i.test(type)) {
            inflateUploadLimits(action);
            inflateUploadLimits(action?.files);
            inflateUploadLimits(action?.uploads);
          }
          if (
            looksLikeSizeUpsell(action) &&
            /UPSELL|NITRO|FILE_SIZE|MAX_FILE|PREMIUM/i.test(type)
          ) {
            args[0] = { type: "AUTOCOMPRESS_SUPPRESS_SIZE_UPSELL" };
          }
        })
      );
    }
  } catch {}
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
        instead("uploadLocalFiles", uploadModule, async function (args, orig) {
          const bag = args?.[0];
          inflateUploadLimits(bag);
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
            // Size is often 0 here — resolve before Discord's popup path.
            let size = getUploadSize(media) || snap?.size || 0;
            if (size <= 0) {
              try {
                size = (await resolveUploadSize(media)) || 0;
              } catch {}
              if (size > 0 && snap) snap.size = size;
            }
            // Any oversized file → Gofile (not only videos/images with compress on).
            // That skips Discord's Nitro / free-tier size modal entirely.
            if (externalEnabled() && size > hardLimit) {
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

  // Extra entry points some Discord builds use before uploadLocalFiles.
  for (const props of [
    ["addFiles"],
    ["addFile"],
    ["createUploads"],
    ["createUpload"],
    ["setUploads"],
  ] as string[][]) {
    try {
      const mod = findByProps(...props);
      const key = props[0];
      if (!mod || typeof mod[key] !== "function") continue;
      unpatches.push(
        before(key, mod, (args) => {
          inflateUploadLimits(args?.[0]);
          inflateUploadLimits(args?.[1]);
        })
      );
      hooked = true;
    } catch {}
  }

  if (!hooked) {
    toast("AutoCompress: no upload hooks found (Discord update?)");
  } else {
    console.log("[AutoCompress] size-popup patches armed");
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
