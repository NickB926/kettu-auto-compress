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
  percent: number;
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

function emitProgress(
  onProgress: ProgressCb | undefined,
  phase: string,
  loaded: number,
  total: number,
  started: number
) {
  const t = Math.max(total, 1);
  const percent = Math.min(99, (loaded / t) * 100);
  const elapsed = (Date.now() - started) / 1000;
  const speed = elapsed > 0.25 ? loaded / elapsed : 0;
  const etaSecs = speed > 0 ? Math.max(0, (t - loaded) / speed) : undefined;
  onProgress?.({
    phase,
    percent,
    etaSecs,
    loaded,
    total: t,
  });
}

/** XHR upload with byte progress when the runtime supports it. */
function xhrUpload(
  attempt: UploadAttempt,
  onProgress?: ProgressCb
): Promise<UploadResult> {
  const started = Date.now();
  let lastEmit = 0;

  return new Promise((resolve) => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", attempt.endpoint);
      xhr.timeout = 600_000;

      const bump = (loaded: number, total: number) => {
        const now = Date.now();
        if (now - lastEmit < 300 && loaded < total) return;
        lastEmit = now;
        emitProgress(onProgress, "Uploading to Gofile", loaded, total, started);
      };

      xhr.upload.onprogress = (evt: ProgressEvent) => {
        const total =
          evt.lengthComputable && evt.total > 0
            ? evt.total
            : attempt.knownSize || evt.loaded;
        bump(evt.loaded, total);
      };

      // Some RN builds never fire upload.onprogress — pulse from known size.
      const pulse = setInterval(() => {
        if (attempt.knownSize <= 0) {
          const fake = Math.min(90, ((Date.now() - started) / 1000) * 3);
          bump((fake / 100) * 50_000_000, 50_000_000);
          return;
        }
        // Soft estimate if no real events yet
        const elapsed = (Date.now() - started) / 1000;
        const est = Math.min(
          attempt.knownSize * 0.92,
          elapsed * (attempt.knownSize / 45)
        );
        bump(est, attempt.knownSize);
      }, 700);

      const finish = (result: UploadResult) => {
        clearInterval(pulse);
        resolve(result);
      };

      xhr.onload = () => {
        clearInterval(pulse);
        const text = String(xhr.responseText ?? "");
        const parsed = parseGofileResponse(text, xhr.status);
        if (parsed.link) {
          onProgress?.({
            phase: "Gofile upload complete",
            percent: 100,
            etaSecs: 0,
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

      bump(0, attempt.knownSize || 1);
      xhr.send(attempt.form as any);
    } catch (e: any) {
      resolve({
        link: null,
        host: "gofile",
        error: String(e?.message ?? e),
      });
    }
  });
}

/** fetch() upload — often works on RN when XHR FormData fails. */
async function fetchUpload(
  attempt: UploadAttempt,
  onProgress?: ProgressCb
): Promise<UploadResult> {
  const started = Date.now();
  let tick = 0;
  const pulse = setInterval(() => {
    tick += 1;
    const total = attempt.knownSize || 40 * 1024 * 1024;
    const est = Math.min(total * 0.95, (tick / 40) * total);
    emitProgress(onProgress, "Uploading to Gofile", est, total, started);
  }, 600);

  try {
    onProgress?.({
      phase: "Uploading to Gofile",
      percent: 1,
      total: attempt.knownSize || undefined,
      loaded: 0,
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
        etaSecs: 0,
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
 * Anonymous Gofile upload.
 * Tries URI FormData + blob FormData across global/store endpoints,
 * with XHR then fetch — Discord RN often breaks one of these paths.
 */
export async function uploadToGofile(
  snap: FileSnapshot,
  onProgress?: ProgressCb
): Promise<UploadResult> {
  const filename = withExtension(snap.filename || "upload", snap.mimeType);
  const mime = normalizeMime(snap.mimeType, filename);
  const endpoints = await listGofileEndpoints();

  onProgress?.({
    phase: "Starting Gofile upload",
    percent: 0,
    total: snap.size || undefined,
    loaded: 0,
  });

  const errors: string[] = [];

  // Strategy A: RN file URI parts (cheap, may fail on some Discord builds)
  for (const endpoint of endpoints) {
    const form = new FormData();
    form.append("file", filePart(snap, filename, mime));
    const attempt = {
      endpoint,
      form,
      knownSize: snap.size || 0,
    };

    onProgress?.({
      phase: "Uploading to Gofile",
      percent: 2,
      total: snap.size || undefined,
      loaded: 0,
    });

    let result = await xhrUpload(attempt, onProgress);
    if (result.link) return result;
    errors.push(result.error || "xhr fail");

    // Rebuild form — body may be consumed
    const form2 = new FormData();
    form2.append("file", filePart(snap, filename, mime));
    result = await fetchUpload(
      { endpoint, form: form2, knownSize: snap.size || 0 },
      onProgress
    );
    if (result.link) return result;
    errors.push(result.error || "fetch fail");
  }

  // Strategy B: read local file into a Blob first (more reliable on RN)
  onProgress?.({
    phase: "Reading video for Gofile…",
    percent: 3,
  });
  const local = await readLocalBlob(snap);
  if (local?.blob) {
    const knownSize = local.size || snap.size || 0;
    for (const endpoint of endpoints.slice(0, 2)) {
      const form = new FormData();
      try {
        // Prefer Blob+filename when supported
        form.append("file", local.blob, filename);
      } catch {
        form.append("file", local.blob as any);
      }

      onProgress?.({
        phase: "Uploading to Gofile",
        percent: 5,
        total: knownSize || undefined,
        loaded: 0,
      });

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
    errors.push("could not read local file blob");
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
