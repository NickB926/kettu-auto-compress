import { ReactNative } from "@vendetta/metro/common";

import { applyCompressedUri, getUploadUri } from "./utils";

export type FileSnapshot = {
  uri: string;
  filename: string;
  mimeType: string;
  channelId?: string;
  size: number;
  durationSecs?: number;
};

export type UploadResult = {
  link: string | null;
  error?: string;
  host?: string;
  localUri?: string;
  localSize?: number;
};

export type ProgressInfo = {
  /** Short status label, e.g. "Uploading to Gofile" */
  phase: string;
  /** 0–100 */
  percent: number;
  /** Estimated seconds remaining (upload bytes based) */
  etaSecs?: number;
  loaded?: number;
  total?: number;
};

export type ProgressCb = (info: ProgressInfo) => void;

export function captureSnapshot(media: any): FileSnapshot | null {
  let uri = getUploadUri(media);
  if (!uri || typeof uri !== "string") return null;

  if (
    (uri.startsWith("/") || /^[A-Za-z]:[\\/]/.test(uri)) &&
    !uri.startsWith("file:") &&
    !/^https?:/i.test(uri) &&
    !uri.startsWith("content:")
  ) {
    uri = "file://" + uri;
  }

  return {
    uri,
    filename:
      media?.filename ??
      media?.item?.filename ??
      media?.name ??
      media?.item?.name ??
      "upload.bin",
    mimeType:
      media?.mimeType ??
      media?.item?.mimeType ??
      media?.contentType ??
      "application/octet-stream",
    channelId: media?.channelId,
    size:
      media?.preCompressionSize ||
      media?.currentSize ||
      media?.size ||
      media?.item?.size ||
      0,
    durationSecs: media?.durationSecs,
  };
}

function withExtension(filename: string, mimeType: string): string {
  if (/\.[a-z0-9]{2,5}$/i.test(filename)) return filename;
  const mime = (mimeType || "").toLowerCase();
  if (mime.includes("mp4") || mime.includes("video")) return `${filename}.mp4`;
  if (mime.includes("quicktime") || mime.includes("mov")) return `${filename}.mov`;
  return `${filename}.mp4`;
}

function normalizeMime(mimeType: string, filename: string): string {
  if (mimeType && mimeType !== "application/octet-stream") return mimeType;
  const lower = filename.toLowerCase();
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".webm")) return "video/webm";
  return "video/mp4";
}

export function cleanHostedUrl(raw: string): string | null {
  if (!raw) return null;
  let u = String(raw)
    .trim()
    .split(/\r?\n/)[0]
    .trim()
    .replace(/^<|>$/g, "")
    .replace(/[>"']+$/g, "");

  if (u.startsWith("//")) u = "https:" + u;
  if (!/^https?:\/\//i.test(u)) return null;
  u = u.replace(/^http:\/\//i, "https://");
  try {
    return new URL(u).toString();
  } catch {
    return null;
  }
}

function filePart(snap: FileSnapshot, filename: string, mime: string) {
  return { uri: snap.uri, name: filename, type: mime } as any;
}

/** ASCII progress bar for toasts / overlays. */
export function formatProgressBar(percent: number, width = 12): string {
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((p / 100) * width);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}] ${p}%`;
}

export function formatEta(etaSecs?: number): string {
  if (etaSecs == null || !Number.isFinite(etaSecs)) return "";
  if (etaSecs < 1) return "~0s left";
  if (etaSecs < 60) return `~${Math.ceil(etaSecs)}s left`;
  const m = Math.floor(etaSecs / 60);
  const s = Math.ceil(etaSecs % 60);
  return `~${m}m ${s}s left`;
}

async function getGofileUploadUrl(): Promise<string> {
  // Official global endpoint (creates guest account automatically).
  // Prefer this over legacy store hosts — more reliable for anonymous uploads.
  try {
    const res = await fetch("https://api.gofile.io/servers");
    const json = await res.json().catch(() => null);
    const servers = json?.data?.servers;
    if (Array.isArray(servers) && servers.length > 0) {
      // Newer API may list regional upload proxies as upload-* names.
      const preferred =
        servers.find((s: any) =>
          String(s?.name ?? "").startsWith("upload")
        ) ?? servers[0];
      const name = preferred?.name;
      if (typeof name === "string" && name.startsWith("upload")) {
        return `https://${name}.gofile.io/uploadfile`;
      }
    }
  } catch {}
  return "https://upload.gofile.io/uploadfile";
}

/**
 * Anonymous Gofile upload with XHR progress (percent + ETA).
 * Returns the public download page URL.
 */
