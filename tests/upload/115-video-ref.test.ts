import {describe, expect, it} from "vitest";
import {is115PlayerHostname, parse115VideoRef} from "../../src/upload/115-video-ref";

describe("parse115VideoRef", () => {
  it("新版 115.com 播放页优先读取数字 fid", () => {
    expect(
        parse115VideoRef(
            "https://115.com/players/video/d0zdqyjz8vuh8x5a7?name=BBAN-617.mp4&fid=3591278674793464964",
        ),
    ).toEqual({fid: "3591278674793464964"});
  });

  it("旧版 115vod.com 播放页从 query 读取 pickcode", () => {
    expect(parse115VideoRef("https://115vod.com/?pickcode=aydt6dy2rm6irhfpm&share_id=0")).toEqual({
      pickcode: "aydt6dy2rm6irhfpm",
    });
  });

  it("新版页面缺少 fid 时回退到路径中的 pickcode", () => {
    expect(parse115VideoRef("https://115.com/players/video/abc123XYZ?name=test.mp4")).toEqual({
      pickcode: "abc123XYZ",
    });
  });

  it("非 115 播放域名或缺少有效参数时返回 null", () => {
    expect(parse115VideoRef("https://example.com/?pickcode=abc")).toBeNull();
    expect(parse115VideoRef("https://115vod.com/?pickcode=bad%2Fcode")).toBeNull();
    expect(parse115VideoRef("https://115.com/players/video/abc?fid=not-a-number")).toEqual({
      pickcode: "abc",
    });
    expect(parse115VideoRef("not a url")).toBeNull();
  });

  it("识别受支持的 115 播放域名", () => {
    expect(is115PlayerHostname("115.com")).toBe(true);
    expect(is115PlayerHostname("115vod.com")).toBe(true);
    expect(is115PlayerHostname("cdn.115vod.com")).toBe(true);
    expect(is115PlayerHostname("evil115.com")).toBe(false);
  });
});
