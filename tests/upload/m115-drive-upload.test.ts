import {describe, expect, it} from "vitest";
import type {GmRequestOptions, GmResponse} from "../../src/network/gm-request";
import {
  buildMultipartBody,
  searchFoldersByCode,
  uploadSubtitleTo115,
  type M115Requester,
} from "../../src/upload/m115-drive-upload";
import {SubtitleError} from "../../src/utils/errors";

const OSS_HOST = "https://fhnfile.oss-cn-shenzhen.aliyuncs.com";

interface RecordedCall {
  url: string;
  method: string;
  headers?: Record<string, string>;
  data?: string | ArrayBuffer;
}

interface FakeFile {
  n: string;
  fid: string;
}

interface FakeFolder {
  name: string;
  files: FakeFile[];
}

const textEncoder = new TextEncoder();

function bytesOf(text: string): ArrayBuffer {
  const encoded = textEncoder.encode(text);
  const out = new Uint8Array(encoded.byteLength);
  out.set(encoded);
  return out.buffer;
}

function decode(data: string | ArrayBuffer | undefined): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  return "";
}

function jsonResponse(options: GmRequestOptions, payload: unknown): GmResponse<string> {
  return {
    status: 200,
    statusText: "OK",
    headers: {},
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
    finalUrl: options.url,
  };
}

/** 模拟 115 API + OSS 的最小后端，按 URL 返回可控响应并记录所有请求。 */
class FakeDrive {
  folders: Record<string, FakeFolder> = {
    "500": {name: "ABC-123", files: [{n: "ABC-123.mp4", fid: "1001"}]},
  };
  fileParents: Record<string, string> = {"1001": "500"};
  fileNames: Record<string, string> = {"1001": "ABC-123.mp4"};
  pickCodes: Record<string, string> = {"pc-1001": "1001"};
  searchPages: unknown[][] = [[]];
  searchCount?: number;
  userId: number | null = 777;
  initFactory: (cid: string) => unknown = (cid) => ({
    host: OSS_HOST,
    accessid: "ak",
    object: `obj-${cid}`,
    policy: "cG9saWN5",
    signature: "sig",
    callback: "Y2FsbGJhY2s=",
    expire: 1,
  });
  ossFactory: (cid: string) => unknown = () => ({
    state: true,
    code: 0,
    message: "",
    data: {file_id: "9001", file_name: "file", cid: "500"},
  });
  errors: Array<{match: RegExp; error: Error}> = [];
  calls: RecordedCall[] = [];
  uploads: Array<{cid: string; fileName: string; key: string; size: number}> = [];
  private objects = new Map<string, {cid: string; fileName: string}>();

  requester: M115Requester = {
    request: async (options) => {
      this.calls.push({
        url: options.url,
        method: options.method ?? "GET",
        headers: options.headers,
        data: options.data,
      });
      const forced = this.errors.find((item) => item.match.test(options.url));
      if (forced) throw forced.error;
      return jsonResponse(options, this.handle(options));
    },
  };

  private handle(options: GmRequestOptions): unknown {
    const url = new URL(options.url);
    if (url.hostname === "webapi.115.com" && url.pathname === "/files/get_info") {
      const pickCode = url.searchParams.get("pick_code") ?? "";
      const id = url.searchParams.get("file_id") ?? (pickCode ? this.pickCodes[pickCode] ?? "" : "");
      if (this.folders[id]) {
        return {state: true, data: [{cid: id, n: this.folders[id]!.name, pid: "0"}]};
      }
      const cid = this.fileParents[id];
      if (cid) {
        const record: Record<string, string> = {fid: id, cid, n: this.fileNames[id] ?? ""};
        if (pickCode) record.pc = pickCode;
        return {state: true, data: [record]};
      }
      return {state: false, message: "参数错误。"};
    }
    if (url.hostname === "webapi.115.com" && url.pathname === "/files") {
      const cid = url.searchParams.get("cid") ?? "";
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const files = this.folders[cid]?.files ?? [];
      return {
        state: true,
        count: files.length,
        data: files.slice(offset, offset + 100).map((f) => ({n: f.n, fid: f.fid, cid})),
      };
    }
    if (url.hostname === "webapi.115.com" && url.pathname === "/files/search") {
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const pageIndex = Math.floor(offset / 100);
      const data = this.searchPages[pageIndex] ?? [];
      return {state: true, count: this.searchCount ?? data.length, data};
    }
    if (url.hostname === "proapi.115.com" && url.pathname === "/app/uploadinfo") {
      if (this.userId === null) return {state: false, message: "请先登录"};
      return {user_id: this.userId, url_upload: "https://uplb.115.com/2.0/upload.php"};
    }
    if (url.hostname === "uplb.115.com" && url.pathname === "/3.0/sampleinitupload.php") {
      const params = new URLSearchParams(decode(options.data));
      const target = params.get("target") ?? "";
      const cid = target.replace(/^U_1_/, "");
      const fileName = params.get("filename") ?? "";
      const init = this.initFactory(cid);
      const object = (init as {object?: string}).object;
      if (object) this.objects.set(object, {cid, fileName});
      return init;
    }
    if (url.hostname === "fhnfile.oss-cn-shenzhen.aliyuncs.com") {
      const body = decode(options.data);
      const key = /name="key"\r\n\r\n([^\r\n]+)/.exec(body)?.[1] ?? "";
      const fileName = /name="file"; filename="([^"]*)"/.exec(body)?.[1] ?? "";
      const meta = this.objects.get(key);
      const cid = meta?.cid ?? "?";
      this.uploads.push({
        cid,
        fileName: meta?.fileName ?? fileName,
        key,
        size: (options.data as ArrayBuffer).byteLength,
      });
      return this.ossFactory(cid);
    }
    throw new Error(`unexpected request: ${options.url}`);
  }

  urls(): string[] {
    return this.calls.map((call) => call.url);
  }
}