export async function uploadToGofile(
  snap: FileSnapshot,
  onProgress?: ProgressCb
): Promise<UploadResult> {
  const filename = withExtension(snap.filename || "upload", snap.mimeType);
  const mime = normalizeMime(snap.mimeType, filename);
  const endpoint = await getGofileUploadUrl();

  onProgress?.({ phase: "Starting Gofile upload", percent: 0 });

  const form = new FormData();
  form.append("file", filePart(snap, filename, mime));

  const started = Date.now();
  let lastEmit = 0;

  return await new Promise((resolve) => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", endpoint);
      xhr.timeout = 600_000; // large videos

      xhr.upload.onprogress = (evt: ProgressEvent) => {
        if (!evt.lengthComputable || evt.total <= 0) return;
        const now = Date.now();
        // Throttle UI updates (~4/sec).
        if (now - lastEmit < 250 && evt.loaded < evt.total) return;
        lastEmit = now;

        const percent = (evt.loaded / evt.total) * 100;
        const elapsed = (now - started) / 1000;
        const speed = elapsed > 0.2 ? evt.loaded / elapsed : 0;
        const remaining = Math.max(0, evt.total - evt.loaded);
        const etaSecs = speed > 0 ? remaining / speed : undefined;

        onProgress?.({
          phase: "Uploading to Gofile",
          percent,
          etaSecs,
          loaded: evt.loaded,
          total: evt.total,
        });
      };

      xhr.onload = () => {
        const text = String(xhr.responseText ?? "");
        let json: any;
        try {
          json = JSON.parse(text);
        } catch {}

        if (xhr.status < 200 || xhr.status >= 300) {
          resolve({
            link: null,
            host: "gofile",
            error: `Gofile HTTP ${xhr.status}: ${text.slice(0, 120)}`,
          });
          return;
        }

        const page =
          cleanHostedUrl(json?.data?.downloadPage) ||
          cleanHostedUrl(json?.data?.download_page) ||
          cleanHostedUrl(json?.downloadPage);

        if (json?.status === "ok" && page) {
          onProgress?.({
            phase: "Gofile upload complete",
            percent: 100,
            etaSecs: 0,
          });
          resolve({ link: page, host: "gofile" });
          return;
        }

        resolve({
          link: null,
          host: "gofile",
          error: `Gofile: ${json?.status || "bad response"} ${text.slice(0, 100)}`,
        });
      };

      xhr.onerror = () =>
        resolve({
          link: null,
          host: "gofile",
          error: "Gofile network error",
        });
      xhr.ontimeout = () =>
        resolve({
          link: null,
          host: "gofile",
          error: "Gofile upload timed out",
        });

      xhr.send(form as any);
    } catch (e: any) {
      resolve({
        link: null,
        host: "gofile",
        error: String(e?.message ?? e),
      });
    }
  });
}

/** @deprecated kept for Discord re-attach helpers if needed */
export async function cacheRemoteFile(
  url: string,
  filename: string
): Promise<{ uri: string; size: number } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob: any = await res.blob();
    const size = Number(blob?.size ?? 0);
    const nestedUri =
      blob?.data?.uri ||
      blob?._data?.uri ||
      blob?.uri ||
      (typeof blob?.blobId === "string" ? `blob:${blob.blobId}` : null);
    if (typeof nestedUri === "string" && nestedUri.length > 0) {
      return { uri: nestedUri, size: size || 0 };
    }

    const mods = (ReactNative as any)?.NativeModules ?? {};
    const FM =
      mods.DCDFileManager ||
      mods.FileManager ||
      mods.RNFSManager ||
      mods.NativeFileSystem;

    const base64: string = await new Promise((resolve, reject) => {
      try {
        const reader = new FileReader();
        reader.onloadend = () => {
          const result = String(reader.result ?? "");
          const comma = result.indexOf(",");
          resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () =>
          reject(reader.error ?? new Error("FileReader failed"));
        reader.readAsDataURL(blob);
      } catch (e) {
        reject(e);
      }
    });

    const safeName =
      filename.replace(/[^\w.\-]+/g, "_") || `ac_${Date.now()}.mp4`;
    const cacheRoot =
      FM?.cacheDirectory ||
      FM?.CachesDirectoryPath ||
      FM?.TemporaryDirectoryPath ||
      "";

    if (typeof FM?.writeFile === "function" && cacheRoot) {
      const path = `${String(cacheRoot).replace(/\/$/, "")}/${safeName}`;
      const bare = path.replace(/^file:\/\//, "");
      await FM.writeFile(bare, base64, "base64");
      return { uri: path.startsWith("file:") ? path : `file://${bare}`, size };
    }
    return null;
  } catch {
    return null;
  }
}

export async function uploadExternal(
  snap: FileSnapshot,
  onProgress?: ProgressCb
): Promise<UploadResult & { host: string }> {
  const r = await uploadToGofile(snap, onProgress);
  return { ...r, host: r.host || "gofile" };
}

export function applyLocalToMedia(
  media: any,
  localUri: string,
  size?: number
): void {
  applyCompressedUri(media, localUri, size);
  media.mimeType = media.mimeType || "video/mp4";
  if (media.filename && !/\.mp4$/i.test(media.filename)) {
    media.filename = withExtension(media.filename, "video/mp4");
  }
}
