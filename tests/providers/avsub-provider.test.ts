import { describe, it, expect, vi, beforeEach } from "vitest";
import { AvSubProvider } from "../../src/providers/avsub-provider";
import type { SubtitleSearchQuery, SubtitleSearchResult } from "../../src/providers/provider";
import { crc32 } from "../../src/storage/subtitle-zip";

vi.mock("../../src/network/gm-request", () => ({
  gmRequestClient: {
    request: vi.fn(),
  },
}));

import { gmRequestClient } from "../../src/network/gm-request";

const mockRequest = gmRequestClient.request as unknown as ReturnType<typeof vi.fn>;

function makeQuery(over: Partial<SubtitleSearchQuery> = {}): SubtitleSearchQuery {
  return {
    code: "IPX-743",
    normalizedCode: "IPX-743",
    languagePreferences: ["zh-CN", "zh-TW", "en"],
    ...over,
  };
}

const MOVIE_PATH = "/movie35641/ipx-743--momo-sakura-2021";

function searchPageHtml(cards: Array<{ href: string; title: string }>): string {
  const body = cards
    .map(
      (card) => `
      <div class="card">
        <div class="card-content">
          <h5><a href="${card.href}">${card.title}</a></h5>
          <p><span class="text-white">2 subtitles available</span></p>
        </div>
      </div>`,
    )
    .join("");
  return `<html><body>${body}</body></html>`;
}

function emptySearchPageHtml(): string {
  return `<html><body><p>Sorry, no subtitles match your request.</p></body></html>`;
}

function ratingCell(votes: { wrong?: number; draft?: number; correct?: number; perfect?: number }): string {
  const cell = (title: string, cls: string, value?: number) =>
    `<div title="${title}" class="${cls}">${value && value > 0 ? value : "·"}</div>`;
  return `<td><div class="rating-pill-container">${cell("Wrong", "rating-red-pill", votes.wrong)}${cell(
    "Draft",
    "rating-orange-pill",
    votes.draft,
  )}${cell("Correct", "rating-blue-pill", votes.correct)}${cell(
    "Perfect",
    "rating-green-pill",
    votes.perfect,
  )}</div></td>`;
}

interface RowSpec {
  lang: string;
  code: string;
  href: string;
  name: string;
  reliabilityP?: number;
  votes?: { wrong?: number; draft?: number; correct?: number; perfect?: number };
  uploader?: string;
  date?: string;
  format?: string;
}

function moviePageHtml(rows: RowSpec[]): string {
  const trs = rows
    .map(
      (row) => `
    <tr>
      <td><img class="language-flag" src="/icons/language_${row.lang}.svg" /><span>&nbsp;${row.lang}</span></td>
      <td><a class="link_button" href="${row.href}">Subtitles details</a></td>
      <td>${row.name}</td>
      ${ratingCell(row.votes ?? {})}
      <td><a href="/help_reliability_score.php"><img title="Reliability score" src="/reliab_svg.php?u=G&p=${
        row.reliabilityP ?? 50
      }&d" /></a></td>
      <td>137</td>
      <td>${row.date ?? "2025-09-18"}<br/><a class="username-bot" href="/profile/u/${
        row.uploader ?? "GarbageCollector"
      }">${row.uploader ?? "GarbageCollector"}</a></td>
      <td>${row.format ?? "SRT"}</td>
    </tr>`,
    )
    .join("");
  return `<html><body><table id="subtitles_list"><thead><tr>
      <th>Lang</th><th>Info</th><th>Name</th><th>Ratings</th><th>Reliability</th><th>Downloads</th><th>Upload</th><th>Format</th>
    </tr></thead><tbody>${trs}</tbody></table></body></html>`;
}

function detailPageHtml(subid: string, revid: string): string {
  return `<html><body>
    <form method="get" target="_blank" action="/download_page.php">
      <input type="hidden" name="subid" value="${subid}" />
      <input type="hidden" name="revid" value="${revid}" />
      <button type="submit">Download</button>
    </form>
  </body></html>`;
}

interface ZipSpec {
  name: string;
  text: string;
}

/**
 * 构造带 data descriptor（general purpose bit 3）的 store 模式 ZIP：
 * 本地头里的 crc/大小字段都是 0，真实值只在随后的 data descriptor 和中央目录里。
 * AVSubtitles 下载包就是这种结构，读取实现必须依赖中央目录才能正确解压。
 */
