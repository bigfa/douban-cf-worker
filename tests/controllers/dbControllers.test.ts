import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/api", () => ({
    fetchDoubanObject: vi.fn(),
    fetchDoubanObjects: vi.fn(),
}));

vi.mock("../../src/api/poster", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/api/poster")>()),
    fetchDoubanPoster: vi.fn(),
}));

import {
    fetchDBObject,
    fetchDBPoster,
    getObjects,
    initDB,
} from "../../src/controllers/dbControllers";
import { fetchDoubanObject, fetchDoubanObjects } from "../../src/api";
import { fetchDoubanPoster } from "../../src/api/poster";

type StatementMock = {
    bind: ReturnType<typeof vi.fn>;
    all: ReturnType<typeof vi.fn>;
    first: ReturnType<typeof vi.fn>;
    run: ReturnType<typeof vi.fn>;
};

const createStatement = (): StatementMock => {
    const statement: StatementMock = {
        bind: vi.fn(),
        all: vi.fn(),
        first: vi.fn(),
        run: vi.fn(),
    };
    statement.bind.mockReturnValue(statement);
    return statement;
};

const jpeg = Uint8Array.from(
    atob(
        "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUF" +
            "BQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhER" +
            "FP/EAEsAAQEAAAAAAAAAAAAAAAAAAAAIAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAA" +
            "AAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAgACAwEiAAIRAAMRAP/a" +
            "AAwDAQACEQMRAD8An8AH/9k="
    ),
    (character) => character.charCodeAt(0)
);

const createR2Object = (
    buffer: ArrayBuffer,
    httpEtag: string,
    contentType?: string
): R2ObjectBody =>
    ({
        body: new Response(buffer).body,
        arrayBuffer: async () => buffer,
        size: buffer.byteLength,
        httpEtag,
        httpMetadata: contentType ? { contentType } : undefined,
        writeHttpMetadata: (headers: Headers) => {
            if (contentType) {
                headers.set("content-type", contentType);
            }
        },
    } as unknown as R2ObjectBody);

const createContext = (options?: {
    query?: Record<string, string | undefined>;
    params?: Record<string, string>;
    envOverrides?: Record<string, unknown>;
}) => {
    const query = options?.query ?? {};
    const params = options?.params ?? {};

    const env = {
        DB: {
            prepare: vi.fn(),
        },
        DOUBAN_BUCKET: {
            get: vi.fn(),
            put: vi.fn(),
        },
        DOMAIN: "https://domain.example.com",
        DBID: "1000",
        R2DOMAIN: "https://r2.example.com",
        WOKRERDOMAIN: "https://worker.example.com",
        PAGESIZE: 40,
        TYPES: "movie,book,music,game,drama",
        TOKEN: "token",
        STATUSES: "done,mark,doing",
        ...(options?.envOverrides ?? {}),
    };

    const context = {
        req: {
            query: (name: string) => query[name],
            param: (name: string) => params[name],
        },
        env,
        json: (data: unknown, status?: number) =>
            new Response(JSON.stringify(data), {
                status: status ?? 200,
                headers: {
                    "content-type": "application/json",
                },
            }),
        text: (data: string, status?: number) =>
            new Response(data, {
                status: status ?? 200,
            }),
    };

    return context as any;
};

