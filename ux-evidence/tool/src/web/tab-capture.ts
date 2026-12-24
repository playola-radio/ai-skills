import { writeFile } from "node:fs/promises";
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

interface RecorderWindow {
  uxEvidenceChunk(base64: string): Promise<void>;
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
    await recorder.evaluate(startRecording, { ...size, timeoutMs: START_TIMEOUT_MS });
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

// Runs inside the recorder page. Chunks are sent one at a time, in order, and stop waits for the last one.
// Voice-call processing (echo cancellation, noise suppression, gain control, mono) is off so music and volume
// changes are recorded as played.
async function startRecording({ width, height, timeoutMs }: VideoSize & { timeoutMs: number }): Promise<void> {
  const recorderWindow = window as unknown as RecorderWindow;
  let failure = "";
  async function begin(): Promise<void> {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30, width, height },
      audio: {
        suppressLocalAudioPlayback: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2,
      },
      selfBrowserSurface: "exclude",
    } as DisplayMediaStreamOptions);
    if (stream.getAudioTracks().length === 0) throw new Error("tab capture has no sound track");

    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp9,opus", videoBitsPerSecond: 4_000_000 });
    let sent = Promise.resolve();
    recorder.ondataavailable = (event) => {
      if (event.data.size === 0) return;
      const data = event.data;
      sent = sent.then(async () => {
        const bytes = new Uint8Array(await data.arrayBuffer()) as Uint8Array & { toBase64(): string };
        await recorderWindow.uxEvidenceChunk(bytes.toBase64());
      });
    };
    recorderWindow.uxEvidenceStop = () => new Promise<void>((resolve, reject) => {
      const failed = () => new Error(`tab capture ended before the flow finished${failure && `: ${failure}`}`);
      if (recorder.state === "inactive") {
        reject(failed());
        return;
      }
      recorder.onstop = () => {
        for (const track of stream.getTracks()) track.stop();
        sent.then(() => (failure ? reject(failed()) : resolve()), reject);
      };
      recorder.stop();
    });
    await new Promise((resolve, reject) => {
      recorder.onerror = (event) => {
        failure = String((event as ErrorEvent).error ?? "recorder error");
        reject(new Error(`tab capture failed: ${failure}`));
      };
      recorder.onstart = resolve;
      recorder.start(500);
    });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`tab capture did not start within ${timeoutMs} ms`)), timeoutMs);
  });
  await Promise.race([begin(), timeout]).finally(() => clearTimeout(timer));
}