function makeStoredZip(entries: ZipSpec[]): ArrayBuffer {
  const encoder = new TextEncoder();
  const prepared = entries.map((entry) => {
    const nameBytes = encoder.encode(entry.name);
    const data = encoder.encode(entry.text);
    return {nameBytes, data, crc: crc32(data)};
  });

  const localSize = prepared.reduce((sum, e) => sum + 30 + e.nameBytes.length + e.data.length + 16, 0);
  const centralSize = prepared.reduce((sum, e) => sum + 46 + e.nameBytes.length, 0);
  const buffer = new ArrayBuffer(localSize + centralSize + 22);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  const offsets: number[] = [];
  let cursor = 0;
  for (const entry of prepared) {
    offsets.push(cursor);
    view.setUint32(cursor, 0x04034b50, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 0x0008, true); // data descriptor
    view.setUint16(cursor + 8, 0, true); // store
    view.setUint16(cursor + 26, entry.nameBytes.length, true);
    bytes.set(entry.nameBytes, cursor + 30);
    bytes.set(entry.data, cursor + 30 + entry.nameBytes.length);
    cursor += 30 + entry.nameBytes.length + entry.data.length;
    view.setUint32(cursor, 0x08074b50, true);
    view.setUint32(cursor + 4, entry.crc, true);
    view.setUint32(cursor + 8, entry.data.length, true);
    view.setUint32(cursor + 12, entry.data.length, true);
    cursor += 16;
  }

  const cdOffset = cursor;
  prepared.forEach((entry, index) => {
    view.setUint32(cursor, 0x02014b50, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 20, true);
    view.setUint16(cursor + 8, 0x0008, true);
    view.setUint16(cursor + 10, 0, true);
    view.setUint32(cursor + 16, entry.crc, true);
    view.setUint32(cursor + 20, entry.data.length, true);
    view.setUint32(cursor + 24, entry.data.length, true);
    view.setUint16(cursor + 28, entry.nameBytes.length, true);
    view.setUint32(cursor + 42, offsets[index], true);
    bytes.set(entry.nameBytes, cursor + 46);
    cursor += 46 + entry.nameBytes.length;
  });

  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 8, prepared.length, true);
  view.setUint16(cursor + 10, prepared.length, true);
  view.setUint32(cursor + 12, centralSize, true);
  view.setUint32(cursor + 16, cdOffset, true);
  return buffer;
}

