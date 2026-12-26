import { afterEach, describe, expect, it } from "vitest";
import { GmRequestClient } from "../../src/network/gm-request";

const client = new GmRequestClient();
const originalRequest = (globalThis as { GM_xmlhttpRequest?: unknown }).GM_xmlhttpRequest;

afterEach(() => {
  (globalThis as { GM_xmlhttpRequest?: unknown }).GM_xmlhttpRequest = originalRequest;
});

function mockLoad(finalUrl: string, body = "ok"): void {
  (globalThis as { GM_xmlhttpRequest?: unknown }).GM_xmlhttpRequest = (
    details: Record<string, (...args: never[]) => void>,
  ) => {
    setTimeout(() => {
      details.onload({
        status: 200,
        statusText: "OK",
        response: body,
        responseHeaders: "",
        finalUrl,
      } as never);
    }, 0);
    return { abort: () => undefined };
  };
}

describe("GmRequestClient", () => {
  it("允许白名单内的最终响应域名", async () => {
    mockLoad("https://www.subtitlecat.com/subs/1/a.srt");
    const resp = await client.request({
      url: "https://www.subtitlecat.com/subs/1/a.srt",
      allowedHosts: ["www.subtitlecat.com"],
    });
    expect(resp.finalUrl).toBe("https://www.subtitlecat.com/subs/1/a.srt");
    expect(resp.body).toBe("ok");
  });

  it("拒绝重定向到未授权域名", async () => {
    mockLoad("https://evil.example/a.srt");
    await expect(
      client.request({
        url: "https://www.subtitlecat.com/subs/1/a.srt",
        allowedHosts: ["www.subtitlecat.com"],
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_BAD_RESPONSE" });
  });


  it("网络错误时按 retry 次数退避重试", async () => {
    let calls = 0;
    (globalThis as { GM_xmlhttpRequest?: unknown }).GM_xmlhttpRequest = (
      details: Record<string, (...args: never[]) => void>,
    ) => {
      calls++;
      setTimeout(() => {
        if (calls === 1) {
          details.onerror();
          return;
        }
        details.onload({
          status: 200,
          statusText: "OK",
          response: "ok",
          responseHeaders: "",
          finalUrl: "https://www.subtitlecat.com/",
        } as never);
      }, 0);
      return { abort: () => undefined };
    };

    const isolated = new GmRequestClient();
    const resp = await isolated.request({
      url: "https://www.subtitlecat.com/retry",
      retry: 1,
    });
    expect(resp.body).toBe("ok");
    expect(calls).toBe(2);
  });

  it("AbortSignal 取消请求并调用 GM handle.abort", async () => {
    let aborted = false;
    (globalThis as { GM_xmlhttpRequest?: unknown }).GM_xmlhttpRequest = () => ({
      abort: () => {
        aborted = true;
      },
    });

    const controller = new AbortController();
    // 使用独立客户端，避免前序测试留下的同 host 限流等待让 abort 发生在
    // GM_xmlhttpRequest 创建之前（那时没有 handle 可 abort）。
    const isolatedClient = new GmRequestClient();
    const promise = isolatedClient.request({
      url: "https://www.subtitlecat.com/subs/1/a.srt",
      signal: controller.signal,
    });
    controller.abort();

    await expect(promise).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
    expect(aborted).toBe(true);
  });
});
