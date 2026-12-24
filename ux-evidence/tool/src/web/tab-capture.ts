import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, LaunchOptions, Page } from "playwright";
import type { VideoSize } from "../core/media.ts";

// Chromium's own tab capture records exactly what one tab shows and plays, so picture and sound stay in sync,
// survive navigations and cannot mix with other recordings on the machine. It needs full Chromium (the default
// headless shell has no getDisplayMedia), sound left unmuted (Playwright mutes by default, which captures
// silence), and no audio output device so nothing reaches the speakers. The capture picker is skipped by
// selecting the tab whose title holds the token.
export function tabCaptureLaunchOptions(titleToken: string): LaunchOptions {
  return {
    channel: "chromium",
    ignoreDefaultArgs: ["--mute-audio"],
    args: [
      `--auto-select-tab-capture-source-by-title=${titleToken}`,
      "--autoplay-policy=no-user-gesture-required",
      "--disable-audio-output",
    ],
  };
}

export interface TabCapture {
  stop(): Promise<void>;
}

export interface StartTabCaptureInput {
  browser: Browser;
  targetPage: Page;
  titleToken: string;
  size: VideoSize;
  outputPath: string;
}

// getDisplayMedia exists only on a secure page, so the recorder gets a made-up https page served by a route.
const RECORDER_URL = "https://tab-capture.invalid/";
const START_TIMEOUT_MS = 10_000;
const RECORDER_SCRIPT = join(import.meta.dirname, "tab-recorder.js");

interface RecorderWindow {
  uxEvidenceStart(options: VideoSize & { timeoutMs: number }): Promise<void>;
  uxEvidenceStop(): Promise<void>;
}

export async function startTabCapture(input: StartTabCaptureInput): Promise<TabCapture> {
  const { browser, targetPage, titleToken, size, outputPath } = input;
  await targetPage.evaluate((title) => { document.title = title; }, titleToken);
  const recorderContext = await browser.newContext();
  try {
    const recorder = await recorderContext.newPage();
    await recorder.route(RECORDER_URL, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title></title>" }));
    await recorder.goto(RECORDER_URL);
    const chunks: Buffer[] = [];
    await recorder.exposeFunction("uxEvidenceChunk", (base64: string) => { chunks.push(Buffer.from(base64, "base64")); });
    await recorder.addScriptTag({ path: RECORDER_SCRIPT });
    await recorder.evaluate((options) => (window as unknown as RecorderWindow).uxEvidenceStart(options), { ...size, timeoutMs: START_TIMEOUT_MS });
    return {
      async stop() {
        try {
          await recorder.evaluate(() => (window as unknown as RecorderWindow).uxEvidenceStop());
        } finally {
          await recorderContext.close();
        }
        const data = Buffer.concat(chunks);
        if (data.length === 0) throw new Error("tab capture recorded nothing");
        await writeFile(outputPath, data);
      },
    };
  } catch (error) {
    await recorderContext.close();
    throw error;
  }
}