describe("AvSubProvider", () => {
  beforeEach(() => {
    mockRequest.mockReset();
  });

  it("id、name 正确，且默认关闭（默认只开启迅雷与 SubtitleCat）", () => {
    const p = new AvSubProvider();
    expect(p.id).toBe("avsub");
    expect(p.name).toBe("AVSub");
    expect(p.enabledByDefault).toBe(false);
  });

  it("搜索只带连字符番号，解析搜索结果与影片页字幕行", async () => {
    mockRequest.mockResolvedValueOnce({
      body: searchPageHtml([
        {href: `${MOVIE_PATH}`, title: "[IPX-743] At the End of Abstinence - (2021)"},
        {href: "/movie99999/ipx-7430--other", title: "[IPX-7430] Another Movie"},
      ]),
    });
    mockRequest.mockResolvedValueOnce({
      body: moviePageHtml([
        {
          lang: "ja",
          code: "ja",
          href: `${MOVIE_PATH}/subtitles/ja/142009`,
          name: "IPX-743 - Japanese",
          reliabilityP: 50,
        },
        {
          lang: "zh",
          code: "zh",
          href: `${MOVIE_PATH}/subtitles/zh/59404`,
          name: "IPX-743 - Chinese",
          reliabilityP: 50,
          votes: {perfect: 1},
        },
        {
          lang: "en",
          code: "en",
          href: `${MOVIE_PATH}/subtitles/en/7777`,
          name: "IPX-743 - English",
          reliabilityP: 80,
          format: "TXT",
        },
      ]),
    });

    const p = new AvSubProvider();
    const results = await p.search(makeQuery());

    expect(mockRequest).toHaveBeenCalledTimes(2);
    expect(String(mockRequest.mock.calls[0][0].url)).toBe(
      "https://www.avsubtitles.com/search_results.php?search=IPX-743",
    );
    expect(mockRequest.mock.calls[1][0].url).toBe(`https://www.avsubtitles.com${MOVIE_PATH}`);

    // 不支持的格式（TXT）被过滤；中文因语言偏好排在最前。
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.language)).toEqual(["中文", "日语"]);

    const zh = results[0];
    expect(zh.providerId).toBe("avsub");
    expect(zh.sourceId).toBe(`${MOVIE_PATH}/subtitles/zh/59404`);
    expect(zh.code).toBe("IPX-743");
    expect(zh.format).toBe("srt");
    expect(zh.title).toBe("IPX-743 中文（GarbageCollector）");
    expect(zh.downloadUrl).toBe(`https://www.avsubtitles.com${MOVIE_PATH}/subtitles/zh/59404`);
    expect(zh.detailUrl).toBe(zh.downloadUrl);
    // 有 1 票 Perfect → 5/5 * 2 = 10
    expect(zh.rating).toBe(10);
    expect(zh.updatedAt).toBe(Date.parse("2025-09-18T00:00:00Z"));

    // 无投票时退回可靠性分：50 → 5
    expect(results[1].rating).toBe(5);
  });

  it("搜索页无结果时返回空数组且不访问影片页", async () => {
    mockRequest.mockResolvedValueOnce({body: emptySearchPageHtml()});

    const p = new AvSubProvider();
    const results = await p.search(makeQuery());

    expect(results).toEqual([]);
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  it("没有番号时不发请求", async () => {
    const p = new AvSubProvider();
    expect(await p.search(makeQuery({code: "", normalizedCode: ""}))).toEqual([]);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it("按番号边界过滤搜索结果卡片，避免把 IPX-7430 当成本片", () => {
    const p = new AvSubProvider();
    const html = searchPageHtml([
      {href: "/movie1/ipx-7430--other", title: "[IPX-7430] Other"},
      {href: `${MOVIE_PATH}`, title: "[IPX-743] Target"},
      {href: "https://evil.example.com/movie1/ipx-743--x", title: "[IPX-743] Evil"},
    ]);
    const movies = p.parseMovieCards(html, "IPX-743");
    expect(movies.map((m) => m.url.pathname)).toEqual([MOVIE_PATH]);
  });

  it("下载：详情页取 subid/revid → download_page → download_sub → 解压 ZIP", async () => {
    const srtText = "1\n00:00:01,000 --> 00:00:02,000\n测试字幕\n";
    const zip = makeStoredZip([{name: "IPX-743.1.zh.srt", text: srtText}]);
    mockRequest
      .mockResolvedValueOnce({body: detailPageHtml("59404", "20250925151717")})
      .mockResolvedValueOnce({body: "<html>ok</html>"})
      .mockResolvedValueOnce({body: zip});

    const p = new AvSubProvider();
    const download = await p.download({
      providerId: "avsub",
      sourceId: `${MOVIE_PATH}/subtitles/zh/59404`,
      title: "IPX-743 中文（GarbageCollector）",
      format: "srt",
      downloadUrl: `https://www.avsubtitles.com${MOVIE_PATH}/subtitles/zh/59404`,
    });

    expect(mockRequest).toHaveBeenCalledTimes(3);
    expect(mockRequest.mock.calls[0][0].url).toBe(
      `https://www.avsubtitles.com${MOVIE_PATH}/subtitles/zh/59404`,
    );
    expect(mockRequest.mock.calls[1][0].url).toBe(
      "https://www.avsubtitles.com/download_page.php?subid=59404&revid=20250925151717",
    );
    expect(mockRequest.mock.calls[2][0].url).toBe(
      "https://www.avsubtitles.com/download_sub.php?subid=59404&revid=20250925151717",
    );
    expect(mockRequest.mock.calls[2][0].responseType).toBe("arraybuffer");

    expect(download.fileName).toBe("IPX-743.1.zh.srt");
    expect(new TextDecoder().decode(download.bytes)).toBe(srtText);
    expect(download.checksum).toBeTruthy();
  });

  it("下载：ZIP 内多个文件时忽略非字幕、剥离目录部分并优先声明格式", async () => {
    const zip = makeStoredZip([
      {name: "__MACOSX/._IPX-743.srt", text: "binary junk"},
      {name: "folder/IPX-743.zh.srt", text: "1\n00:00:01,000 --> 00:00:02,000\n中文\n"},
      {name: "folder/IPX-743.ass", text: "[Script Info]\n"},
    ]);
    mockRequest
      .mockResolvedValueOnce({body: detailPageHtml("1", "20250925151717")})
      .mockResolvedValueOnce({body: ""})
      .mockResolvedValueOnce({body: zip});

    const p = new AvSubProvider();
    const download = await p.download({
      providerId: "avsub",
      sourceId: `${MOVIE_PATH}/subtitles/ja/1`,
      title: "IPX-743 日语",
      format: "ass",
      downloadUrl: `https://www.avsubtitles.com${MOVIE_PATH}/subtitles/ja/1`,
    });
    expect(download.fileName).toBe("IPX-743.ass");
    expect(new TextDecoder().decode(download.bytes)).toContain("[Script Info]");
  });

  it("下载：服务端直接返回 SRT 文本（非 ZIP）时原样返回", async () => {
    const srtText = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
    const body = new TextEncoder().encode(srtText).buffer;
    mockRequest
      .mockResolvedValueOnce({body: detailPageHtml("59404", "20250925151717")})
      .mockResolvedValueOnce({body: ""})
      .mockResolvedValueOnce({body});

    const p = new AvSubProvider();
    const download = await p.download({
      providerId: "avsub",
      sourceId: `${MOVIE_PATH}/subtitles/zh/59404`,
      title: "IPX-743 中文",
      format: "srt",
      downloadUrl: `https://www.avsubtitles.com${MOVIE_PATH}/subtitles/zh/59404`,
    });
    expect(download.fileName).toBe("IPX-743 中文.srt");
    expect(new TextDecoder().decode(download.bytes)).toBe(srtText);
  });

  it("下载：拒绝非 AVSubtitles 域名的地址，且不发请求", async () => {
    const p = new AvSubProvider();
    await expect(
      p.download({
        providerId: "avsub",
        sourceId: "x",
        title: "x",
        format: "srt",
        downloadUrl: "https://evil.example.com/movie1/a/subtitles/zh/1",
      }),
    ).rejects.toMatchObject({code: "DOWNLOAD_FAILED"});
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it("下载：详情页没有 revid 表单时给出 DOWNLOAD_FAILED", async () => {
    mockRequest.mockResolvedValueOnce({body: "<html><body>已下架</body></html>"});
    const p = new AvSubProvider();
    await expect(
      p.download({
        providerId: "avsub",
        sourceId: `${MOVIE_PATH}/subtitles/zh/59404`,
        title: "x",
        format: "srt",
        downloadUrl: `https://www.avsubtitles.com${MOVIE_PATH}/subtitles/zh/59404`,
      }),
    ).rejects.toMatchObject({code: "DOWNLOAD_FAILED"});
  });

  it("下载：返回 403 错误页而不是字幕时给出 DOWNLOAD_FAILED", async () => {
    const htmlPage = new TextEncoder().encode("<html><body>403 Forbidden</body></html>").buffer;
    mockRequest
      .mockResolvedValueOnce({body: detailPageHtml("59404", "20250925151717")})
      .mockResolvedValueOnce({body: ""})
      .mockResolvedValueOnce({body: htmlPage});

    const p = new AvSubProvider();
    await expect(
      p.download({
        providerId: "avsub",
        sourceId: `${MOVIE_PATH}/subtitles/zh/59404`,
        title: "x",
        format: "srt",
        downloadUrl: `https://www.avsubtitles.com${MOVIE_PATH}/subtitles/zh/59404`,
      }),
    ).rejects.toMatchObject({code: "DOWNLOAD_FAILED"});
  });

  it("healthCheck 请求站点首页并反映结果", async () => {
    const p = new AvSubProvider();
    mockRequest.mockResolvedValueOnce({body: "<html></html>"});
    expect(await p.healthCheck()).toEqual({ok: true});
    expect(mockRequest.mock.calls[0][0].url).toBe("https://www.avsubtitles.com/");

    mockRequest.mockRejectedValueOnce(new Error("blocked"));
    const failed = await p.healthCheck();
    expect(failed.ok).toBe(false);
  });

  describe("可选账号登录", () => {
    // 实测：登录成功后的首页同样包含 Cloudflare 的 challenge-platform 脚本，不能被误判为拦截页。
    const LOGIN_OK = {
      body: '<html><head><title>AVSubtitles - Subtitles for Porn and Adult Movies</title><script>window.__cf={key:"challenge-platform"}</script></head><body>AVSubtitles home /logout</body></html>',
      finalUrl: "https://www.avsubtitles.com/",
    };
    const LOGIN_WRONG = {
      body: '<html><body>Sorry, wrong username or password.<form><input name="inputPassword" type="password"></form></body></html>',
      finalUrl: "https://www.avsubtitles.com/login.php",
    };

    function result(): SubtitleSearchResult {
      return {
        providerId: "avsub",
        sourceId: `${MOVIE_PATH}/subtitles/zh/59404`,
        title: "IPX-743 中文",
        format: "srt",
        downloadUrl: `https://www.avsubtitles.com${MOVIE_PATH}/subtitles/zh/59404`,
      };
    }

    it("未填写账号时保持访客状态，不发登录请求", async () => {
      const p = new AvSubProvider();
      p.setAccount("", "");
      expect(p.getAuthStatus()).toEqual({state: "guest", username: undefined, message: undefined});
      await expect(p.loginNow()).rejects.toMatchObject({code: "PROVIDER_AUTH_FAILED"});
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it("setAccount 留空任一项即回到访客模式；账号两端空白会被去掉", () => {
      const p = new AvSubProvider();
      p.setAccount("  user@example.com  ", "pw");
      expect(p.getAuthStatus()).toEqual({state: "idle", username: "user@example.com", message: undefined});
      p.setAccount("user@example.com", "");
      expect(p.getAuthStatus().state).toBe("guest");
    });

    it("loginNow POST login_do.php 并记录已登录状态（不暴露密码）", async () => {
      mockRequest.mockResolvedValueOnce(LOGIN_OK);
      const p = new AvSubProvider();
      p.setAccount("user@example.com", "p@ss word&1");
      await p.loginNow();

      expect(mockRequest).toHaveBeenCalledTimes(1);
      const options = mockRequest.mock.calls[0][0];
      expect(options.url).toBe("https://www.avsubtitles.com/login_do.php");
      expect(options.method).toBe("POST");
      expect(options.responseType).toBe("text");
      expect(options.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
      expect(options.data).toBe(
        "inputLogin=user%40example.com&inputPassword=p%40ss%20word%261&remember_me=remember_me&redirect=",
      );
      expect(p.getAuthStatus()).toEqual({state: "logged-in", username: "user@example.com", message: undefined});
      expect(JSON.stringify(p.getAuthStatus())).not.toContain("p@ss");
    });

    it("真正的 Cloudflare 验证页（Just a moment）才判为登录失败", async () => {
      mockRequest.mockResolvedValueOnce({
        body: "<html><head><title>Just a moment...</title></head><body>challenge-platform</body></html>",
        finalUrl: "https://www.avsubtitles.com/login_do.php",
      });
      const p = new AvSubProvider();
      p.setAccount("user@example.com", "pw");
      await expect(p.loginNow()).rejects.toMatchObject({
        code: "PROVIDER_AUTH_FAILED",
        message: "AVSub 登录失败：站点返回了无法识别的响应，请稍后重试",
      });
      expect(p.getAuthStatus().state).toBe("failed");
    });

    it("账号或密码错误时抛 PROVIDER_AUTH_FAILED 并在状态里记录原因", async () => {
      mockRequest.mockResolvedValueOnce(LOGIN_WRONG);
      const p = new AvSubProvider();
      p.setAccount("user@example.com", "wrong");
      await expect(p.loginNow()).rejects.toMatchObject({
        code: "PROVIDER_AUTH_FAILED",
        message: "AVSub 登录失败：账号或密码错误",
      });
      expect(p.getAuthStatus().state).toBe("failed");
      expect(p.getAuthStatus().message).toContain("账号或密码错误");
    });

    it("填写账号后搜索会先登录，再用登录态请求搜索结果", async () => {
      mockRequest
        .mockResolvedValueOnce(LOGIN_OK)
        .mockResolvedValueOnce({body: emptySearchPageHtml()});
      const p = new AvSubProvider();
      p.setAccount("user@example.com", "pw");
      const results = await p.search(makeQuery());
      expect(results).toEqual([]);
      expect(mockRequest).toHaveBeenCalledTimes(2);
      expect(mockRequest.mock.calls[0][0].url).toBe("https://www.avsubtitles.com/login_do.php");
      expect(String(mockRequest.mock.calls[1][0].url)).toContain("/search_results.php?search=IPX-743");
    });

    it("搜索前登录失败不阻塞搜索，本次按访客继续", async () => {
      mockRequest
        .mockResolvedValueOnce(LOGIN_WRONG)
        .mockResolvedValueOnce({body: emptySearchPageHtml()});
      const p = new AvSubProvider();
      p.setAccount("user@example.com", "wrong");
      await expect(p.search(makeQuery())).resolves.toEqual([]);
      expect(mockRequest).toHaveBeenCalledTimes(2);
      expect(p.getAuthStatus().state).toBe("failed");
    });

    it("下载前自动登录：先 POST login_do.php 再走详情页/下载页/下载", async () => {
      const zip = makeStoredZip([{name: "IPX-743.zh.srt", text: "1\n00:00:01,000 --> 00:00:02,000\n登录下载\n"}]);
      mockRequest
        .mockResolvedValueOnce(LOGIN_OK)
        .mockResolvedValueOnce({body: detailPageHtml("59404", "20250925151717")})
        .mockResolvedValueOnce({body: ""})
        .mockResolvedValueOnce({body: zip});
      const p = new AvSubProvider();
      p.setAccount("user@example.com", "pw");
      const download = await p.download(result());
      expect(download.fileName).toBe("IPX-743.zh.srt");
      expect(mockRequest).toHaveBeenCalledTimes(4);
      expect(mockRequest.mock.calls[0][0].url).toBe("https://www.avsubtitles.com/login_do.php");
      expect(p.getAuthStatus().state).toBe("logged-in");
    });

    it("下载前登录失败时直接抛 PROVIDER_AUTH_FAILED，不继续发下载请求", async () => {
      mockRequest.mockResolvedValueOnce(LOGIN_WRONG);
      const p = new AvSubProvider();
      p.setAccount("user@example.com", "wrong");
      await expect(p.download(result())).rejects.toMatchObject({code: "PROVIDER_AUTH_FAILED"});
      expect(mockRequest).toHaveBeenCalledTimes(1);
    });

    it("登录后下载遇到 403/网页时强制重登并重试一次", async () => {
      const html403 = new TextEncoder().encode("<html><body>403 Forbidden</body></html>").buffer;
      const zip = makeStoredZip([{name: "IPX-743.zh.srt", text: "1\n00:00:01,000 --> 00:00:02,000\n重试成功\n"}]);
      mockRequest
        .mockResolvedValueOnce(LOGIN_OK)
        .mockResolvedValueOnce({body: detailPageHtml("59404", "20250925151717")})
        .mockResolvedValueOnce({body: ""})
        .mockResolvedValueOnce({body: html403, finalUrl: "https://www.avsubtitles.com/error_403.php"})
        .mockResolvedValueOnce(LOGIN_OK)
        .mockResolvedValueOnce({body: detailPageHtml("59404", "20250925151717")})
        .mockResolvedValueOnce({body: ""})
        .mockResolvedValueOnce({body: zip});

      const p = new AvSubProvider();
      p.setAccount("user@example.com", "pw");
      // 先已有登录会话（例如启动预登录或上一次搜索建立的会话），下载时才会触发重登重试。
      await p.loginNow();
      const download = await p.download(result());
      expect(download.fileName).toBe("IPX-743.zh.srt");
      expect(mockRequest).toHaveBeenCalledTimes(8);
      expect(mockRequest.mock.calls[4][0].url).toBe("https://www.avsubtitles.com/login_do.php");
    });

    it("访客下载被限流（HTTP 200 HTML）时把站点原话作为错误提示", async () => {
      const limitHtml = new TextEncoder().encode(
        '<html><body>Due to abuse, a download limit has been set temporary.<br/>Unregistered users cannot download more than 5 subtitles a day.<br/>Please try again later or create an account.</body></html>',
      ).buffer;
      mockRequest
        .mockResolvedValueOnce({body: detailPageHtml("59404", "20250925151717")})
        .mockResolvedValueOnce({body: ""})
        .mockResolvedValueOnce({body: limitHtml, finalUrl: "https://www.avsubtitles.com/download_sub.php"});
      const p = new AvSubProvider();
      let caught: unknown;
      try {
        await p.download(result());
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject({code: "DOWNLOAD_FAILED"});
      expect((caught as Error).message).toContain("AVSub 下载受限");
      expect((caught as Error).message).toContain("download limit");
      expect((caught as Error).message).toContain("create an account");
    });

    it("访客下载跳转到 error_403.php 时提示会话校验失败而不是笼统的无效文件", async () => {
      const page = new TextEncoder().encode("<html><body>Error! The page you're looking for doesn't exist (403).</body></html>").buffer;
      mockRequest
        .mockResolvedValueOnce({body: detailPageHtml("59404", "20250925151717")})
        .mockResolvedValueOnce({body: ""})
        .mockResolvedValueOnce({body: page, finalUrl: "https://www.avsubtitles.com/error_403.php"});
      const p = new AvSubProvider();
      await expect(p.download(result())).rejects.toMatchObject({
        code: "DOWNLOAD_FAILED",
        message: expect.stringContaining("会话校验失败"),
      });
    });
  });
});