import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realExec, realStat } from "../core/effects.ts";
import { encodeVideo } from "../core/media.ts";
import { startTabCapture, tabCaptureLaunchOptions } from "./tab-capture.ts";

function fakeBrowser(recorderEvaluate: () => Promise<unknown>) {
  const events: string[] = [];
  const recorderPage = {
    route: async () => {},
    goto: async () => {},
    exposeBinding: async () => {},
    evaluate: recorderEvaluate,
  };
  const browser = {
    newContext: async () => ({
      newPage: async () => recorderPage,
      close: async () => { events.push("recorder:close"); },
    }),
  } as unknown as Browser;
  const targetPage = { evaluate: async () => {} } as unknown as Page;
  const input = { browser, targetPage, titleToken: "t", size: { width: 640, height: 360 }, outputPath: "/out/raw.webm" };
  return { events, input };
}

describe("startTabCapture", () => {
  it("closes the recorder when the capture cannot start", async () => {
    const { events, input } = fakeBrowser(async () => { throw new Error("tab capture did not start within 10000 ms"); });
    await expect(startTabCapture(input)).rejects.toThrow("tab capture did not start within 10000 ms");
    expect(events).toEqual(["recorder:close"]);
  });

  it("fails instead of writing an empty recording", async () => {
    const written: string[] = [];
    const { events, input } = fakeBrowser(async () => {});
    const capture = await startTabCapture(input, async (path) => { written.push(path); });
    await expect(capture.stop()).rejects.toThrow("tab capture recorded nothing");
    expect(events).toEqual(["recorder:close"]);
    expect(written).toEqual([]);
  });
});

// Each page is black, then 300 ms after loading turns white and plays a tone for 300 ms, through Web Audio or
// through an <audio> element whose file comes from another origin without CORS headers.
function flashPage(source: "web-audio" | "media-element"): string {
  const play = source === "web-audio"
    ? "const c = new AudioContext(); const o = c.createOscillator(); o.frequency.value = 800; o.connect(c.destination); o.start(); setTimeout(() => o.stop(), 300);"
    : "new Audio('https://cdn.test/tone.wav').play();";
  return `<!doctype html><title>app</title><body style="margin:0;background:#000"><script>
    setTimeout(() => { document.body.style.background = "#fff"; ${play}
      setTimeout(() => { document.body.style.background = "#000"; }, 300); }, 300);
  </script></body>`;
}

function onsets(stderr: string, key: "black_end" | "silence_end"): number[] {
  return [...stderr.matchAll(new RegExp(`${key}: ?([0-9.]+)`, "g"))].map((match) => Number(match[1]));
}

describe("tab capture in real Chromium", () => {
  let directory: string;
  beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "uxe-tab-capture-")); });
  afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

  it("records picture and sound together through a reload and a navigation", async () => {
    const tonePath = join(directory, "tone.wav");
    const tone = await realExec("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", tonePath]);
    expect(tone.stderr).toBe("");
    const titleToken = `ux-evidence-test-${randomUUID()}`;
    const size = { width: 640, height: 360 };
    const rawPath = join(directory, "raw.webm");
    const browser = await chromium.launch(tabCaptureLaunchOptions(titleToken));
    try {
      const context = await browser.newContext({ viewport: size });
      await context.route("https://app.test/web-audio", (route) => route.fulfill({ contentType: "text/html", body: flashPage("web-audio") }));
      await context.route("https://app.test/media-element", (route) => route.fulfill({ contentType: "text/html", body: flashPage("media-element") }));
      await context.route("https://cdn.test/tone.wav", async (route) => route.fulfill({ contentType: "audio/wav", body: await readFile(tonePath) }));
      const page = await context.newPage();
      const capture = await startTabCapture({ browser, targetPage: page, titleToken, size, outputPath: rawPath });
      await page.goto("https://app.test/web-audio");
      await page.waitForTimeout(1000);
      await page.reload();
      await page.waitForTimeout(1000);
      await page.goto("https://app.test/media-element");
      await page.waitForTimeout(1000);
      await capture.stop();
    } finally {
      await browser.close();
    }

    const videoPath = join(directory, "after.mp4");
    await encodeVideo({ sourcePath: rawPath, destinationPath: videoPath, exec: realExec, stat: realStat, size });
    const streams = await realExec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", videoPath]);
    expect(streams.stdout.trim().split("\n")).toEqual(["h264,640,360", "aac"]);

    const flashes = onsets((await realExec("ffmpeg", ["-i", videoPath, "-vf", "blackdetect=d=0.05:pix_th=0.5", "-an", "-f", "null", "-"])).stderr, "black_end");
    const tones = onsets((await realExec("ffmpeg", ["-i", videoPath, "-af", "silencedetect=n=-40dB:d=0.1", "-vn", "-f", "null", "-"])).stderr, "silence_end");
    expect(flashes.length).toBeGreaterThanOrEqual(3);
    expect(tones.length).toBeGreaterThanOrEqual(3);
    for (let index = 0; index < 3; index += 1) expect(Math.abs(tones[index]! - flashes[index]!)).toBeLessThan(0.15);
  }, 60_000);
});
