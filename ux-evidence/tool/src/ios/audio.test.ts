import { describe, expect, it, vi } from "vitest";
import type { Exec, ExecResult, OwnedProcesses } from "../core/effects.ts";
import {
  checkAudioCapturePermission, ensureAudioTapBinary, findSimulatedAppPid, startIOSAudioCapture, type AudioBuildFiles,
} from "./audio.ts";

const ok = { exitCode: 0, stdout: "", stderr: "" };
const settings = { xcodePath: "/Applications/Xcode.app" };

function build(options: { cached?: boolean; source?: string; version?: string; compileExit?: number } = {}) {
  const events: string[] = [];
  const exec = vi.fn<Exec>(async (_command, args) => {
    if (args.includes("--version")) return { ...ok, stdout: `${options.version ?? "Apple Swift version 6.2"}\nTarget: arm64\n` };
    events.push("compile");
    return { ...ok, exitCode: options.compileExit ?? 0, stderr: options.compileExit ? "error: no such module" : "" };
  });
  const files: AudioBuildFiles = {
    readTextFile: vi.fn(async () => options.source ?? "import CoreAudio"),
    isExecutable: vi.fn(async () => options.cached ?? false),
    makeDirectory: vi.fn(async () => {}),
    chmod: vi.fn(async (_path: string, mode: number) => { events.push(`chmod ${mode.toString(8)}`); }),
    rename: vi.fn(async () => { events.push("rename"); }),
    remove: vi.fn(async () => { events.push("remove"); }),
  };
  const run = (arch = "arm64") => ensureAudioTapBinary(
    { settings, homeDirectory: "/home/u", arch }, { exec, files });
  return { events, exec, files, run };
}

describe("ensureAudioTapBinary", () => {
  it("returns the cached helper without compiling", async () => {
    const { run, events } = build({ cached: true });
    const built = await run();
    expect(built.binaryPath).toMatch(/^\/home\/u\/\.cache\/playola-ux\/ios\/audio-tap-[0-9a-f]{16}$/);
    expect(built.swiftVersion).toBe("Apple Swift version 6.2");
    expect(events).toEqual([]);
  });

  it("compiles with the pinned Xcode to a temporary file and renames it into place", async () => {
    const { run, events, exec, files } = build();
    const { binaryPath } = await run();
    const [command, args, options] = exec.mock.calls[1]!;
    const temporary = args.at(-1)!;
    expect([command, ...args.slice(0, -1)]).toEqual(["xcrun", "swiftc", "-O", expect.stringMatching(/\/src\/ios\/audio-tap\.swift$/), "-o"]);
    expect(temporary).toMatch(/\/\.audio-tap-[0-9a-f]{16}\.[0-9a-f-]+\.tmp$/);
    expect(options?.env?.DEVELOPER_DIR).toBe("/Applications/Xcode.app/Contents/Developer");
    expect(events).toEqual(["compile", "chmod 755", "rename"]);
    expect(files.rename).toHaveBeenCalledWith(temporary, binaryPath);
  });

  it("removes the temporary file and reports the compiler when compiling fails", async () => {
    const { run, events } = build({ compileExit: 1 });
    await expect(run()).rejects.toThrow("could not compile the audio helper (exit 1): error: no such module");
    expect(events).toEqual(["compile", "remove"]);
  });

  it("builds a new helper when the source, the compiler or the architecture changes", async () => {
    const paths = await Promise.all([
      build({ cached: true }).run(),
      build({ cached: true, source: "import AVFoundation" }).run(),
      build({ cached: true, version: "Apple Swift version 6.3" }).run(),
      build({ cached: true }).run("x64"),
    ]);
    expect(new Set(paths.map((built) => built.binaryPath)).size).toBe(4);
  });
});

describe("checkAudioCapturePermission", () => {
  const checking = (result: Partial<ExecResult>) => checkAudioCapturePermission("/bin/audio-tap", async () => ({ ...ok, ...result }));

  it("passes when the helper may capture audio", async () => {
    await expect(checking({ stdout: "granted\n" })).resolves.toBeUndefined();
  });

  it("says which app to allow, and where, when permission is missing", async () => {
    await expect(checking({ exitCode: 3, stderr: "audio-tap: audio capture permission is denied\n" })).rejects.toThrow(
      "iPhone videos record the app's sound, which needs macOS audio-capture permission (denied). Open System Settings → " +
      "Privacy & Security → Screen & System Audio Recording, and under \"System Audio Recording Only\" add and turn on the " +
      "app that runs this command (Conductor, or your terminal app). Then run it again.");
  });

  it("reports the helper's error for any other failure", async () => {
    await expect(checking({ exitCode: 1, stderr: "audio-tap: boom\n" })).rejects.toThrow("audio-tap check failed (exit 1): audio-tap: boom");
  });
});

describe("findSimulatedAppPid", () => {
  const find = (lines: string[]) => {
    const exec = vi.fn<Exec>(async () => ({ ...ok, stdout: ["PID\tStatus\tLabel", ...lines, ""].join("\n") }));
    return { exec, pid: findSimulatedAppPid({ settings: { xcodePath: "/X.app" }, udid: "UDID-1", bundleId: "fm.app" }, exec) };
  };

  it("finds the one running process of the app", async () => {
    const { pid, exec } = find([
      "-\t0\tUIKitApplication:fm.app[dead][rb-legacy]",
      "11\t0\tUIKitApplication:fm.app.other[a1][rb-legacy]",
      "4242\t0\tUIKitApplication:fm.app[b2][rb-legacy]",
    ]);
    await expect(pid).resolves.toBe(4242);
    expect(exec).toHaveBeenCalledWith("xcrun", ["simctl", "spawn", "UDID-1", "launchctl", "list"],
      { env: expect.objectContaining({ DEVELOPER_DIR: "/X.app/Contents/Developer" }) });
  });

  it("fails when the app is not running", async () => {
    await expect(find(["-\t0\tUIKitApplication:fm.app[dead]"]).pid)
      .rejects.toThrow("expected one running fm.app process in the simulator, found 0");
  });

  it("fails rather than guess between two running processes", async () => {
    await expect(find(["1\t0\tUIKitApplication:fm.app[a]", "2\t0\tUIKitApplication:fm.app[b]"]).pid)
      .rejects.toThrow("found 2");
  });
});