describe("dbControllers.getObjects", () => {
    it("uses default query values and maps poster URLs", async () => {
        const statement = createStatement();
        statement.all.mockResolvedValue({
            results: [
                {
                    subject_id: "1",
                    name: "n1",
                    card_subtitle: "c1",
                    create_time: "1",
                    douban_score: "9",
                    link: "l1",
                    type: "movie",
                    poster: "posters/v2/movie/1.jpg",
                    pubdate: "",
                    year: "",
                    status: "done",
                },
                {
                    subject_id: "2",
                    name: "n2",
                    card_subtitle: "c2",
                    create_time: "2",
                    douban_score: "8",
                    link: "l2",
                    type: "movie",
                    poster: "movie/2.jpg",
                    pubdate: "",
                    year: "",
                    status: "done",
                },
            ],
        });

        const c = createContext();
        c.env.DB.prepare.mockReturnValue(statement);

        const response = await getObjects(c);
        const payload = (await response.json()) as { poster: string };

        expect(c.env.DB.prepare).toHaveBeenCalledTimes(1);
        expect(statement.bind).toHaveBeenCalledWith("movie", "done", 40, 0);
        expect(payload).toEqual({
            results: [
                expect.objectContaining({
                    subject_id: "1",
                    poster: "https://r2.example.com/posters/v2/movie/1.jpg",
                }),
                expect.objectContaining({
                    subject_id: "2",
                    poster: "https://worker.example.com/movie/2.jpg",
                }),
            ],
        });
    });

    it("applies paged/type/status query values", async () => {
        const statement = createStatement();
        statement.all.mockResolvedValue({ results: [] });

        const c = createContext({
            query: {
                type: "book",
                status: "mark",
                paged: "3",
            },
        });
        c.env.DB.prepare.mockReturnValue(statement);

        await getObjects(c);

        expect(statement.bind).toHaveBeenCalledWith("book", "mark", 40, 80);
    });
});

describe("dbControllers.initDB", () => {
    it("returns No more data when interests are empty", async () => {
        vi.mocked(fetchDoubanObjects).mockResolvedValue(
            new Response(
                JSON.stringify({
                    interests: [],
                })
            )
        );

        const c = createContext();
        const response = await initDB(c);

        expect(await response.text()).toBe("No more data");
    });

    it("inserts valid interests and skips unknown titles", async () => {
        vi.mocked(fetchDoubanObjects).mockResolvedValue(
            new Response(
                JSON.stringify({
                    interests: [
                        {
                            subject: {
                                id: "100",
                                title: "未知电影",
                                card_subtitle: "s1",
                                rating: { value: "0" },
                                url: "u1",
                            },
                            create_time: "1",
                            status: "done",
                        },
                        {
                            subject: {
                                id: "200",
                                title: "正常标题",
                                card_subtitle: "s2",
                                rating: { value: "8.8" },
                                url: "u2",
                            },
                            create_time: "2",
                            status: "doing",
                        },
                    ],
                })
            )
        );

        const insertStmt = createStatement();
        insertStmt.run.mockResolvedValue({});

        const c = createContext();
        c.env.DB.prepare.mockReturnValue(insertStmt);

        const response = await initDB(c);

        expect(c.env.DB.prepare).toHaveBeenCalledTimes(1);
        expect(insertStmt.bind).toHaveBeenCalledWith(
            "200",
            "正常标题",
            "s2",
            "2",
            "8.8",
            "u2",
            "movie",
            "doing"
        );
        expect(await response.text()).toBe("Synced");
    });
});

describe("dbControllers.fetchDBObject", () => {
    it.each([
        ["", "https://worker.example.com/movie/300.jpg"],
        ["movie/300.jpg", "https://worker.example.com/movie/300.jpg"],
        [
            "posters/v2/movie/300.jpg",
            "https://r2.example.com/posters/v2/movie/300.jpg",
        ],
    ])("maps the stored poster key %j to %s", async (poster, expectedUrl) => {
        const selectStmt = createStatement();
        selectStmt.first.mockResolvedValue({
            subject_id: "300",
            name: "title",
            card_subtitle: "subtitle",
            create_time: "1",
            douban_score: "8",
            link: "link",
            type: "movie",
            poster,
            pubdate: "",
            year: "",
            status: "done",
        });

        const c = createContext({
            params: {
                type: "movie",
                id: "300",
            },
        });
        c.env.DB.prepare.mockReturnValue(selectStmt);

        const response = await fetchDBObject(c);
        const payload = (await response.json()) as { poster: string };

        expect(payload.poster).toBe(expectedUrl);
        expect(fetchDoubanObject).not.toHaveBeenCalled();
    });

    it("fetches and inserts object when missing in DB", async () => {
        const selectMissingStmt = createStatement();
        selectMissingStmt.first.mockResolvedValueOnce(null);

        const insertStmt = createStatement();
        insertStmt.run.mockResolvedValue({});

        const selectAfterInsertStmt = createStatement();
        selectAfterInsertStmt.first.mockResolvedValue({
            subject_id: "500",
            name: "name",
            card_subtitle: "subtitle",
            create_time: "",
            douban_score: "9.1",
            link: "https://douban.com/subject/500",
            type: "book",
            poster: "",
            pubdate: "",
            year: "",
            status: "",
        });

        const c = createContext({
            params: {
                type: "book",
                id: "500",
            },
        });
        c.env.DB.prepare
            .mockReturnValueOnce(selectMissingStmt)
            .mockReturnValueOnce(insertStmt)
            .mockReturnValueOnce(selectAfterInsertStmt);

        vi.mocked(fetchDoubanObject).mockResolvedValue(
            new Response(
                JSON.stringify({
                    id: "500",
                    title: "name",
                    card_subtitle: "subtitle",
                    rating: { value: "9.1" },
                    url: "https://douban.com/subject/500",
                })
            )
        );

        const response = await fetchDBObject(c);
        const payload = (await response.json()) as { poster: string };

        expect(insertStmt.bind).toHaveBeenCalledWith(
            "500",
            "name",
            "subtitle",
            "9.1",
            "https://douban.com/subject/500",
            "book"
        );
        expect(payload.poster).toBe("https://worker.example.com/book/500.jpg");
    });
});

