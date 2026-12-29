import { describe, it, expect, beforeEach } from "vitest";
import { SettingsService, DEFAULT_SETTINGS } from "../../src/settings/settings-service";

describe("DEFAULT_SETTINGS", () => {
  it("包含所有必需字段", () => {
    expect(DEFAULT_SETTINGS.enabled).toBe(true);
    expect(Array.isArray(DEFAULT_SETTINGS.preferredLanguages)).toBe(true);
    expect(DEFAULT_SETTINGS.style).toBeDefined();
    expect(DEFAULT_SETTINGS.style.fontSize).toBeGreaterThan(0);
    expect(DEFAULT_SETTINGS.sync.offsetMs).toBe(0);
    expect(DEFAULT_SETTINGS.cache.maxBytes).toBeGreaterThan(0);
  });

    it("默认开启无缓存自动搜索，但不自动应用结果", () => {
        expect(DEFAULT_SETTINGS.autoSearch).toBe(true);
        expect(DEFAULT_SETTINGS.autoLoadCachedSubtitle).toBe(true);
    });

    it("AVSub 账号默认为空（访客模式）", () => {
        expect(DEFAULT_SETTINGS.accounts.avsub).toEqual({username: "", password: ""});
    });

    it("自动上传字幕到 115 默认关闭（当前目录与同番号目录都不开启）", () => {
        expect(DEFAULT_SETTINGS.upload).toEqual({enabled: false, uploadAllSameCode: false});
    });
});

