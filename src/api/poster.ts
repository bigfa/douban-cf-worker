import { fetchDoubanObject } from "./douban";
import { ObjectTypes } from "../types";

type Poster = {
    buffer: ArrayBuffer;
    contentType: string;
};

type PosterDetails = {
    pic?: { large?: string; normal?: string; small?: string } | null;
};

const MAX_POSTER_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 200;

const getImageContentType = (bytes: Uint8Array): string | null => {
    const startsWith = (signature: number[], offset = 0) =>
        signature.every((byte, index) => bytes[offset + index] === byte);
    const tagAt = (tag: string, offset: number) =>
        startsWith(Array.from(tag, (char) => char.charCodeAt(0)), offset);

    if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
    if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
        return "image/png";
    }
    if (tagAt("GIF87a", 0) || tagAt("GIF89a", 0)) return "image/gif";
    if (tagAt("RIFF", 0) && tagAt("WEBP", 8)) return "image/webp";
    if (tagAt("ftyp", 4) && (tagAt("avif", 8) || tagAt("avis", 8))) return "image/avif";
    return null;
};

export const readPoster = async (
    body: ReadableStream<Uint8Array> | null
): Promise<Poster | null> => {
    if (!body) return null;

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > MAX_POSTER_BYTES) {
                await reader.cancel();
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    const contentType = getImageContentType(bytes);
    return contentType ? { buffer: bytes.buffer, contentType } : null;
};

class UpstreamHttpError extends Error {
    constructor(readonly status: number) {
        super(`Douban responded with HTTP ${status}`);
    }
}

const requestWithRetry = async <T>(
    request: (signal: AbortSignal) => Promise<Response>,
    read: (response: Response) => Promise<T>
): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
        try {
            const response = await request(AbortSignal.timeout(REQUEST_TIMEOUT_MS));
            if (!response.ok) {
                await response.body?.cancel();
                throw new UpstreamHttpError(response.status);
            }
            return await read(response);
        } catch (error) {
            const retryable =
                !(error instanceof UpstreamHttpError) ||
                error.status === 408 ||
                error.status === 429 ||
                error.status >= 500;
            if (attempt > 0 || !retryable) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
};

const isDoubanImageUrl = (source: unknown): source is string => {
    if (typeof source !== "string") return false;

    try {
        const url = new URL(source);
        return url.protocol === "https:" &&
            (url.hostname.endsWith(".doubanio.com") ||
                /^img\d+\.douban\.com$/.test(url.hostname));
    } catch {
        return false;
    }
};

export const fetchDoubanPoster = async (
    type: ObjectTypes,
    id: string
): Promise<Poster | null> => {
    let details: PosterDetails | null;
    try {
        details = await requestWithRetry(
            (signal) => fetchDoubanObject(type, id, signal),
            (response) => response.json<PosterDetails>()
        );
    } catch (error) {
        if (error instanceof UpstreamHttpError && error.status === 404) return null;
        throw error;
    }

    const { large, normal, small } = details?.pic ?? {};
    const urls = new Set([large, normal, small].filter(isDoubanImageUrl));
    if (urls.size === 0) return null;

    let lastError: unknown;
    for (const url of urls) {
        try {
            const poster = await requestWithRetry(
                (signal) =>
                    fetch(url, {
                        headers: { Referer: "https://m.douban.com/" },
                        signal,
                    }),
                (response) => readPoster(response.body)
            );
            if (poster) return poster;
            lastError = new Error("Douban returned an invalid image");
        } catch (error) {
            lastError = error;
        }
    }
    throw new Error("Douban poster download failed", { cause: lastError });
};