describe("buildMultipartBody", () => {
  it("按表单字段顺序构造 multipart，文件字段在最后且字节完整", () => {
    const fileBytes = bytesOf("1\n00:00:00,000 --> 00:00:01,000\n你好\n");
    const body = buildMultipartBody(
        {key: "abc", policy: "p", success_action_status: "200"},
        {fieldName: "file", fileName: "测试字幕.srt", bytes: fileBytes, contentType: "application/octet-stream"},
        "----BOUNDARY",
    );
    const text = decode(body);
    expect(text).toContain('------BOUNDARY\r\nContent-Disposition: form-data; name="key"\r\n\r\nabc\r\n');
    expect(text).toContain('Content-Disposition: form-data; name="policy"\r\n\r\np\r\n');
    expect(text).toContain(
        '------BOUNDARY\r\nContent-Disposition: form-data; name="file"; filename="测试字幕.srt"\r\nContent-Type: application/octet-stream\r\n\r\n',
    );
    expect(text).toContain("你好");
    expect(text.endsWith("\r\n------BOUNDARY--\r\n")).toBe(true);
  });

  it("文件名中的引号与换行会被替换，避免破坏 multipart 头", () => {
    const body = buildMultipartBody(
        {key: "k"},
        {fieldName: "file", fileName: 'bad"name\r\n.srt', bytes: bytesOf("x"), contentType: "text/plain"},
        "----B",
    );
    const text = decode(body);
    expect(text).toContain('filename="bad_name__.srt"');
    expect(text).not.toContain('bad"name');
  });
});

describe("searchFoldersByCode", () => {
  it("按番号搜索目录并贪婪匹配目录名，过滤相邻番号与非目录项", async () => {
    const drive = new FakeDrive();
    drive.searchPages = [[
      {n: "BBAN-617", cid: "600"},
      {n: "BBAN-618 青梅竹马", cid: "601"},
      {n: "4k688.com@BBAN-617 合集", cid: "602"},
      {n: "BBAN-6170", cid: "603"},
      {n: "BBAN_617 中文字幕", cid: "604"},
      {n: "BBAN-617.mp4", fid: "9001", cid: "600"},
      {n: "BBAN-617 重复目录", cid: "600"},
    ]];
    const folders = await searchFoldersByCode("bban-617", drive.requester);
    expect(folders).toEqual([
      {cid: "600", name: "BBAN-617"},
      {cid: "602", name: "4k688.com@BBAN-617 合集"},
      {cid: "604", name: "BBAN_617 中文字幕"},
    ]);
    const call = new URL(drive.urls()[0]!);
    expect(call.hostname).toBe("webapi.115.com");
    expect(call.pathname).toBe("/files/search");
    expect(call.searchParams.get("cid")).toBe("0");
    expect(call.searchParams.get("type")).toBe("0");
    expect(call.searchParams.get("show_dir")).toBe("1");
    expect(call.searchParams.get("search_value")).toBe("bban-617");
  });

  it("结果超过一页时按 offset 翻页继续搜索", async () => {
    const drive = new FakeDrive();
    const firstPage = Array.from({length: 100}, (_, i) => ({n: `other-${i}.mp4`, fid: `f-${i}`, cid: "700"}));
    drive.searchPages = [firstPage, [{n: "IPX-743 第二页的目录", cid: "800"}]];
    drive.searchCount = 101;
    const folders = await searchFoldersByCode("IPX-743", drive.requester);
    expect(folders).toEqual([{cid: "800", name: "IPX-743 第二页的目录"}]);
    expect(drive.calls).toHaveLength(2);
    expect(new URL(drive.calls[1]!.url).searchParams.get("offset")).toBe("100");
  });

  it("空番号直接返回空数组，不发请求", async () => {
    const drive = new FakeDrive();
    expect(await searchFoldersByCode("   ", drive.requester)).toEqual([]);
    expect(drive.calls).toHaveLength(0);
  });
});

