// Records the sound of one simulated app with the audio-tap helper (audio-tap.swift), built on demand.
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IOSSettings } from "../core/config.ts";
import { within, type Exec, type ExecResult, type OwnedProcesses } from "../core/effects.ts";
import { developerEnvironment } from "./simulator.ts";

export interface RecordedAudio {
  path: string;
  firstSampleAt: number; // CLOCK_MONOTONIC_RAW ms
}

export interface AudioRecorder {
  // Resolves undefined when the app made no sound.
  stop(): Promise<RecordedAudio | undefined>;
}

export interface AudioBuildFiles {
  readTextFile(path: string): Promise<string>;
  isExecutable(path: string): Promise<boolean>;
  makeDirectory(path: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

const READY_TIMEOUT_MS = 8000;
const FINALIZE_TIMEOUT_MS = 10_000;
const PERMISSION_EXIT = 3;

function tail(text: string, lineCount: number): string {
  return text.trimEnd().split("\n").slice(-lineCount).join("\n");
}

function permissionError(stderr: string): Error {
  const status = /audio capture permission is (.+)/.exec(stderr)?.[1] ?? "unknown";
  return new Error(
    `iPhone videos record the app's sound, which needs macOS audio-capture permission (${status}). Open System Settings → ` +
    "Privacy & Security → Screen & System Audio Recording, and under \"System Audio Recording Only\" add and turn on the " +
    "app that runs this command (Conductor, or your terminal app). Then run it again.",
  );
}

function helperError(command: string, result: ExecResult): Error {
  if (result.exitCode === PERMISSION_EXIT) return permissionError(result.stderr);
  return new Error(`audio-tap ${command} failed (exit ${result.exitCode}): ${tail(result.stderr, 5)}`);
}

export async function ensureAudioTapBinary(
  input: { settings: Pick<IOSSettings, "xcodePath">; homeDirectory: string; sourcePath?: string; arch?: string; pid?: number },
  dependencies: { exec: Exec; files: AudioBuildFiles },
): Promise<{ binaryPath: string; swiftVersion: string }> {
  const { exec, files } = dependencies;
  const sourcePath = input.sourcePath ?? fileURLToPath(new URL("./audio-tap.swift", import.meta.url));
  const env = developerEnvironment(input.settings);
  const version = await exec("xcrun", ["swiftc", "--version"], { env });
  if (version.exitCode !== 0) throw new Error(`swiftc is not runnable (exit ${version.exitCode}): ${tail(version.stderr, 5)}`);
  const hash = createHash("sha256")
    .update(await files.readTextFile(sourcePath))
    .update(version.stdout)
    .update(input.arch ?? process.arch)
    .digest("hex")
    .slice(0, 16);
  const directory = join(input.homeDirectory, ".cache", "playola-ux", "ios");
  const binaryPath = join(directory, `audio-tap-${hash}`);
  const built = { binaryPath, swiftVersion: version.stdout.split("\n")[0]!.trim() };
  if (await files.isExecutable(binaryPath)) return built;

  await files.makeDirectory(directory);
  const temporary = join(directory, `.audio-tap-${hash}.${input.pid ?? process.pid}.${randomUUID()}.tmp`);
  try {
    const compiled = await exec("xcrun", ["swiftc", "-O", sourcePath, "-o", temporary], { env });
    if (compiled.exitCode !== 0) {
      throw new Error(`could not compile the audio helper (exit ${compiled.exitCode}): ${tail(compiled.stderr, 20)}`);
    }
    await files.chmod(temporary, 0o755);
    await files.rename(temporary, binaryPath);
  } catch (error) {
    await files.remove(temporary);
    throw error;
  }
  return built;
}

export async function checkAudioCapturePermission(binaryPath: string, exec: Exec): Promise<void> {
  const result = await exec(binaryPath, ["check"], {});
  if (result.exitCode !== 0) throw helperError("check", result);
}

export async function findSimulatedAppPid(
  input: { udid: string; bundleId: string; environment: NodeJS.ProcessEnv },
  exec: Exec,
): Promise<number> {
  const result = await exec("xcrun", ["simctl", "spawn", input.udid, "launchctl", "list"], { env: input.environment });
  if (result.exitCode !== 0) {
    throw new Error(`simctl spawn launchctl list failed (exit ${result.exitCode}): ${tail(result.stderr, 5)}`);
  }
  // Lines are <pid> <status> <label>; a stopped job has "-" for its pid.
  const pids = result.stdout.split("\n").flatMap((line) => {
    const [pid = "", , label = ""] = line.split(/\s+/);
    return /^\d+$/.test(pid) && label.startsWith(`UIKitApplication:${input.bundleId}[`) ? [Number(pid)] : [];
  });
  if (pids.length !== 1) {
    throw new Error(`expected one running ${input.bundleId} process in the simulator, found ${pids.length}`);
  }
  return pids[0]!;
}

type HelperEvent =
  | { event: "ready" }
  | { event: "first-sample"; atMs: number }
  | { event: "stopped"; frames: number; appExited: boolean };

export async function startIOSAudioCapture(
  input: { binaryPath: string; pid: number; outputPath: string },
  dependencies: { start: OwnedProcesses["start"]; readyTimeoutMs?: number; finalizeTimeoutMs?: number },
): Promise<AudioRecorder> {
  const readyTimeoutMs = dependencies.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const finalizeTimeoutMs = dependencies.finalizeTimeoutMs ?? FINALIZE_TIMEOUT_MS;
  let pending = "";
  let firstSampleAt: number | undefined;
  let stopped: { frames: number; appExited: boolean } | undefined;
  let announce: () => void = () => undefined;
  const announced = new Promise<void>((resolve) => { announce = resolve; });
  const helper = dependencies.start(input.binaryPath, ["record", String(input.pid), input.outputPath], {
    onStdout: (text) => {
      const lines = (pending + text).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const message = JSON.parse(line) as HelperEvent;
        if (message.event === "ready") announce();
        else if (message.event === "first-sample") firstSampleAt = message.atMs;
        else stopped = message;
      }
    },
  });
  let exited = false;
  void helper.finished.then(() => { exited = true; }, () => undefined);
  const exitedEarly = helper.finished.then((result) => { throw helperError("record", result); });
  try {
    await within(Promise.race([announced, exitedEarly]), readyTimeoutMs,
      `the audio recorder did not start within ${readyTimeoutMs / 1000} s`);
  } catch (error) {
    helper.interrupt();
    throw error;
  }

  return {
    async stop() {
      const stoppedEarly = exited;
      helper.interrupt();
      const result = await within(helper.finished, finalizeTimeoutMs,
        `the audio recorder did not finish within ${finalizeTimeoutMs / 1000} s`);
      if (result.exitCode !== 0) throw helperError("record", result);
      if (stoppedEarly) throw new Error("the audio recorder stopped before flow.yaml finished");
      if (stopped === undefined) throw new Error("the audio recorder exited without finishing its file");
      if (stopped.appExited) {
        throw new Error(`the app (pid ${input.pid}) quit during flow.yaml, so its sound cannot be recorded; ` +
          "fix the crash, or move any relaunch into setup.yaml");
      }
      if (firstSampleAt === undefined) return undefined;
      if (stopped.frames === 0) throw new Error("the audio recorder wrote no sound");
      return { path: input.outputPath, firstSampleAt };
    },
  };
}
