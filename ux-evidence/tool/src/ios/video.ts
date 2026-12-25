import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { within, type Exec, type ExecResult, type OwnedProcesses, type StartedProcess } from "../core/effects.ts";
import type { AudioTrack, VideoTrim } from "../core/media.ts";
import type { AudioRecorder, RecordedAudio } from "./audio.ts";

// Called by the generated Maestro scripts around flow.yaml: begin after setup, end after the last step.
export interface FlowMarks {
  begin(): Promise<void>;
  end(): void;
}

export interface VideoRecorderDependencies {
  start: OwnedProcesses["start"];
  frameSeconds(path: string): Promise<number[]>;
  startAudio(): Promise<AudioRecorder>;
  now(): number;
  readyTimeoutMs?: number;
  finalizeTimeoutMs?: number;
}

// simctl prints this once frames are being written; until then a tap would not be in the video.
const RECORDING_STARTED = "Recording started";
const READY_TIMEOUT_MS = 8000;
const FINALIZE_TIMEOUT_MS = 30_000;
const LEAD_SECONDS = 0.5;
const TAIL_SECONDS = 1;

function tail(text: string, lineCount: number): string {
  return text.trimEnd().split("\n").slice(-lineCount).join("\n");
}

// The raw video starts when the recorder is ready; the published part runs from begin to end. Maestro marks the
// end only after the last step has settled, so no hold is added.
export function measuredWindow(times: { readyAt: number; beginAt: number; endAt: number }): VideoTrim {
  return { startSeconds: (times.beginAt - times.readyAt) / 1000, durationSeconds: (times.endAt - times.beginAt) / 1000 };
}

// The simulator writes a frame only when the screen changes, so the raw frame times show when the flow's first
// and last actions appeared. Maestro can be slow to reach begin and end on a busy machine; the published part
// is narrowed to just around those changes, never past the marks.
export function fitToScreenChanges(window: VideoTrim, frameSeconds: readonly number[]): VideoTrim {
  const end = window.startSeconds + window.durationSeconds;
  const changes = frameSeconds.filter((seconds) => seconds > window.startSeconds && seconds <= end);
  if (changes.length === 0) return window;
  const startSeconds = Math.max(window.startSeconds, Math.min(...changes) - LEAD_SECONDS);
  const until = Math.min(end, Math.max(...changes) + TAIL_SECONDS);
  return { startSeconds, durationSeconds: until - startSeconds };
}

// Reads packet times only (stream copy), so even a long recording is listed in moments.
export async function readFrameSeconds(path: string, exec: Exec): Promise<number[]> {
  const result = await exec("ffmpeg", ["-v", "error", "-i", path, "-map", "0:v:0", "-c", "copy", "-f", "framemd5", "-"], {});
  if (result.exitCode !== 0) {
    throw new Error(`ffmpeg could not read ${path} (exit ${result.exitCode}): ${tail(result.stderr, 5)}`);
  }
  const timeBase = /^#tb 0: (\d+)\/(\d+)$/m.exec(result.stdout);
  if (timeBase === null) throw new Error(`ffmpeg listed no time base for ${path}`);
  const unit = Number(timeBase[1]) / Number(timeBase[2]);
  return result.stdout.split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .map((line) => Number(line.split(",")[2]) * unit);
}

