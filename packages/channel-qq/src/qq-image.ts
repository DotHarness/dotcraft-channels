import { getImageUrl, isActionOk, type OneBotMessageSegment, type OneBotReverseWsServer } from "./onebot.js";

const MAX_INBOUND_BYTES = 64 * 1024 * 1024;

type QQImage = { bytes: Buffer; mediaType: string };

function imageMediaType(bytes: Buffer): string | undefined {
  if (bytes.toString("hex", 0, 8) === "89504e470d0a1a0a") return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const header = bytes.toString("latin1", 0, 12);
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.endsWith("WEBP") && header.length === 12) return "image/webp";
  return undefined;
}

async function fetchImage(url: string, deadline: number, maxBytes: number): Promise<QQImage | undefined> {
  const remaining = deadline - Date.now();
  if (remaining <= 0 || !/^https?:\/\//i.test(url)) return undefined;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(remaining) });
    if (!response.body) return undefined;
    if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) {
      await response.body.cancel();
      return undefined;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) return undefined;
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, size);
    const mediaType = imageMediaType(bytes);
    return mediaType ? { bytes, mediaType } : undefined;
  } catch {
    return undefined;
  }
}

export async function downloadQQImage(
  server: Pick<OneBotReverseWsServer, "sendAction">,
  segment: OneBotMessageSegment,
  deadline: number,
  maxBytes = MAX_INBOUND_BYTES,
): Promise<QQImage | undefined> {
  const url = getImageUrl(segment);
  if (url) {
    const image = await fetchImage(url, deadline, maxBytes);
    if (image) return image;
  }

  const file = segment.data?.file;
  const remaining = deadline - Date.now();
  if (remaining <= 0 || typeof file !== "string" || !/^[\w-][\w.-]*$/.test(file)) return undefined;
  try {
    const response = await server.sendAction({ action: "get_image", params: { file } }, remaining);
    if (!isActionOk(response)) return undefined;
    const data = response.data as { url?: string; file?: string } | undefined;
    const resolved = data?.url || data?.file;
    if (resolved && resolved !== url) return await fetchImage(resolved, deadline, maxBytes);
  } catch {
    return undefined;
  }
}