describe("dbControllers.fetchDBPoster", () => {
    const legacyKey = "music/888.jpg";
    const posterKey = `posters/v2/${legacyKey}`;
    const image = { buffer: jpeg.buffer, contentType: "image/jpeg" };

    const setupPosterRequest = () => {
        const c = createContext({
            params: {
                type: "music",
                id: "888.jpg",
            },
        });
        const selectStmt = createStatement();
        selectStmt.first.mockResolvedValue({ subject_id: "888" });
        const updateStmt = createStatement();
        updateStmt.run.mockResolvedValue({ success: true });
        c.env.DB.prepare.mockImplementation((sql: string) =>
            sql.startsWith("SELECT") ? selectStmt : updateStmt
        );
        c.env.DOUBAN_BUCKET.get.mockResolvedValue(null);
        c.env.DOUBAN_BUCKET.put.mockResolvedValue({ httpEtag: '"stored-etag"' });
        vi.mocked(fetchDoubanPoster).mockResolvedValue(image);
        return { c, selectStmt, updateStmt };
    };

    it("serves a versioned R2 cover and repairs its database pointer", async () => {
        const { c, updateStmt } = setupPosterRequest();
        c.env.DOUBAN_BUCKET.get.mockResolvedValueOnce(
            createR2Object(jpeg.buffer, '"cached-etag"', "image/jpeg")
        );

        const response = await fetchDBPoster(c);

        expect(c.env.DOUBAN_BUCKET.get).toHaveBeenCalledExactlyOnceWith(
            posterKey
        );
        expect(fetchDoubanPoster).not.toHaveBeenCalled();
        expect(updateStmt.bind).toHaveBeenCalledWith(
            posterKey,
            "888",
            "music",
            posterKey
        );
        expect(response.headers.get("etag")).toBe('"cached-etag"');
        expect(response.headers.get("content-type")).toBe("image/jpeg");
        expect(await response.arrayBuffer()).toEqual(jpeg.buffer);
    });

    it("writes a downloaded cover and its metadata before publishing the R2 URL", async () => {
        const { c, updateStmt } = setupPosterRequest();
        c.env.DOUBAN_BUCKET.put.mockImplementation(async () => {
            expect(updateStmt.run).not.toHaveBeenCalled();
            return { httpEtag: '"stored-etag"' };
        });

        const response = await fetchDBPoster(c);

        expect(fetchDoubanPoster).toHaveBeenCalledWith("music", "888");
        expect(c.env.DOUBAN_BUCKET.put).toHaveBeenCalledExactlyOnceWith(
            posterKey,
            jpeg.buffer,
            { httpMetadata: { contentType: "image/jpeg" } }
        );
        expect(updateStmt.bind).toHaveBeenCalledWith(
            posterKey,
            "888",
            "music",
            posterKey
        );
        expect(c.env.DOUBAN_BUCKET.get.mock.calls).toEqual([
            [posterKey],
            [legacyKey],
        ]);
        expect(response.headers.get("etag")).toBe('"stored-etag"');
        expect(response.headers.get("content-type")).toBe("image/jpeg");
        expect(await response.arrayBuffer()).toEqual(jpeg.buffer);
    });

    it("migrates a valid legacy cover with no R2 content type", async () => {
        const { c, updateStmt } = setupPosterRequest();
        c.env.DOUBAN_BUCKET.get
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(createR2Object(jpeg.buffer, '"legacy-etag"'));

        const response = await fetchDBPoster(c);

        expect(fetchDoubanPoster).not.toHaveBeenCalled();
        expect(c.env.DOUBAN_BUCKET.put).toHaveBeenCalledExactlyOnceWith(
            posterKey,
            jpeg.buffer,
            { httpMetadata: { contentType: "image/jpeg" } }
        );
        expect(updateStmt.run).toHaveBeenCalledOnce();
        expect(await response.arrayBuffer()).toEqual(jpeg.buffer);
    });

    it("downloads a replacement for an HTML error saved under the legacy key", async () => {
        const { c } = setupPosterRequest();
        const html = await new Response(
            `<html>${"Upstream error ".repeat(8)}</html>`
        ).arrayBuffer();
        c.env.DOUBAN_BUCKET.get
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(createR2Object(html, '"bad-etag"'));

        const response = await fetchDBPoster(c);

        expect(fetchDoubanPoster).toHaveBeenCalledExactlyOnceWith(
            "music",
            "888"
        );
        expect(c.env.DOUBAN_BUCKET.put).toHaveBeenCalledExactlyOnceWith(
            posterKey,
            jpeg.buffer,
            { httpMetadata: { contentType: "image/jpeg" } }
        );
        expect(await response.arrayBuffer()).toEqual(jpeg.buffer);
    });

    it("serves the cover without publishing an R2 URL when the R2 write fails", async () => {
        const { c, updateStmt } = setupPosterRequest();
        c.env.DOUBAN_BUCKET.put.mockRejectedValueOnce(
            new Error("R2 unavailable")
        );

        const response = await fetchDBPoster(c);

        expect(updateStmt.run).not.toHaveBeenCalled();
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/jpeg");
        expect(await response.arrayBuffer()).toEqual(jpeg.buffer);
    });

    it("serves a stored cover when D1 fails and repairs the pointer on the next request", async () => {
        const { c, updateStmt } = setupPosterRequest();
        updateStmt.run.mockRejectedValueOnce(new Error("D1 unavailable"));

        const firstResponse = await fetchDBPoster(c);
        c.env.DOUBAN_BUCKET.get.mockResolvedValueOnce(
            createR2Object(jpeg.buffer, '"stored-etag"', "image/jpeg")
        );
        const secondResponse = await fetchDBPoster(c);

        expect(await firstResponse.arrayBuffer()).toEqual(jpeg.buffer);
        expect(await secondResponse.arrayBuffer()).toEqual(jpeg.buffer);
        expect(updateStmt.run).toHaveBeenCalledTimes(2);
        expect(fetchDoubanPoster).toHaveBeenCalledOnce();
        expect(c.env.DOUBAN_BUCKET.put).toHaveBeenCalledOnce();
    });

    it("returns 502 without caching when the upstream request fails", async () => {
        const { c, updateStmt } = setupPosterRequest();
        vi.mocked(fetchDoubanPoster).mockRejectedValueOnce(
            new Error("Upstream unavailable")
        );

        const response = await fetchDBPoster(c);

        expect(response.status).toBe(502);
        expect(c.env.DOUBAN_BUCKET.put).not.toHaveBeenCalled();
        expect(updateStmt.run).not.toHaveBeenCalled();
    });

    it("returns 404 without downloading a cover for a missing database entry", async () => {
        const { c, selectStmt } = setupPosterRequest();
        selectStmt.first.mockResolvedValueOnce(null);

        const response = await fetchDBPoster(c);

        expect(response.status).toBe(404);
        expect(fetchDoubanPoster).not.toHaveBeenCalled();
        expect(c.env.DOUBAN_BUCKET.put).not.toHaveBeenCalled();
    });

    it("returns ID not found when jpg id becomes empty", async () => {
        const c = createContext({
            params: {
                type: "movie",
                id: ".jpg",
            },
        });

        const response = await fetchDBPoster(c);
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("ID not found");
    });
});
