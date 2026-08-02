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
  phase: string;
  /** 0–100 when measured; ignore when indeterminate */
  percent: number;
  /** No real byte progress yet — UI should show elapsed time only */
  indeterminate?: boolean;
  etaSecs?: number;
  elapsedSecs?: number;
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
  if (mime.includes("quicktime") || mime.includes("mov"))
    return `${filename}.mov`;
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

export function formatProgressBar(percent: number, width = 10): string {
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((p / 100) * width);
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}] ${p}%`;
}

export function formatEta(etaSecs?: number): string {
  if (etaSecs == null || !Number.isFinite(etaSecs)) return "";
  if (etaSecs < 1) return "~0s";
  if (etaSecs < 60) return `~${Math.ceil(etaSecs)}s`;
  const m = Math.floor(etaSecs / 60);
  const s = Math.ceil(etaSecs % 60);
  return `~${m}m${s}s`;
}

async function listGofileEndpoints(): Promise<string[]> {
  const urls = ["https://upload.gofile.io/uploadfile"];
  try {
    const res = await fetch("https://api.gofile.io/servers");
    const json = await res.json().catch(() => null);
    const servers = json?.data?.servers;
    if (Array.isArray(servers)) {
      for (const s of servers.slice(0, 4)) {
        const name = s?.name;
        if (typeof name === "string" && name) {
          urls.push(`https://${name}.gofile.io/contents/uploadfile`);
        }
      }
    }
  } catch {}
  return [...new Set(urls)];
}

function parseGofileResponse(
  text: string,
  status: number
): UploadResult {
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {}

  const page =
    cleanHostedUrl(json?.data?.downloadPage) ||
    cleanHostedUrl(json?.data?.download_page) ||
    cleanHostedUrl(json?.downloadPage);

  if ((json?.status === "ok" || status === 200) && page) {
    return { link: page, host: "gofile" };
  }

  if (status < 200 || status >= 300) {
    return {
      link: null,
      host: "gofile",
      error: `Gofile HTTP ${status}: ${(text || "").slice(0, 100)}`,
    };
  }

  return {
    link: null,
    host: "gofile",
    error: `Gofile: ${json?.status || "bad response"} ${(text || "").slice(0, 80)}`,
  };
}

async function readLocalBlob(
  snap: FileSnapshot
): Promise<{ blob: any; size: number } | null> {
  try {
    const res = await fetch(snap.uri);
    if (!res.ok) return null;
    const blob: any = await res.blob();
    const size = Number(blob?.size ?? snap.size ?? 0);
    return { blob, size };
  } catch {
    return null;
  }
}

type UploadAttempt = {
  endpoint: string;
  form: FormData;
  knownSize: number;
};

/** Smooth ETA from recent upload speed (bytes/sec). */
function createSpeedTracker() {
  let ema = 0;
  let lastLoaded = 0;
  let lastAt = 0;
  return {
    sample(loaded: number, now = Date.now()) {
      if (lastAt > 0 && now > lastAt) {
        const dt = (now - lastAt) / 1000;
        const dBytes = loaded - lastLoaded;
        if (dt > 0.05 && dBytes >= 0) {
          const inst = dBytes / dt;
          ema = ema > 0 ? ema * 0.7 + inst * 0.3 : inst;
        }
      }
      lastLoaded = loaded;
      lastAt = now;
      return ema;
    },
    eta(remaining: number) {
      if (ema <= 1024) return undefined; // wait until we have ~1KB/s signal
      return Math.max(0, remaining / ema);
    },
  };
}

/**
 * XHR upload — percent/ETA only from real upload.onprogress events.
 * No fake timers inventing progress.
 */
function xhrUpload(
  attempt: UploadAttempt,
  onProgress?: ProgressCb
): Promise<UploadResult> {
  const started = Date.now();
  let lastEmit = 0;
  let sawRealProgress = false;
  const speed = createSpeedTracker();

  return new Promise((resolve) => {
    let elapsedTimer: ReturnType<typeof setInterval> | null = null;

    try {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", attempt.endpoint);
      xhr.timeout = 600_000;

      // Until first real byte event: honest "still working" (elapsed only).
      elapsedTimer = setInterval(() => {
        if (sawRealProgress) return;
        onProgress?.({
          phase: "Uploading to Gofile",
          percent: 0,
          indeterminate: true,
          elapsedSecs: (Date.now() - started) / 1000,
          total: attempt.knownSize || undefined,
          loaded: 0,
        });
      }, 1000);

      xhr.upload.onprogress = (evt: ProgressEvent) => {
        const total =
          evt.lengthComputable && evt.total > 0
            ? evt.total
            : attempt.knownSize > 0
              ? attempt.knownSize
              : 0;
        if (total <= 0 && evt.loaded <= 0) return;

        sawRealProgress = true;
        const now = Date.now();
        if (now - lastEmit < 250 && evt.loaded < total) return;
        lastEmit = now;

        const useTotal = total > 0 ? total : Math.max(evt.loaded, 1);
        const loaded = Math.min(evt.loaded, useTotal);
        speed.sample(loaded, now);
        const remaining = Math.max(0, useTotal - loaded);
        const percent = Math.min(99, (loaded / useTotal) * 100);

        onProgress?.({
          phase: "Uploading to Gofile",
          percent,
          indeterminate: false,
          etaSecs: speed.eta(remaining),
          elapsedSecs: (now - started) / 1000,
          loaded,
          total: useTotal,
        });
      };

      const finish = (result: UploadResult) => {
        if (elapsedTimer) clearInterval(elapsedTimer);
        resolve(result);
      };

      xhr.onload = () => {
        const text = String(xhr.responseText ?? "");
        const parsed = parseGofileResponse(text, xhr.status);
        if (parsed.link) {
          onProgress?.({
            phase: "Gofile upload complete",
            percent: 100,
            indeterminate: false,
            etaSecs: 0,
            elapsedSecs: (Date.now() - started) / 1000,
            loaded: attempt.knownSize || undefined,
            total: attempt.knownSize || undefined,
          });
        }
        finish(parsed);
      };
      xhr.onerror = () =>
        finish({
          link: null,
          host: "gofile",
          error: `Gofile network error (${attempt.endpoint.replace("https://", "")})`,
        });
      xhr.ontimeout = () =>
        finish({
          link: null,
          host: "gofile",
          error: "Gofile upload timed out",
        });

      onProgress?.({
        phase: "Uploading to Gofile",
        percent: 0,
        indeterminate: true,
        elapsedSecs: 0,
        total: attempt.knownSize || undefined,
        loaded: 0,
      });
      xhr.send(attempt.form as any);
    } catch (e: any) {
      if (elapsedTimer) clearInterval(elapsedTimer);
      resolve({
        link: null,
        host: "gofile",
        error: String(e?.message ?? e),
      });
    }
  });
}