export async function recordIOSVideo(
  input: { udid: string; rawPath: string; environment: NodeJS.ProcessEnv },
  runFlow: (marks: FlowMarks) => Promise<void>,
  dependencies: VideoRecorderDependencies,
): Promise<{ path: string; trim: VideoTrim; audio: AudioTrack }> {
  const { udid, rawPath, environment } = input;
  const readyTimeoutMs = dependencies.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const finalizeTimeoutMs = dependencies.finalizeTimeoutMs ?? FINALIZE_TIMEOUT_MS;
  let recorder: StartedProcess | undefined;
  let audio: AudioRecorder | undefined;
  let beginning = false;
  let readyAt: number | undefined;
  let beginAt: number | undefined;
  let endAt: number | undefined;
  let stopping = false;
  let stoppedEarly = false;

  const begin = async () => {
    if (beginning) throw new Error("flow.yaml began the video twice");
    beginning = true;
    // Listening before the video starts, so no sound in the video is missed.
    audio = await dependencies.startAudio();
    let output = "";
    let announce: () => void = () => undefined;
    const announced = new Promise<void>((resolve) => { announce = resolve; });
    const started = dependencies.start("xcrun", ["simctl", "io", udid, "recordVideo", "--codec=h264", "--force", rawPath], {
      env: environment,
      onOutput: (text) => {
        output += text;
        if (readyAt === undefined && output.includes(RECORDING_STARTED)) {
          readyAt = dependencies.now();
          announce();
        }
      },
    });
    recorder = started;
    void started.finished.then(() => { if (!stopping) stoppedEarly = true; }, () => undefined);
    const exitedEarly = started.finished.then((result) => {
      throw new Error(`simctl recordVideo exited before recording (exit ${result.exitCode}): ${tail(result.stderr || result.stdout, 5)}`);
    });
    await within(Promise.race([announced, exitedEarly]), readyTimeoutMs,
      `the simulator video recorder did not start within ${readyTimeoutMs / 1000} s`);
    beginAt = dependencies.now();
  };
  const end = () => {
    if (beginAt !== undefined) endAt ??= dependencies.now();
  };

  let flowError: unknown;
  try {
    await runFlow({ begin, end });
  } catch (error) {
    flowError = error;
  }
  stopping = true;
  recorder?.interrupt();
  const [videoStop, audioStop] = await Promise.allSettled([
    recorder && within<ExecResult>(recorder.finished, finalizeTimeoutMs,
      `the simulator video recorder did not finish within ${finalizeTimeoutMs / 1000} s`),
    audio?.stop(),
  ]);
  if (flowError !== undefined) throw flowError;
  if (videoStop.status === "rejected") throw videoStop.reason;
  const stopped = videoStop.value;
  if (stopped === undefined) throw new Error("flow.yaml finished without starting the video");
  if (stoppedEarly) throw new Error(`simctl recordVideo stopped before flow.yaml finished (exit ${stopped.exitCode})`);
  if (stopped.exitCode !== 0) {
    throw new Error(`simctl recordVideo failed (exit ${stopped.exitCode}): ${tail(stopped.stderr || stopped.stdout, 5)}`);
  }
  if (readyAt === undefined || beginAt === undefined) throw new Error("flow.yaml finished without starting the video");
  if (endAt === undefined) throw new Error("flow.yaml finished without reaching the end of the recorded part");
  const window = measuredWindow({ readyAt, beginAt, endAt });
  if (audioStop.status === "rejected") throw audioStop.reason;
  const recorded: RecordedAudio | undefined = audioStop.value;
  return {
    path: rawPath,
    trim: fitToScreenChanges(window, await dependencies.frameSeconds(rawPath)),
    audio: recorded ? { path: recorded.path, offsetSeconds: (recorded.firstSampleAt - readyAt) / 1000 } : "silence",
  };
}

export interface MarkServer {
  beginUrl: string;
  endUrl: string;
  close(): Promise<void>;
}

// Loopback only, on a free port, under a random path so nothing else on the machine can move the marks.
export async function serveFlowMarks(marks: FlowMarks): Promise<MarkServer> {
  const token = randomUUID();
  const server = createServer((request, response) => {
    response.setHeader("connection", "close");
    const answer = (status: number, body: string) => { response.statusCode = status; response.end(body); };
    if (request.method !== "POST") return answer(404, "");
    if (request.url === `/${token}/begin`) {
      marks.begin().then(() => answer(200, "ok"), (error: unknown) => {
        answer(500, error instanceof Error ? error.message : String(error));
      });
      return;
    }
    if (request.url === `/${token}/end`) {
      marks.end();
      return answer(200, "ok");
    }
    answer(404, "");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${token}`;
  return {
    beginUrl: `${base}/begin`,
    endUrl: `${base}/end`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

// Runs inside Maestro (its JavaScript `http` client); a non-200 answer fails the flow.
export function renderMarkScript(url: string): string {
  return [
    `var response = http.post(${JSON.stringify(url)}, { body: "" });`,
    'if (response.status !== 200) throw new Error("UX evidence video: " + response.body);',
    "",
  ].join("\n");
}