describe("SettingsService", () => {
  beforeEach(() => {
    // clear GM storage between tests
    const store = (globalThis as any).__gmStore;
    if (store) store.clear();
  });

  it("load 在无持久化时返回默认设置", async () => {
    const service = new SettingsService();
    const settings = await service.load();
    expect(settings.enabled).toBe(DEFAULT_SETTINGS.enabled);
    expect(settings.style.fontSize).toBe(DEFAULT_SETTINGS.style.fontSize);
  });

  it("save 后 load 返回保存的值", async () => {
    const service = new SettingsService();
    await service.save({ ...DEFAULT_SETTINGS, enabled: false });
    const loaded = await service.load();
    expect(loaded.enabled).toBe(false);
  });

  it("update 合并 patch 到当前设置", async () => {
    const service = new SettingsService();
    const result = await service.update({ enabled: false });
    expect(result.enabled).toBe(false);
    expect(result.style.fontSize).toBe(DEFAULT_SETTINGS.style.fontSize);
  });

  it("mergeDefaults 合并嵌套字段", async () => {
    const service = new SettingsService();
    const result = await service.update({ style: { ...DEFAULT_SETTINGS.style, fontSize: 48 } });
    expect(result.style.fontSize).toBe(48);
    expect(result.style.color).toBe(DEFAULT_SETTINGS.style.color);
  });

  it("新实例读取已保存的设置", async () => {
    const s1 = new SettingsService();
    await s1.save({ ...DEFAULT_SETTINGS, debug: true });

    const s2 = new SettingsService();
    const loaded = await s2.load();
    expect(loaded.debug).toBe(true);
  });

    it("旧默认字体 Arial 迁移为中文字幕字体", async () => {
        const store = (globalThis as any).__gmStore as Map<string, unknown>;
        store.set("115-subtitle-assistant-settings", {style: {fontFamily: "Arial, sans-serif"}});

        const service = new SettingsService();
        const loaded = await service.load();
        expect(loaded.style.fontFamily).toContain("PingFang SC");
    });

    it("保留用户自定义字体", async () => {
        const store = (globalThis as any).__gmStore as Map<string, unknown>;
        store.set("115-subtitle-assistant-settings", {style: {fontFamily: '"Custom Font", serif'}});

        const service = new SettingsService();
        const loaded = await service.load();
        expect(loaded.style.fontFamily).toBe('"Custom Font", serif');
    });

    it("旧版本没有 autoSearch 开关时，false 视为旧默认值并迁移为开启", async () => {
        const store = (globalThis as any).__gmStore as Map<string, unknown>;
        store.set("115-subtitle-assistant-settings", {autoSearch: false, enabled: true});

        const service = new SettingsService();
        const loaded = await service.load();
        expect(loaded.autoSearch).toBe(true);
        expect(loaded.settingsVersion).toBeGreaterThan(1);
    });

    it("v2 配置里用户显式关闭 autoSearch 时保持不变", async () => {
        const store = (globalThis as any).__gmStore as Map<string, unknown>;
        store.set("115-subtitle-assistant-settings", {
            settingsVersion: 2,
            autoSearch: false,
        });

        const service = new SettingsService();
        const loaded = await service.load();
        expect(loaded.autoSearch).toBe(false);
    });

  it("旧配置没有 accounts 时 load 补全空的 AVSub 账号", async () => {
    const store = (globalThis as any).__gmStore as Map<string, unknown>;
    store.set("115-subtitle-assistant-settings", {enabled: true});

    const loaded = await new SettingsService().load();
    expect(loaded.accounts.avsub).toEqual({username: "", password: ""});
  });

  it("accounts 嵌套字段合并默认值：只存用户名时密码补空，存了账号密码则完整保留", async () => {
    const store = (globalThis as any).__gmStore as Map<string, unknown>;
    store.set("115-subtitle-assistant-settings", {accounts: {avsub: {username: "user@example.com"}}});
    const partial = await new SettingsService().load();
    expect(partial.accounts.avsub).toEqual({username: "user@example.com", password: ""});

    store.clear();
    store.set("115-subtitle-assistant-settings", {
        accounts: {avsub: {username: "user@example.com", password: "secret"}},
    });
    const full = await new SettingsService().load();
    expect(full.accounts.avsub).toEqual({username: "user@example.com", password: "secret"});
  });

  it("update 可以用 accounts.avsub 持久化与清除账号", async () => {
    const service = new SettingsService();
    const saved = await service.update({
      accounts: {...DEFAULT_SETTINGS.accounts, avsub: {username: "user@example.com", password: "pw"}},
    });
    expect(saved.accounts.avsub).toEqual({username: "user@example.com", password: "pw"});

    const reloaded = await new SettingsService().load();
    expect(reloaded.accounts.avsub.username).toBe("user@example.com");

    await service.update({
      accounts: {...saved.accounts, avsub: {username: "", password: ""}},
    });
    const cleared = await new SettingsService().load();
    expect(cleared.accounts.avsub).toEqual({username: "", password: ""});
  });

  it("旧配置没有 upload 时补默认关闭；两个开关只认显式 true", async () => {
    const store = (globalThis as any).__gmStore as Map<string, unknown>;
    store.set("115-subtitle-assistant-settings", {enabled: true});
    const legacy = await new SettingsService().load();
    expect(legacy.upload).toEqual({enabled: false, uploadAllSameCode: false});

    store.clear();
    store.set("115-subtitle-assistant-settings", {
      upload: {enabled: true, uploadAllSameCode: "yes"},
    });
    const partial = await new SettingsService().load();
    expect(partial.upload).toEqual({enabled: true, uploadAllSameCode: false});

    store.clear();
    store.set("115-subtitle-assistant-settings", {
      upload: {enabled: true, uploadAllSameCode: true},
    });
    const full = await new SettingsService().load();
    expect(full.upload).toEqual({enabled: true, uploadAllSameCode: true});
  });

  it("update 可以持久化自动上传设置", async () => {
    const service = new SettingsService();
    const saved = await service.update({
      upload: {enabled: true, uploadAllSameCode: true},
    });
    expect(saved.upload).toEqual({enabled: true, uploadAllSameCode: true});

    const reloaded = await new SettingsService().load();
    expect(reloaded.upload).toEqual({enabled: true, uploadAllSameCode: true});

    const patched = await service.update({upload: {...saved.upload, uploadAllSameCode: false}});
    expect(patched.upload).toEqual({enabled: true, uploadAllSameCode: false});
  });

  it("缓存避免重复读取", async () => {
    const service = new SettingsService();
    const a = await service.load();
    const b = await service.load();
    expect(a).toBe(b);
  });
});