/**
 * fetch() has no upload progress on RN — show elapsed time only (no fake %).
 */
async function fetchUpload(
  attempt: UploadAttempt,
  onProgress?: ProgressCb
): Promise<UploadResult> {
  const started = Date.now();
  const pulse = setInterval(() => {
    onProgress?.({
      phase: "Uploading to Gofile",
      percent: 0,
      indeterminate: true,
      elapsedSecs: (Date.now() - started) / 1000,
      total: attempt.knownSize || undefined,
    });
  }, 1000);

  try {
    onProgress?.({
      phase: "Uploading to Gofile",
      percent: 0,
      indeterminate: true,
      elapsedSecs: 0,
      total: attempt.knownSize || undefined,
    });
    const res = await fetch(attempt.endpoint, {
      method: "POST",
      body: attempt.form,
    } as any);
    const text = await res.text();
    clearInterval(pulse);
    const parsed = parseGofileResponse(text, res.status);
    if (parsed.link) {
      onProgress?.({
        phase: "Gofile upload complete",
        percent: 100,
        indeterminate: false,
        etaSecs: 0,
        elapsedSecs: (Date.now() - started) / 1000,
      });
    }
    return parsed;
  } catch (e: any) {
    clearInterval(pulse);
    return {
      link: null,
      host: "gofile",
      error: `Gofile fetch error: ${String(e?.message ?? e).slice(0, 80)}`,
    };
  }
}

/**
 * Prefer reading the file to a Blob then XHR (real byte progress).
 * Fall back to URI FormData / fetch if needed.
 */
export async function uploadToGofile(
  snap: FileSnapshot,
  onProgress?: ProgressCb
): Promise<UploadResult> {
  const filename = withExtension(snap.filename || "upload", snap.mimeType);
  const mime = normalizeMime(snap.mimeType, filename);
  const endpoints = await listGofileEndpoints();
  const errors: string[] = [];

  onProgress?.({
    phase: "Preparing Gofile upload",
    percent: 0,
    indeterminate: true,
    elapsedSecs: 0,
  });

  // Best path for accurate progress: Blob + XHR
  onProgress?.({
    phase: "Reading video…",
    percent: 0,
    indeterminate: true,
    elapsedSecs: 0,
  });
  const local = await readLocalBlob(snap);
  if (local?.blob) {
    const knownSize = local.size || snap.size || 0;
    for (const endpoint of endpoints.slice(0, 3)) {
      const form = new FormData();
      try {
        form.append("file", local.blob, filename);
      } catch {
        form.append("file", local.blob as any);
      }

      let result = await xhrUpload(
        { endpoint, form, knownSize },
        onProgress
      );
      if (result.link) return result;
      errors.push(result.error || "blob-xhr fail");

      const form2 = new FormData();
      try {
        form2.append("file", local.blob, filename);
      } catch {
        form2.append("file", local.blob as any);
      }
      result = await fetchUpload(
        { endpoint, form: form2, knownSize },
        onProgress
      );
      if (result.link) return result;
      errors.push(result.error || "blob-fetch fail");
    }
  } else {
    errors.push("could not read local file");
  }

  // Fallback: URI FormData (progress may stay indeterminate)
  for (const endpoint of endpoints.slice(0, 2)) {
    const form = new FormData();
    form.append("file", filePart(snap, filename, mime));
    let result = await xhrUpload(
      { endpoint, form, knownSize: snap.size || 0 },
      onProgress
    );
    if (result.link) return result;
    errors.push(result.error || "uri-xhr fail");

    const form2 = new FormData();
    form2.append("file", filePart(snap, filename, mime));
    result = await fetchUpload(
      { endpoint, form: form2, knownSize: snap.size || 0 },
      onProgress
    );
    if (result.link) return result;
    errors.push(result.error || "uri-fetch fail");
  }

  return {
    link: null,
    host: "gofile",
    error: errors.filter(Boolean).slice(-2).join(" | ") || "Gofile failed",
  };
}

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
