import { describe, expect, it, vi } from "vitest";
import { fetchDoubanObject } from "../../src/api/douban";
import { fetchDoubanPoster } from "../../src/api/poster";

vi.mock("../../src/api/douban", () => ({
    fetchDoubanObject: vi.fn(),
}));

const large = "https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg";
const small = "https://img9.douban.com/view/photo/s_ratio_poster/public/p2.jpg";
const jpeg = Uint8Array.from(
    atob(
        "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJ" +
        "CAgICAkJCgoKDAwLCw4ODhERFP/EAEoAAQAAAAAAAAAAAAAAAAAAAAABAQAAAAAAAAAAAAAAAAAAAAAQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAA" +
        "AAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwAAD//Z"
    ),
    (character) => character.charCodeAt(0)
);
const decodedJpeg = { buffer: jpeg.buffer, contentType: "image/jpeg" };

const image = (contentType = "image/jpeg") =>
    new Response(jpeg, { headers: { "Content-Type": contentType } });

const mockImageFetch = () =>
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected cover request"));

const requestedUrls = (mock: ReturnType<typeof mockImageFetch>) =>
    mock.mock.calls.map(([input]) =>
        input instanceof Request ? input.url : String(input)
    );

describe("fetchDoubanPoster", () => {
    it("preserves a signed CDN URL and identifies JPEG bytes from a generic content type", async () => {
        const signed = `${large}?expires=1810000000&sig=a%2fb+Z&sig=x%20y`;
        vi.mocked(fetchDoubanObject).mockResolvedValue(
            Response.json({ pic: { large: signed } })
        );
        const fetchMock = mockImageFetch().mockResolvedValueOnce(
            image("application/octet-stream")
        );

        const poster = await fetchDoubanPoster("movie", "1");

        expect(fetchDoubanObject).toHaveBeenCalledWith("movie", "1", expect.any(AbortSignal));
        expect(requestedUrls(fetchMock)).toEqual([signed]);
        const [input, init] = fetchMock.mock.calls[0];
        const headers = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined)
        );
        expect(headers.get("Referer")).toBe("https://m.douban.com/");
        expect(poster).toEqual(decodedJpeg);
    });

    it.each([
        {
            failure: "a network error",
            response: async () => {
                throw new TypeError("connection reset");
            },
        },
        {
            failure: "an upstream 522",
            response: async () => new Response("Origin timeout", { status: 522 }),
        },
        {
            failure: "an interrupted response body",
            response: async () => {
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.error(new TypeError("connection interrupted"));
                    },
                });
                return new Response(stream, { headers: { "Content-Type": "image/jpeg" } });
            },
        },
    ])("retries the same large cover after $failure", async ({ response }) => {
        vi.mocked(fetchDoubanObject).mockResolvedValue(Response.json({ pic: { large, small } }));
        const fetchMock = mockImageFetch()
            .mockImplementationOnce(response)
            .mockResolvedValueOnce(image());

        await expect(fetchDoubanPoster("movie", "1")).resolves.toEqual(decodedJpeg);
        expect(requestedUrls(fetchMock)).toEqual([large, large]);
    });

    it("uses the small cover after the large variant exhausts its retry", async () => {
        vi.mocked(fetchDoubanObject).mockResolvedValue(Response.json({ pic: { large, small } }));
        const fetchMock = mockImageFetch()
            .mockResolvedValueOnce(new Response("Rate limited", { status: 429 }))
            .mockResolvedValueOnce(new Response("Timeout", { status: 408 }))
            .mockResolvedValueOnce(image());

        await expect(fetchDoubanPoster("movie", "1")).resolves.toEqual(decodedJpeg);
        expect(requestedUrls(fetchMock)).toEqual([large, large, small]);
    });

    it("rejects an HTML error page labeled as a JPEG and falls back to the small cover", async () => {
        vi.mocked(fetchDoubanObject).mockResolvedValue(Response.json({ pic: { large, small } }));
        const fetchMock = mockImageFetch()
            .mockResolvedValueOnce(new Response("<html>Access denied</html>", {
                headers: { "Content-Type": "image/jpeg" },
            }))
            .mockResolvedValueOnce(image());

        await expect(fetchDoubanPoster("movie", "1")).resolves.toEqual(decodedJpeg);
        expect(requestedUrls(fetchMock)).toEqual([large, small]);
    });

    it.each([undefined, "https://images.example.com/cover.jpg"])(
        "uses the normal variant when large is unavailable or outside the Douban CDN (%s)",
        async (unavailableLarge) => {
            const normal = "https://img2.doubanio.com/view/photo/m/public/p3.jpg";
            vi.mocked(fetchDoubanObject).mockResolvedValue(
                Response.json({ pic: { large: unavailableLarge, normal, small } })
            );
            const fetchMock = mockImageFetch().mockResolvedValueOnce(image());

            await expect(fetchDoubanPoster("movie", "1")).resolves.toEqual(decodedJpeg);
            expect(requestedUrls(fetchMock)).toEqual([normal]);
        }
    );

    it("rejects an empty image when no fallback is available", async () => {
        vi.mocked(fetchDoubanObject).mockResolvedValue(Response.json({ pic: { large } }));
        const fetchMock = mockImageFetch().mockResolvedValueOnce(new Response(null, {
            headers: { "Content-Type": "image/jpeg" },
        }));

        await expect(fetchDoubanPoster("movie", "1")).rejects.toThrow();
        expect(requestedUrls(fetchMock)).toEqual([large]);
    });

    it("rejects a streamed image over the 8 MiB limit", async () => {
        vi.mocked(fetchDoubanObject).mockResolvedValue(Response.json({ pic: { large } }));
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(jpeg);
                controller.enqueue(new Uint8Array(8 * 1024 * 1024));
                controller.close();
            },
        });
        mockImageFetch().mockResolvedValueOnce(new Response(body, {
            headers: { "Content-Type": "image/jpeg" },
        }));

        await expect(fetchDoubanPoster("movie", "1")).rejects.toThrow();
    });

    it.each([
        { result: "no cover", detail: () => Response.json({}) },
        { result: "a missing subject", detail: () => new Response(null, { status: 404 }) },
    ])("returns null for $result", async ({ detail }) => {
        vi.mocked(fetchDoubanObject).mockResolvedValue(detail());
        const fetchMock = mockImageFetch();

        await expect(fetchDoubanPoster("movie", "1")).resolves.toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("surfaces a failed detail request without making an image request", async () => {
        vi.mocked(fetchDoubanObject).mockImplementation(async () => new Response(null, { status: 503 }));
        const fetchMock = mockImageFetch();

        await expect(fetchDoubanPoster("movie", "1")).rejects.toThrow();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
