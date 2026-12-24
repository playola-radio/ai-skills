import type { Browser, BrowserContextOptions, LaunchOptions } from "playwright";
import { describe, expect, it } from "vitest";
import { WEB_CONFIG } from "../core/test-fixtures.ts";
import { captureRevision, type BrowserDependencies, type CaptureRevisionInput } from "./browser.ts";
import type { EvidenceFlow } from "./flow-api.ts";

interface FakeOptions { loginFails?: boolean; captureFails?: boolean }

function setup(options: FakeOptions = {}) {
  const events: string[] = [];
  const contextOptions: BrowserContextOptions[] = [];
  const page = () => ({
    goto: async (url: string) => { events.push(`goto:${new URL(url).pathname}`); },
    waitForURL: async (predicate: (url: URL) => boolean) => {
      if (options.loginFails || !predicate(new URL("http://c/stations"))) throw new Error("timeout");
      events.push("wait:/stations");
    },
    screenshot: async ({ path }: { path: string }) => { events.push(`screenshot:${path}`); },
  });
  const browser = {
    newContext: async (opts: BrowserContextOptions = {}) => {
      events.push("context:create");
      contextOptions.push(opts);
      return {
        newPage: async () => page(),
        storageState: async () => { events.push("state:save"); return { cookies: [], origins: [] }; },
        close: async () => { events.push("context:close"); },
      };
    },
    close: async () => { events.push("browser:close"); },
  } as unknown as Browser;
  const launchOptions: LaunchOptions[] = [];
  const captureInputs: Parameters<BrowserDependencies["startTabCapture"]>[0][] = [];
  const launch: BrowserDependencies = {
    launchBrowser: async (opts) => { launchOptions.push(opts); return browser; },
    startTabCapture: async (captureInput) => {
      if (options.captureFails) throw new Error("tab capture did not start within 10 s");
      events.push("capture:start");
      captureInputs.push(captureInput);
      return { stop: async () => { events.push("capture:stop"); } };
    },
  };
  const flow: EvidenceFlow = {
    setup: async () => { events.push("flow:setup"); },
    demo: async () => { events.push("flow:demo"); },
  };
  const input: CaptureRevisionInput = {
    revision: "base", classification: "functional", clientUrl: "http://localhost:5173",
    startPath: "/stations", flow, outputDirectory: "/out", settings: WEB_CONFIG.web,
  };
  return { events, contextOptions, launchOptions, captureInputs, launch, input };
}

const shotFlow = (...names: string[]): EvidenceFlow => ({
  demo: async ({ shot }) => { for (const name of names) await shot(name); },
});

