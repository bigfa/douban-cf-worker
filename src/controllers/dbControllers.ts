import { Context } from "hono";
import { fetchDoubanObject, fetchDoubanObjects } from "../api";
import { fetchDoubanPoster, readPoster } from "../api/poster";
import { DoubanObject } from "../models";
import { ObjectStatus, ObjectTypes, Bindings } from "../types";

type WorkerContext = Context<{ Bindings: Bindings }>;

type DoubanSubject = {
    id: string;
    title: string;
    card_subtitle: string;
    rating: {
        value: string;
    };
    url: string;
    pubdate?: string[];
    year?: string;
};

type DoubanInterest = {
    subject: DoubanSubject;
    create_time: string;
    status: ObjectStatus;
};

type DoubanInterestResponse = {
    interests: DoubanInterest[];
};

type DoubanObjectResponse = {
    id: string;
    title: string;
    card_subtitle: string;
    rating: {
        value: string;
    };
    url: string;
};

const SELECT_OBJECTS_BY_TYPE_STATUS =
    "SELECT * FROM douban_objects WHERE type = ? AND status = ? ORDER BY create_time DESC LIMIT ? OFFSET ?";
const INSERT_OBJECT =
    "INSERT INTO douban_objects (subject_id, name , card_subtitle, create_time, douban_score,link,type ,status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
const SELECT_OBJECT_BY_SUBJECT_AND_TYPE =
    "SELECT * FROM douban_objects WHERE subject_id = ? AND type = ?";
const UPDATE_OBJECT_POSTER =
    "UPDATE douban_objects SET poster = ? WHERE subject_id = ? AND type = ? AND poster IS NOT ?";
const SELECT_OBJECT_BY_TYPE_AND_SUBJECT =
    "SELECT * FROM douban_objects WHERE type = ? AND subject_id = ?";
const INSERT_OBJECT_WITHOUT_STATUS =
    "INSERT INTO douban_objects (subject_id, name , card_subtitle, douban_score,link,type) VALUES (?, ?, ?, ?, ?, ?)";

const parsePaged = (value: string | undefined, fallback: number): number => {
    const parsed = Number.parseInt(value ?? "", 10);
    return Number.isNaN(parsed) ? fallback : parsed;
};

const toPageSize = (value: number | string): number => {
    const parsed = Number(value);
    return Number.isNaN(parsed) ? 0 : parsed;
};

const posterPath = (type: ObjectTypes, id: string) => `${type}/${id}.jpg`;
// Only validated R2 objects are eligible for direct links from the API.
const cachedPosterKey = (type: ObjectTypes, id: string) =>
    `posters/v2/${posterPath(type, id)}`;

const toObjectPosterUrl = (
    c: WorkerContext,
    type: ObjectTypes,
    object: DoubanObject
): string => {
    const key = cachedPosterKey(type, object.subject_id);
    return object.poster === key
        ? `${c.env.R2DOMAIN}/${key}`
        : `${c.env.WOKRERDOMAIN}/${posterPath(type, object.subject_id)}`;
};

const shouldSkipSubject = (title: string): boolean => {
    return title === "未知电视剧" || title === "未知电影";
};

export const getObjects = async (c: WorkerContext) => {
    const type = (c.req.query("type") as ObjectTypes) || "movie";
    const paged = parsePaged(c.req.query("paged"), 1);
    const status = (c.req.query("status") as ObjectStatus) || "done";
    const pageSize = toPageSize(c.env.PAGESIZE);

    console.log(status);

    const objects = await c.env.DB.prepare(SELECT_OBJECTS_BY_TYPE_STATUS)
        .bind(type, status, pageSize, (paged - 1) * pageSize)
        .all<DoubanObject>();

    console.log(objects.results);

    const results = Array.isArray(objects.results)
        ? objects.results.map((object) => ({
              ...object,
              poster: toObjectPosterUrl(c, type, object),
          }))
        : [];

    return c.json({ results });
};

