import {afterEach, describe, expect, it} from "vitest";
import {database, DB_NAME, type SubtitleRecord} from "../../src/storage/database";
import {subtitleRepository} from "../../src/storage/subtitle-repository";

const OLD_RECORD: SubtitleRecord = {
    id: "old-v1",
    videoKey: "video-v1",
    code: "ABC-123",
    providerId: "local",
    title: "old.srt",
    format: "srt",
    rawBlob: {size: 5} as unknown as Blob,
    encoding: "utf-8",
    cues: [],
    cueCount: 0,
    createdAt: 1,
    lastUsedAt: 2,
    parserVersion: 1,
};

function openV1Database(): Promise<void> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onerror = () => reject(request.error);
        request.onupgradeneeded = () => {
            const db = request.result;
            const subtitles = db.createObjectStore("subtitles", {keyPath: "id"});
            subtitles.createIndex("videoKey", "videoKey", {unique: false});
            subtitles.createIndex("code", "code", {unique: false});
            subtitles.createIndex("providerId", "providerId", {unique: false});
            subtitles.createIndex("lastUsedAt", "lastUsedAt", {unique: false});
            subtitles.createIndex("checksum", "checksum", {unique: false});
            db.createObjectStore("videoRecords", {keyPath: "videoKey"});
            db.createObjectStore("settings", {keyPath: "key"});
        };
        request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction("subtitles", "readwrite");
            tx.objectStore("subtitles").put(OLD_RECORD);
            tx.oncomplete = () => {
                db.close();
                resolve();
            };
            tx.onerror = () => reject(tx.error);
        };
    });
}

afterEach(async () => {
    await database.close();
});

describe("IndexedDB v1 -> v2 迁移", () => {
    it("升级时把旧字幕投影到 subtitleMeta，不丢失原始记录", async () => {
        await database.close();
        await new Promise<void>((resolve) => {
            const request = indexedDB.deleteDatabase(DB_NAME);
            request.onsuccess = () => resolve();
            request.onerror = () => resolve();
            request.onblocked = () => resolve();
        });
        await openV1Database();

        await database.open();
        const metadata = await subtitleRepository.getAllMetadata();
        expect(metadata).toHaveLength(1);
        expect(metadata[0].id).toBe("old-v1");
        expect(metadata[0].size).toBe(5);
        expect(metadata[0].parserVersion).toBe(1);

        const original = await subtitleRepository.getById("old-v1");
        expect(original?.title).toBe("old.srt");
    });
});