describe("captureRevision", () => {
  it("logs in and runs setup before the recorded context exists", async () => {
    const { events, launch, input } = setup();
    await captureRevision(input, launch);
    expect(events).toEqual(["context:create", "goto:/dev-user", "wait:/stations", "flow:setup", "state:save",
      "context:close", "context:create", "capture:start", "goto:/stations", "flow:demo", "capture:stop", "context:close",
      "browser:close"]);
  });

  it("records functional cases from the tab at exactly 1440x900 with fixed locale and timezone", async () => {
    const { contextOptions, captureInputs, launch, input } = setup();
    const capture = await captureRevision(input, launch);
    expect(contextOptions[1]).toMatchObject({ viewport: { width: 1440, height: 900 }, locale: "en-US", timezoneId: "America/Chicago" });
    expect(contextOptions[0]).toMatchObject({ viewport: { width: 1440, height: 900 }, locale: "en-US", timezoneId: "America/Chicago" });
    expect(contextOptions.map((options) => options.recordVideo)).toEqual([undefined, undefined]);
    expect(captureInputs[0]).toMatchObject({ size: { width: 1440, height: 900 }, outputPath: "/out/raw-base.webm" });
    expect(capture).toMatchObject({ videoPath: "/out/raw-base.webm", videoSize: { width: 1440, height: 900 } });
  });

  it("launches full Chromium with sound, selecting the recorded tab by a token unique to the run", async () => {
    const { launchOptions, captureInputs, launch, input } = setup();
    await captureRevision(input, launch);
    await captureRevision(input, launch);
    const [first, second] = captureInputs.map((captureInput) => captureInput.titleToken);
    expect(first).not.toBe(second);
    expect(launchOptions[0]).toMatchObject({ channel: "chromium", ignoreDefaultArgs: ["--mute-audio"] });
    expect(launchOptions[0]!.args).toEqual(expect.arrayContaining([
      `--auto-select-tab-capture-source-by-title=${first}`, "--disable-audio-output"]));
  });

  it("takes viewport, locale and timezone from the repository settings", async () => {
    const { contextOptions, captureInputs, launch, input } = setup();
    const settings = { viewport: { width: 390, height: 844 }, locale: "fr-FR", timezoneId: "Europe/Paris" };
    const capture = await captureRevision({ ...input, settings }, launch);
    expect(contextOptions[1]).toMatchObject(settings);
    expect(captureInputs[0]!.size).toEqual(settings.viewport);
    expect(capture.videoSize).toEqual(settings.viewport);
  });

  it("does not record video for visual cases", async () => {
    const { events, launchOptions, launch, input } = setup();
    const capture = await captureRevision({ ...input, classification: "visual", flow: shotFlow("stations-list") }, launch);
    expect(launchOptions).toEqual([{}]);
    expect(events).not.toContain("capture:start");
    expect(capture.videoPath).toBeUndefined();
  });

  it("names shots before- for base and after- for head", async () => {
    const { launch, input } = setup();
    const visual = { ...input, classification: "visual" as const, flow: shotFlow("stations-list") };
    const base = await captureRevision({ ...visual, revision: "base" }, launch);
    const head = await captureRevision({ ...visual, revision: "head" }, launch);
    expect(base.screenshots.get("stations-list")).toBe("/out/before-stations-list.png");
    expect(head.screenshots.get("stations-list")).toBe("/out/after-stations-list.png");
  });

  it("rejects a visual capture with no shots", async () => {
    const { launch, input } = setup();
    await expect(captureRevision({ ...input, classification: "visual", flow: { demo: async () => {} } }, launch))
      .rejects.toThrow("visual flow must call shot at least once");
  });

  it("rejects duplicate shot names", async () => {
    const { launch, input } = setup();
    await expect(captureRevision({ ...input, classification: "visual", flow: shotFlow("a", "a") }, launch))
      .rejects.toThrow("duplicate shot name: a");
  });

  it.each(["", "Bad Name", "a_b", "../x"])("rejects invalid shot name %j", async (name) => {
    const { launch, input } = setup();
    await expect(captureRevision({ ...input, classification: "visual", flow: shotFlow(name) }, launch))
      .rejects.toThrow(`invalid shot name: "${name}"`);
  });

  it("closes contexts and the browser when demo throws", async () => {
    const { events, launch, input } = setup();
    const flow: EvidenceFlow = { demo: async () => { throw new Error("demo broke"); } };
    await expect(captureRevision({ ...input, flow }, launch)).rejects.toThrow("demo broke");
    expect(events.slice(-2)).toEqual(["context:close", "browser:close"]);
  });

  it("reports a login that never reaches /stations", async () => {
    const { events, launch, input } = setup({ loginFails: true });
    await expect(captureRevision(input, launch)).rejects.toThrow("dev login did not reach /stations (base)");
    expect(events.at(-1)).toBe("browser:close");
  });

  it("closes the browser when the tab capture cannot start", async () => {
    const { events, launch, input } = setup({ captureFails: true });
    await expect(captureRevision(input, launch)).rejects.toThrow("tab capture did not start within 10 s");
    expect(events).not.toContain("flow:demo");
    expect(events.at(-1)).toBe("browser:close");
  });
});