export const initDB = async (c: WorkerContext) => {
    const paged = parsePaged(c.req.query("paged"), 0);
    const type = (c.req.query("type") as ObjectTypes) || "movie";
    const status = (c.req.query("status") as ObjectStatus) || "done";

    console.log(paged);

    const res = await fetchDoubanObjects(c.env.DBID, type, status, paged);
    const data = (await res.json()) as DoubanInterestResponse;
    const interets = data.interests;

    console.log(type, status, interets.length, paged);

    if (interets.length === 0) {
        return c.text("No more data");
    }

    for (const interet of interets) {
        try {
            console.log(
                interet.subject.id,
                interet.subject.title,
                interet.subject.card_subtitle,
                interet.create_time,
                interet.subject.rating.value,
                interet.subject.url,
                interet.subject.pubdate ? interet.subject.pubdate[0] : "",
                interet.subject.year,
                type
            );

            if (shouldSkipSubject(interet.subject.title)) {
                continue;
            }

            await c.env.DB.prepare(INSERT_OBJECT)
                .bind(
                    interet.subject.id,
                    interet.subject.title,
                    interet.subject.card_subtitle,
                    interet.create_time,
                    interet.subject.rating.value,
                    interet.subject.url,
                    type,
                    interet.status
                )
                .run();
        } catch (err) {
            console.log(err);
            return c.json({ err }, 500);
        }
    }

    return c.text("Synced");
};

const markPosterCached = async (
    c: WorkerContext,
    type: ObjectTypes,
    id: string,
    key: string
) => {
    try {
        await c.env.DB.prepare(UPDATE_OBJECT_POSTER).bind(key, id, type, key).run();
    } catch (error) {
        console.error("Failed to update poster in D1", { key, error });
    }
};

export const fetchDBPoster = async (c: WorkerContext) => {
    const type = (c.req.param("type") as ObjectTypes) || "movie";
    const id = c.req.param("id").replace(/\.jpg$/, "");
    const noStore = { "cache-control": "no-store" };
    if (!id) return c.text("ID not found", 404, noStore);

    const key = cachedPosterKey(type, id);
    const bucket = c.env.DOUBAN_BUCKET;
    try {
        const cached = await bucket.get(key);
        if (cached) {
            await markPosterCached(c, type, id, key);
            const headers = new Headers();
            cached.writeHttpMetadata(headers);
            headers.set("etag", cached.httpEtag);
            return new Response(cached.body, { headers });
        }

        const dbObject = await c.env.DB.prepare(SELECT_OBJECT_BY_SUBJECT_AND_TYPE)
            .bind(id, type)
            .first<DoubanObject>();
        if (!dbObject) return c.text("Not found", 404, noStore);

        let poster = null;
        try {
            const legacy = await bucket.get(posterPath(type, id));
            poster = await readPoster(legacy?.body ?? null);
        } catch (error) {
            console.warn("Failed to read legacy poster from R2", { key, error });
        }
        if (!poster) {
            try {
                poster = await fetchDoubanPoster(type, id);
            } catch (error) {
                console.error("Failed to download Douban poster", { type, id, error });
                return c.text("Poster download failed", 502, noStore);
            }
        }
        if (!poster) return c.text("Poster not found", 404, noStore);

        const { buffer, contentType } = poster;
        const headers = new Headers({ "content-type": contentType });
        try {
            const stored = await bucket.put(key, buffer, {
                httpMetadata: { contentType },
            });
            headers.set("etag", stored.httpEtag);
            await markPosterCached(c, type, id, key);
        } catch (error) {
            console.error("Failed to write poster to R2", { key, error });
            headers.set("cache-control", "no-store");
        }
        return new Response(buffer, { headers });
    } catch (error) {
        console.error("Failed to access poster cache", { key, error });
        return c.text("Poster cache unavailable", 503, noStore);
    }
};

export const fetchDBObject = async (c: WorkerContext) => {
    const type = (c.req.param("type") as ObjectTypes) || "movie";
    const id = c.req.param("id");

    let object = await c.env.DB.prepare(SELECT_OBJECT_BY_TYPE_AND_SUBJECT)
        .bind(type, id)
        .first<DoubanObject>();

    console.log(object);

    if (object === null) {
        const detailResponse = await fetchDoubanObject(type, id);
        const data = (await detailResponse.json()) as DoubanObjectResponse;

        await c.env.DB.prepare(INSERT_OBJECT_WITHOUT_STATUS)
            .bind(
                data.id,
                data.title,
                data.card_subtitle,
                data.rating.value,
                data.url,
                type
            )
            .run();

        object = await c.env.DB.prepare(SELECT_OBJECT_BY_TYPE_AND_SUBJECT)
            .bind(type, id)
            .first<DoubanObject>();

        if (object === null) {
            return c.text("Not found");
        }
    }

    object.poster = toObjectPosterUrl(c, type, object);
    return c.json(object);
};
