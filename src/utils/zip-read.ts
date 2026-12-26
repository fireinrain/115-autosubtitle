/**
 * ZIP 读取：解析中央目录并按需用浏览器原生 DecompressionStream("deflate-raw") 解压。
 *
 * 不以本地文件头里的 compressed size 为准：带 data descriptor（general purpose bit 3）的 ZIP
 * 本地头中的压缩大小是 0，只有中央目录里的值可靠（AVSubtitles 的下载包就是这种结构）。
 * 同时限制条目数和解压后总字节数，防止压缩炸弹。
 */

export interface ZipFileEntry {
    name: string;
    data: Uint8Array;
}

export interface ReadZipOptions {
    /** 最多允许的条目数，默认 64。 */
    maxEntries?: number;
    /** 解压后允许的总字节数，默认 16 MB。 */
    maxTotalBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

export async function transformBytes(
    stream: CompressionStream | DecompressionStream,
    data: Uint8Array,
): Promise<Uint8Array> {
    const reader = stream.readable.getReader();
    const writer = stream.writable.getWriter();

    // 必须先开始读取再写入：字幕文件可能有几百 KB，只写不读会触发背压死锁。
    const readPromise = (async () => {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (; ;) {
            const {done, value} = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.length;
        }
        const output = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            output.set(chunk, offset);
            offset += chunk.length;
        }
        return output;
    })();

    await writer.write(data as unknown as BufferSource);
    await writer.close();
    return readPromise;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
    if (typeof DecompressionStream === "undefined") {
        throw new Error("DecompressionStream unavailable");
    }
    return transformBytes(new DecompressionStream("deflate-raw"), data);
}

export async function readZipEntries(
    buffer: ArrayBuffer,
    options: ReadZipOptions = {},
): Promise<ZipFileEntry[]> {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    if (buffer.byteLength < 22) throw new Error("ZIP 数据过短");

    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);

    // EOCD 位于文件末尾，后面最多跟 65535 字节的注释。
    const earliest = Math.max(0, bytes.length - 22 - 0xffff);
    let eocdOffset = -1;
    for (let i = bytes.length - 22; i >= earliest; i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset < 0) throw new Error("ZIP EOCD not found");

    const count = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (count === 0xffff || cdOffset === 0xffffffff) {
        throw new Error("不支持 ZIP64 格式");
    }
    if (count > maxEntries) {
        throw new Error(`ZIP 条目数超过限制（${count} > ${maxEntries}）`);
    }

    const entries: ZipFileEntry[] = [];
    let cursor = cdOffset;
    let totalBytes = 0;

    for (let i = 0; i < count; i++) {
        if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
            throw new Error("Bad central header");
        }
        const method = view.getUint16(cursor + 10, true);
        const compressedSize = view.getUint32(cursor + 20, true);
        const uncompressedSize = view.getUint32(cursor + 24, true);
        const nameLength = view.getUint16(cursor + 28, true);
        const extraLength = view.getUint16(cursor + 30, true);
        const commentLength = view.getUint16(cursor + 32, true);
        const localOffset = view.getUint32(cursor + 42, true);
        if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
            throw new Error("不支持 ZIP64 格式");
        }
        if (totalBytes + uncompressedSize > maxTotalBytes) {
            throw new Error("ZIP 解压后体积超过限制");
        }
        const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));

        if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
            throw new Error("Bad local header");
        }
        const localNameLength = view.getUint16(localOffset + 26, true);
        const localExtraLength = view.getUint16(localOffset + 28, true);
        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        if (dataStart + compressedSize > bytes.length) {
            throw new Error("ZIP 条目数据越界");
        }
        const stored = bytes.subarray(dataStart, dataStart + compressedSize);

        let data: Uint8Array;
        if (method === 0) {
            data = stored.slice();
        } else if (method === 8) {
            data = await inflateRaw(stored);
        } else {
            throw new Error(`不支持的 ZIP 压缩方式：${method}`);
        }
        if (data.length > maxTotalBytes - totalBytes) {
            throw new Error("ZIP 解压后体积超过限制");
        }
        totalBytes += data.length;

        entries.push({name, data});
        cursor += 46 + nameLength + extraLength + commentLength;
    }

    return entries;
}