describe("uploadSubtitleTo115", () => {
  const subtitleBytes = bytesOf("1\n00:00:00,000 --> 00:00:02,000\nABC-123\n");

  it("默认只上传到当前视频所在目录，并走完 115 初始化 + OSS 回调流程", async () => {
    const drive = new FakeDrive();
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary).toEqual({
      results: [
        {
          target: {cid: "500", name: "ABC-123", isCurrent: true},
          status: "uploaded",
          fileId: "9001",
        },
      ],
    });
    expect(summary.searchError).toBeUndefined();

    const urls = drive.urls();
    expect(urls.some((url) => url.includes("/files/search"))).toBe(false);
    expect(urls.filter((url) => url.includes("/files/get_info"))).toHaveLength(2);
    const initCall = drive.calls.find((call) => call.url.includes("sampleinitupload.php"))!;
    expect(initCall.method).toBe("POST");
    expect(initCall.headers?.["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(decode(initCall.data))).toEqual(new URLSearchParams({
      userid: "777",
      filename: "ABC-123.srt",
      filesize: String(subtitleBytes.byteLength),
      target: "U_1_500",
    }));
    // 实测：OSS 地址末尾不能带 "/"，否则 115 回调返回参数错误。
    const ossCall = drive.calls.find((call) => call.url === OSS_HOST)!;
    expect(ossCall.method).toBe("POST");
    expect(ossCall.headers?.["Content-Type"]).toMatch(/^multipart\/form-data; boundary=----115AutoSubtitle/);
    const ossBody = decode(ossCall.data);
    expect(ossBody).toContain('name="key"\r\n\r\nobj-500');
    expect(ossBody).toContain('name="OSSAccessKeyId"\r\n\r\nak');
    expect(ossBody).toContain('name="success_action_status"\r\n\r\n200');
    expect(ossBody).toContain('filename="ABC-123.srt"');
    expect(ossBody).toContain("ABC-123");
    expect(drive.uploads).toHaveLength(1);
    expect(drive.uploads[0]?.cid).toBe("500");
  });

  it("旧版 115vod 播放页只传 pickcode 时，通过 get_info?pick_code= 反查 fid/cid 后上传当前目录", async () => {
    const drive = new FakeDrive();
    drive.folders["500"] = {name: "旧版播放页目录", files: [{n: "ABC-123.mp4", fid: "1001"}]};
    const summary = await uploadSubtitleTo115(
        {pickcode: "pc-1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results).toEqual([
      {
        target: {cid: "500", name: "旧版播放页目录", isCurrent: true},
        status: "uploaded",
        fileId: "9001",
      },
    ]);
    const infoCall = new URL(drive.urls()[0]!);
    expect(infoCall.pathname).toBe("/files/get_info");
    expect(infoCall.searchParams.get("pick_code")).toBe("pc-1001");
    expect(infoCall.searchParams.get("file_id")).toBeNull();
    expect(drive.uploads[0]?.cid).toBe("500");
  });

  it("pickcode 无法反查到文件时返回明确错误", async () => {
    const drive = new FakeDrive();
    drive.pickCodes = {};
    await expect(
        uploadSubtitleTo115(
            {pickcode: "pc-missing", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
            drive.requester,
        ),
    ).rejects.toMatchObject({code: "M115_UPLOAD_FAILED", message: expect.stringMatching(/文件信息|参数错误/)});
    expect(drive.uploads).toHaveLength(0);
  });

  it("fid 与 pickcode 同时存在时优先使用 fid，不调用 pick_code 反查", async () => {
    const drive = new FakeDrive();
    const summary = await uploadSubtitleTo115(
        {fid: "1001", pickcode: "pc-1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results[0]?.status).toBe("uploaded");
    const infoCall = new URL(drive.urls()[0]!);
    expect(infoCall.searchParams.get("file_id")).toBe("1001");
    expect(infoCall.searchParams.get("pick_code")).toBeNull();
  });

  it("目标目录已有同名文件时跳过上传（不产生同名副本）", async () => {
    const drive = new FakeDrive();
    drive.folders["500"]!.files.push({n: "ABC-123.srt", fid: "3001"});
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results[0]?.status).toBe("exists");
    expect(drive.uploads).toHaveLength(0);
    expect(drive.urls().some((url) => url.includes("uploadinfo"))).toBe(false);
    expect(drive.urls().some((url) => url.includes("sampleinitupload"))).toBe(false);
  });

  it("同名目录不算已存在；文件名大小写不同也不算同名", async () => {
    const drive = new FakeDrive();
    drive.folders["500"]!.files.push({n: "abc-123.srt", fid: "3001"});
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results[0]?.status).toBe("uploaded");
  });

  it("开启同番号目录后，上传到当前目录 + 所有贪婪匹配的同番号目录，并跳过不匹配目录", async () => {
    const drive = new FakeDrive();
    drive.folders["500"] = {name: "当前作品", files: [{n: "ABC-123.mp4", fid: "1001"}]};
    drive.folders["600"] = {name: "BBAN-617", files: []};
    drive.folders["601"] = {name: "BBAN-618 相邻番号", files: []};
    drive.folders["602"] = {name: "4k688.com@BBAN-617 合集", files: []};
    drive.folders["603"] = {name: "BBAN-6170", files: []};
    drive.searchPages = [[
      {n: "BBAN-617", cid: "600"},
      {n: "BBAN-618 相邻番号", cid: "601"},
      {n: "4k688.com@BBAN-617 合集", cid: "602"},
      {n: "BBAN-6170", cid: "603"},
      {n: "BBAN-617 无番号文件.mp4", fid: "9002", cid: "600"},
    ]];

    const summary = await uploadSubtitleTo115(
        {
          fid: "1001",
          fileName: "BBAN-617.srt",
          bytes: subtitleBytes,
          code: "BBAN-617",
          uploadAllSameCode: true,
        },
        drive.requester,
    );

    expect(summary.searchError).toBeUndefined();
    expect(summary.results.map((item) => ({cid: item.target.cid, name: item.target.name, status: item.status}))).toEqual([
      {cid: "500", name: "当前作品", status: "uploaded"},
      {cid: "600", name: "BBAN-617", status: "uploaded"},
      {cid: "602", name: "4k688.com@BBAN-617 合集", status: "uploaded"},
    ]);
    expect(drive.uploads.map((upload) => upload.cid)).toEqual(["500", "600", "602"]);
    // 上传用户 ID 只获取一次，多个目录复用。
    expect(drive.urls().filter((url) => url.includes("/app/uploadinfo"))).toHaveLength(1);
    const searchUrl = drive.urls().find((url) => url.includes("/files/search"))!;
    expect(new URL(searchUrl).searchParams.get("search_value")).toBe("BBAN-617");
  });

  it("当前目录已在搜索结果中时只上传一次（按 cid 去重）", async () => {
    const drive = new FakeDrive();
    drive.folders["500"] = {name: "BBAN-617 当前目录", files: [{n: "BBAN-617.mp4", fid: "1001"}]};
    drive.searchPages = [[{n: "BBAN-617 当前目录", cid: "500"}]];
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "BBAN-617.srt", bytes: subtitleBytes, code: "BBAN-617", uploadAllSameCode: true},
        drive.requester,
    );
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]?.target.cid).toBe("500");
    expect(drive.uploads).toHaveLength(1);
  });

  it("同番号目录搜索失败时仍上传当前目录，并在结果中返回 searchError", async () => {
    const drive = new FakeDrive();
    drive.errors.push({
      match: /\/files\/search/,
      error: new SubtitleError("PROVIDER_BAD_RESPONSE", "HTTP 500 Internal Server Error"),
    });
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, code: "ABC-123", uploadAllSameCode: true},
        drive.requester,
    );
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]?.status).toBe("uploaded");
    expect(summary.searchError).toContain("HTTP 500");
  });

  it("多目录上传时某个目录失败不影响其他目录", async () => {
    const drive = new FakeDrive();
    drive.folders["600"] = {name: "ABC-123 副本", files: []};
    drive.searchPages = [[{n: "ABC-123 副本", cid: "600"}]];
    drive.initFactory = (cid) => {
      if (cid === "600") return {state: false, message: "该目录无上传权限"};
      return {
        host: OSS_HOST,
        accessid: "ak",
        object: `obj-${cid}`,
        policy: "p",
        signature: "s",
        callback: "c",
      };
    };
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, code: "ABC-123", uploadAllSameCode: true},
        drive.requester,
    );
    expect(summary.results).toHaveLength(2);
    expect(summary.results[0]?.status).toBe("uploaded");
    expect(summary.results[1]?.status).toBe("failed");
    expect(summary.results[1]?.error).toContain("该目录无上传权限");
  });

  it("目录名获取失败时用「当前目录」兜底，不阻塞上传", async () => {
    const drive = new FakeDrive();
    drive.folders = {};
    drive.fileParents = {"1001": "500"};
    // get_info(500) 会返回 state:false → 名称兜底
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results[0]?.target).toEqual({cid: "500", name: "当前目录", isCurrent: true});
    expect(summary.results[0]?.status).toBe("uploaded");
  });

  it("视频在根目录时目标名称为根目录", async () => {
    const drive = new FakeDrive();
    drive.folders = {};
    drive.fileParents = {"1001": "0"};
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results[0]?.target).toEqual({cid: "0", name: "根目录", isCurrent: true});
    const initCall = drive.calls.find((call) => call.url.includes("sampleinitupload.php"))!;
    expect(new URLSearchParams(decode(initCall.data)).get("target")).toBe("U_1_0");
  });

  it("115 未登录（uploadinfo 无 user_id 或提示登录）时抛出明确的登录错误", async () => {
    const drive = new FakeDrive();
    drive.userId = null;
    await expect(
        uploadSubtitleTo115(
            {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
            drive.requester,
        ),
    ).rejects.toMatchObject({code: "M115_UPLOAD_AUTH_FAILED", message: expect.stringContaining("115 未登录")});
  });

  it("接口返回 405 时映射为登录失效错误", async () => {
    const drive = new FakeDrive();
    drive.errors.push({
      match: /\/app\/uploadinfo/,
      error: new SubtitleError("PROVIDER_BAD_RESPONSE", "HTTP 405 Method Not Allowed"),
    });
    await expect(
        uploadSubtitleTo115(
            {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
            drive.requester,
        ),
    ).rejects.toMatchObject({code: "M115_UPLOAD_AUTH_FAILED"});
  });

  it("上传初始化缺少参数时标记该目录失败", async () => {
    const drive = new FakeDrive();
    drive.initFactory = () => ({host: OSS_HOST, object: "obj-500"});
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.error).toContain("缺少上传参数");
    expect(drive.uploads).toHaveLength(0);
  });

  it("OSS 返回非受信任域名时拒绝上传", async () => {
    const drive = new FakeDrive();
    drive.initFactory = () => ({
      host: "https://evil.example.com",
      object: "obj-500",
      policy: "p",
      signature: "s",
      accessid: "ak",
      callback: "c",
    });
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.error).toContain("受信任域名");
    expect(drive.uploads).toHaveLength(0);
  });

  it("OSS 回调返回 state:false 时标记失败并带上 115 的错误信息", async () => {
    const drive = new FakeDrive();
    drive.ossFactory = () => ({state: false, code: 1001, message: "空间不足"});
    const summary = await uploadSubtitleTo115(
        {fid: "1001", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
        drive.requester,
    );
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.error).toContain("空间不足");
  });

  it("fid 无效时直接报错，不发起请求", async () => {
    const drive = new FakeDrive();
    await expect(
        uploadSubtitleTo115(
            {fid: "not-a-fid", fileName: "ABC-123.srt", bytes: subtitleBytes, uploadAllSameCode: false},
            drive.requester,
        ),
    ).rejects.toMatchObject({code: "M115_UPLOAD_FAILED", message: expect.stringContaining("fid")});
    expect(drive.calls).toHaveLength(0);
  });

  it("字幕文件超过 20MB 时拒绝上传", async () => {
    const drive = new FakeDrive();
    const huge = new ArrayBuffer(20 * 1024 * 1024 + 1);
    await expect(
        uploadSubtitleTo115(
            {fid: "1001", fileName: "huge.srt", bytes: huge, uploadAllSameCode: false},
            drive.requester,
        ),
    ).rejects.toMatchObject({code: "M115_UPLOAD_FAILED", message: expect.stringContaining("20MB")});
    expect(drive.calls).toHaveLength(0);
  });
});