import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createOwnedProcesses, realExec } from "../core/effects.ts";
import { encodeVideo } from "../core/media.ts";
import { realAudioBuildFiles } from "./wire.ts";
import { checkAudioCapturePermission, ensureAudioTapBinary, findSimulatedAppPid, startIOSAudioCapture } from "./audio.ts";
import { developerEnvironment, simctl } from "./simulator.ts";
import { readFrameSeconds, recordIOSVideo } from "./video.ts";

// Opt-in: UX_EVIDENCE_IOS_AUDIO_XCODE=/Applications/Xcode-27.1.0.app UX_EVIDENCE_IOS_AUDIO_RUNTIME=com.apple.CoreSimulator.SimRuntime.iOS-27-0 \
//   npx vitest run src/ios/audio.smoke.test.ts
// Needs macOS audio-capture permission for the app running it. Records a test app that flashes and beeps once a
// second in a new simulator, and checks every beep lands within 150 ms of its flash in the encoded video.
const xcodePath = process.env.UX_EVIDENCE_IOS_AUDIO_XCODE;
const runtime = process.env.UX_EVIDENCE_IOS_AUDIO_RUNTIME;
const BUNDLE_ID = "fm.playola.ux-evidence.sync-fixture";
const RECORD_MS = 6000;

async function run(command: string, args: string[], env = process.env): Promise<string> {
  const result = await realExec(command, args, { env });
  if (result.exitCode !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout + result.stderr;
}

async function buildFixture(directory: string, env: NodeJS.ProcessEnv): Promise<string> {
  const source = join(import.meta.dirname, "sync-fixture");
  const app = join(directory, "SyncFixture.app");
  await mkdir(app);
  await copyFile(join(source, "Info.plist"), join(app, "Info.plist"));
  await run("xcrun", ["--sdk", "iphonesimulator", "swiftc", "-parse-as-library", "-target", "arm64-apple-ios18.0-simulator",
    join(source, "SyncFixture.swift"), "-o", join(app, "SyncFixture")], env);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=1000:duration=0.1", "-ac", "2", "-ar", "48000", join(app, "tone.wav")]);
  await run("codesign", ["-s", "-", app]);
  return app;
}

function onsets(log: string, pattern: RegExp): number[] {
  return [...log.matchAll(pattern)].map((match) => Number(match[1]));
}

describe.skipIf(xcodePath === undefined || runtime === undefined)("iPhone video sound", () => {
  it("each tone lines up with its flash in the published video", async () => {
    const settings = { xcodePath: xcodePath! };
    const env = developerEnvironment(settings);
    const directory = await mkdtemp(join(tmpdir(), "uxe-audio-"));
    const processes = createOwnedProcesses(new AbortController().signal);
    let udid: string | undefined;
    try {
      const { binaryPath } = await ensureAudioTapBinary(
        { settings, homeDirectory: homedir() },
        { exec: realExec, files: realAudioBuildFiles },
      );
      await checkAudioCapturePermission(binaryPath, realExec);
      const app = await buildFixture(directory, env);
      udid = (await simctl(settings, realExec, ["create", "uxe-audio-smoke", "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", runtime!])).trim();
      await simctl(settings, realExec, ["boot", udid]);
      await simctl(settings, realExec, ["bootstatus", udid, "-b"]);
      await simctl(settings, realExec, ["install", udid, app]);
      await simctl(settings, realExec, ["launch", udid, BUNDLE_ID]);

      const rawPath = join(directory, "recording.mov");
      const video = await recordIOSVideo({ udid, rawPath, environment: env }, async (marks) => {
        await marks.begin();
        await new Promise((resolve) => setTimeout(resolve, RECORD_MS));
        marks.end();
      }, {
        start: processes.start,
        frameSeconds: (path) => readFrameSeconds(path, realExec),
        now: () => Number(process.hrtime.bigint() / 1_000n) / 1_000,
        startAudio: async () => startIOSAudioCapture({
          binaryPath,
          pid: await findSimulatedAppPid({ settings, udid: udid!, bundleId: BUNDLE_ID }, realExec),
          outputPath: join(directory, "recording.caf"),
        }, { start: processes.start }),
      });
      expect(video.audio).not.toBe("silence");

      const published = join(directory, "after.mp4");
      await encodeVideo({ sourcePath: video.path, destinationPath: published, exec: realExec, stat, trim: video.trim, audio: video.audio });
      const streams = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,channels", "-of", "csv=p=0", published]);
      expect(streams.trim().split("\n")).toEqual(["h264", "aac,2"]);

      const picture = await run("ffmpeg", ["-i", published, "-vf", "fps=60,blackdetect=d=0.01:pix_th=0.5", "-an", "-f", "null", "-"]);
      const sound = await run("ffmpeg", ["-i", published, "-af", "silencedetect=n=-40dB:d=0.05", "-vn", "-f", "null", "-"]);
      // The last tone can be cut off by the trim, so only flashes and tones with a full second after them count.
      const duration = video.trim.durationSeconds;
      const flashes = onsets(picture, /black_end:([\d.]+)/g).filter((flash) => flash < duration - 1);
      const tones = onsets(sound, /silence_end: ([\d.]+)/g).filter((tone) => tone < duration - 1);
      expect(tones.length).toBeGreaterThanOrEqual(3);
      expect(tones).toHaveLength(flashes.length);
      for (const [index, tone] of tones.entries()) {
        expect(Math.abs(tone - flashes[index]!)).toBeLessThan(0.15);
      }
    } finally {
      await processes.stopAll();
      if (udid !== undefined) {
        await simctl(settings, realExec, ["shutdown", udid]).catch(() => undefined);
        await simctl(settings, realExec, ["delete", udid]).catch(() => undefined);
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 5 * 60 * 1000);
});