describe("startIOSAudioCapture", () => {
  const STOPPED = '{"appExited":false,"event":"stopped","frames":960}\n';

  function helper() {
    let stdout: ((text: string) => void) | undefined;
    let finish: (result: ExecResult) => void = () => undefined;
    const finished = new Promise<ExecResult>((resolve) => { finish = resolve; });
    const interrupt = vi.fn();
    const start = vi.fn<OwnedProcesses["start"]>((_command, _args, options) => {
      stdout = options?.onStdout;
      return { finished, interrupt };
    });
    const capture = (timeouts: { readyTimeoutMs?: number; finalizeTimeoutMs?: number } = {}) => startIOSAudioCapture(
      { binaryPath: "/bin/audio-tap", pid: 4242, outputPath: "/run/head/recording.caf" }, { start, ...timeouts });
    return {
      start, interrupt, capture,
      say: (text: string) => stdout?.(text),
      exit: (result: Partial<ExecResult> = {}) => finish({ ...ok, ...result }),
    };
  }

  async function ready(fake: ReturnType<typeof helper>) {
    const capture = fake.capture();
    fake.say('{"event":"ready"}\n');
    return capture;
  }

  // Stops the recorder, with the helper writing `output` and exiting once it is interrupted.
  async function stopWith(output: string, result: Partial<ExecResult> = {}) {
    const fake = helper();
    const recorder = await ready(fake);
    fake.interrupt.mockImplementation(() => { fake.say(output); fake.exit(result); });
    return recorder.stop();
  }

  it("resolves once the helper reports ready, even across split output", async () => {
    const fake = helper();
    let started = false;
    const capture = fake.capture().then(() => { started = true; });
    fake.say('{"event":"rea');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(false);
    fake.say('dy"}\n');
    await capture;
    expect(fake.start).toHaveBeenCalledWith("/bin/audio-tap", ["record", "4242", "/run/head/recording.caf"], expect.anything());
    expect(fake.start.mock.calls[0]![2]).not.toHaveProperty("onOutput");
  });

  it("returns the file and the time of its first sample", async () => {
    await expect(stopWith(`{"atMs":1234.5,"event":"first-sample"}\n${STOPPED}`))
      .resolves.toEqual({ path: "/run/head/recording.caf", firstSampleAt: 1234.5 });
  });

  it("returns nothing when the app never made a sound", async () => {
    await expect(stopWith('{"appExited":false,"event":"stopped","frames":0}\n')).resolves.toBeUndefined();
  });

  it("fails when the app quit while being recorded", async () => {
    await expect(stopWith('{"appExited":true,"event":"stopped","frames":960}\n')).rejects.toThrow(
      "the app (pid 4242) quit during flow.yaml, so its sound cannot be recorded; fix the crash, or move any relaunch into setup.yaml");
  });

  it("fails when a first sample was heard but nothing was written", async () => {
    await expect(stopWith('{"atMs":1,"event":"first-sample"}\n{"appExited":false,"event":"stopped","frames":0}\n'))
      .rejects.toThrow("the audio recorder wrote no sound");
  });

  it("fails when the helper exits without reporting that it stopped", async () => {
    await expect(stopWith("")).rejects.toThrow("the audio recorder exited without finishing its file");
  });

  it("fails with the helper's error when it exits non-zero", async () => {
    await expect(stopWith("", { exitCode: 1, stderr: "audio-tap: cannot write\n" }))
      .rejects.toThrow("audio-tap record failed (exit 1): audio-tap: cannot write");
  });

  it("gives the permission instructions when recording is refused", async () => {
    const fake = helper();
    const capture = fake.capture();
    fake.exit({ exitCode: 3, stderr: "audio-tap: audio capture permission is not determined\n" });
    await expect(capture).rejects.toThrow("macOS audio-capture permission (not determined). Open System Settings");
  });

  it("fails when the helper exits before it is ready", async () => {
    const fake = helper();
    const capture = fake.capture();
    fake.exit({ exitCode: 1, stderr: "audio-tap: no process 4242\n" });
    await expect(capture).rejects.toThrow("audio-tap record failed (exit 1): audio-tap: no process 4242");
  });

  it("interrupts a helper that is not ready in time", async () => {
    const fake = helper();
    await expect(fake.capture({ readyTimeoutMs: 20 })).rejects.toThrow("the audio recorder did not start within 0.02 s");
    expect(fake.interrupt).toHaveBeenCalled();
  });

  it("fails when the helper stops on its own before it is told to", async () => {
    const fake = helper();
    const recorder = await ready(fake);
    fake.say(STOPPED);
    fake.exit();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(recorder.stop()).rejects.toThrow("the audio recorder stopped before flow.yaml finished");
  });

  it("gives up on a helper that does not finish after the interrupt", async () => {
    const fake = helper();
    const capture = fake.capture({ finalizeTimeoutMs: 20 });
    fake.say('{"event":"ready"}\n');
    await expect((await capture).stop()).rejects.toThrow("the audio recorder did not finish within 0.02 s");
  });
});
