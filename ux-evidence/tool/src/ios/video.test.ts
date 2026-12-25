import { describe, expect, it, vi } from "vitest";
import type { ExecResult, OwnedProcesses } from "../core/effects.ts";
import type { AudioRecorder } from "./audio.ts";
import {
  fitToScreenChanges, measuredWindow, readFrameSeconds, recordIOSVideo, renderMarkScript, serveFlowMarks, type FlowMarks,
} from "./video.ts";

const FINISHED: ExecResult = { exitCode: 0, stdout: "", stderr: "Recording completed. Writing to disk.\n" };

function fakeRecorder() {
  const events: string[] = [];
  let output: ((text: string) => void) | undefined;
  let finish: (result: ExecResult) => void = () => undefined;
  const finished = new Promise<ExecResult>((resolve) => { finish = resolve; });
  let spawned: () => void = () => undefined;
  const started = new Promise<void>((resolve) => { spawned = resolve; });
  const start = vi.fn<OwnedProcesses["start"]>((_command, _args, options) => {
    spawned();
    events.push("recorder-start");
    output = options?.onOutput;
    return { finished, interrupt: () => { events.push("interrupt"); } };
  });
  return {
    events, start, started,
    announce: (text = "Recording started\n") => output?.(text),
    finish: (result: ExecResult = FINISHED) => { events.push("recorder-exit"); finish(result); },
  };
}

let clock = 0;
const noFrames = async () => [];
const now = () => clock;
const startAudio = async () => ({ stop: async () => undefined });
const input = { udid: "UDID-1", rawPath: "/run/head/recording.mov", environment: { DEVELOPER_DIR: "/x" } };

describe("recordIOSVideo", () => {
  it("setupOutsideVideo: the recorder starts only when the flow marks its beginning", async () => {
    const recorder = fakeRecorder();
    const recording = recordIOSVideo(input, async (marks) => {
      recorder.events.push("setup");
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      marks.end();
    }, { start: recorder.start, frameSeconds: noFrames, startAudio, now });
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish();
    await recording;
    expect(recorder.events.slice(0, 2)).toEqual(["setup", "recorder-start"]);
    expect(recorder.start).toHaveBeenCalledWith(
      "xcrun", ["simctl", "io", "UDID-1", "recordVideo", "--codec=h264", "--force", "/run/head/recording.mov"],
      expect.objectContaining({ env: input.environment }),
    );
  });

  it("beginWaitsForRecorder: begin resolves only after the recorder reports it is recording", async () => {
    const recorder = fakeRecorder();
    let begunAt: string | undefined;
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin().then(() => { begunAt = recorder.events.join(","); });
      await recorder.started;
      recorder.announce("Note: No display specified. Defaulting to display\n");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(begunAt).toBeUndefined();
      recorder.events.push("ready");
      recorder.announce("Recording sta");
      recorder.announce("rted\n");
      await begun;
      marks.end();
    }, { start: recorder.start, frameSeconds: noFrames, startAudio, now });
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish();
    await recording;
    expect(begunAt).toBe("recorder-start,ready");
  });

  it("fails begin when the recorder does not start in time", async () => {
    const recorder = fakeRecorder();
    const recording = recordIOSVideo(input, async (marks) => { await marks.begin(); }, { start: recorder.start, frameSeconds: noFrames, startAudio, now, readyTimeoutMs: 20 });
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish();
    await expect(recording).rejects.toThrow("the simulator video recorder did not start within 0.02 s");
  });

  it("stopAwaitsFinalization: returns the video only after the interrupted recorder has exited", async () => {
    const recorder = fakeRecorder();
    clock = 1000;
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      clock = 3250;
      marks.end();
      clock = 5000;
    }, { start: recorder.start, frameSeconds: noFrames, startAudio, now });
    let settled = false;
    void recording.then(() => { settled = true; });
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    recorder.finish();
    await expect(recording).resolves.toEqual({
      path: "/run/head/recording.mov", trim: { startSeconds: 0, durationSeconds: 2.25 }, audio: "silence",
    });
    expect(recorder.events.slice(-2)).toEqual(["interrupt", "recorder-exit"]);
  });

  it("fits the measured window to the screen changes the raw recording holds", async () => {
    const recorder = fakeRecorder();
    clock = 1000;
    const frameSeconds = vi.fn(async () => [0, 1.5, 2, 2.5, 9]);
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      clock = 6000;
      marks.end();
    }, { start: recorder.start, frameSeconds, startAudio, now });
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish();
    await expect(recording).resolves.toEqual({
      path: "/run/head/recording.mov", trim: { startSeconds: 1, durationSeconds: 2.5 }, audio: "silence",
    });
    expect(frameSeconds).toHaveBeenCalledWith("/run/head/recording.mov");
  });

  it("failedFlowPublishesNothing: a failing flow still stops and awaits the recorder, then fails", async () => {
    const recorder = fakeRecorder();
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      throw new Error("the Maestro flow failed (exit 1)");
    }, { start: recorder.start, frameSeconds: noFrames, startAudio, now });
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish();
    await expect(recording).rejects.toThrow("the Maestro flow failed (exit 1)");
    expect(recorder.events).toEqual(["recorder-start", "interrupt", "recorder-exit"]);
  });

  it("fails when the flow never marks its end", async () => {
    const recorder = fakeRecorder();
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
    }, { start: recorder.start, frameSeconds: noFrames, startAudio, now });
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish();
    await expect(recording).rejects.toThrow("flow.yaml finished without reaching the end of the recorded part");
  });

  it("fails when the flow never begins recording", async () => {
    const recorder = fakeRecorder();
    await expect(recordIOSVideo(input, async () => {}, { start: recorder.start, frameSeconds: noFrames, startAudio, now }))
      .rejects.toThrow("flow.yaml finished without starting the video");
    expect(recorder.start).not.toHaveBeenCalled();
  });

  it("fails with the recorder's output when it exits with an error", async () => {
    const recorder = fakeRecorder();
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      marks.end();
    }, { start: recorder.start, frameSeconds: noFrames, startAudio, now });
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish({ exitCode: 1, stdout: "", stderr: "Error: device is not booted" });
    await expect(recording).rejects.toThrow("simctl recordVideo failed (exit 1): Error: device is not booted");
  });

  it("fails when the recorder stops on its own before the flow finishes", async () => {
    const recorder = fakeRecorder();
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      recorder.finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
      marks.end();
    }, { start: recorder.start, frameSeconds: noFrames, startAudio, now });
    await expect(recording).rejects.toThrow("simctl recordVideo stopped before flow.yaml finished (exit 0)");
  });

  it("gives up waiting on a recorder that does not finish after the interrupt", async () => {
    const recorder = fakeRecorder();
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      marks.end();
    }, { start: recorder.start, frameSeconds: noFrames, startAudio, now, finalizeTimeoutMs: 20 });
    await expect(recording).rejects.toThrow("the simulator video recorder did not finish within 0.02 s");
  });
});

describe("recordIOSVideo sound", () => {
  // Runs a whole flow: audio starts, the recorder reports ready at `clock` 1000, the flow ends at 3000.
  async function recordWith(audio: AudioRecorder, flowError?: Error) {
    const recorder = fakeRecorder();
    clock = 1000;
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      clock = 3000;
      marks.end();
      if (flowError) throw flowError;
    }, { start: recorder.start, frameSeconds: noFrames, startAudio: async () => audio, now });
    recording.catch(() => undefined);
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    return { recorder, recording };
  }

  it("has audio listening before the video recorder is spawned", async () => {
    const recorder = fakeRecorder();
    let ready: () => void = () => undefined;
    const audioReady = new Promise<void>((resolve) => { ready = resolve; });
    const recording = recordIOSVideo(input, async (marks) => {
      const begun = marks.begin();
      await recorder.started;
      recorder.announce();
      await begun;
      marks.end();
    }, {
      start: recorder.start, frameSeconds: noFrames, now,
      startAudio: async () => { await audioReady; return { stop: async () => undefined }; },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(recorder.start).not.toHaveBeenCalled();
    ready();
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish();
    await recording;
  });

  it.each([[800, -0.2], [1500, 0.5]])("offsets a first sample at %i ms by %f s from the video", async (firstSampleAt, offsetSeconds) => {
    const { recorder, recording } = await recordWith({ stop: async () => ({ path: "/run/head/recording.caf", firstSampleAt }) });
    recorder.finish();
    expect((await recording).audio).toEqual({ path: "/run/head/recording.caf", offsetSeconds });
  });

  it("stops audio without waiting for the video recorder to finish", async () => {
    const stop = vi.fn(async () => undefined);
    const { recorder, recording } = await recordWith({ stop });
    expect(stop).toHaveBeenCalledOnce();
    recorder.finish();
    await recording;
  });

  it("reports the flow's failure over a failure to stop the audio", async () => {
    const stop = vi.fn(async () => { throw new Error("the app quit"); });
    const { recorder, recording } = await recordWith({ stop }, new Error("the Maestro flow failed (exit 1)"));
    recorder.finish();
    await expect(recording).rejects.toThrow("the Maestro flow failed (exit 1)");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("fails a successful flow whose audio could not be saved", async () => {
    const { recorder, recording } = await recordWith({ stop: async () => { throw new Error("the app quit"); } });
    recorder.finish();
    await expect(recording).rejects.toThrow("the app quit");
  });

  it("stops the audio when the video recorder does not start in time", async () => {
    const recorder = fakeRecorder();
    const stop = vi.fn(async () => undefined);
    const recording = recordIOSVideo(input, async (marks) => { await marks.begin(); },
      { start: recorder.start, frameSeconds: noFrames, startAudio: async () => ({ stop }), now, readyTimeoutMs: 20 });
    recording.catch(() => undefined);
    await vi.waitFor(() => expect(recorder.events).toContain("interrupt"));
    recorder.finish();
    await expect(recording).rejects.toThrow("did not start within 0.02 s");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("stops the audio when the video recorder cannot be spawned", async () => {
    const stop = vi.fn(async () => undefined);
    const start = vi.fn<OwnedProcesses["start"]>(() => { throw new Error("interrupted before running xcrun"); });
    await expect(recordIOSVideo(input, async (marks) => { await marks.begin(); },
      { start, frameSeconds: noFrames, startAudio: async () => ({ stop }), now }))
      .rejects.toThrow("interrupted before running xcrun");
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("measuredWindow", () => {
  it("trimMeasuredWindow: recorder-ready 1000 ms, begin 1250 ms, end 3250 ms gives start 0.25 s, duration 2 s", () => {
    expect(measuredWindow({ readyAt: 1000, beginAt: 1250, endAt: 3250 }))
      .toEqual({ startSeconds: 0.25, durationSeconds: 2 });
  });
});

describe("fitToScreenChanges", () => {
  const window = { startSeconds: 0.25, durationSeconds: 8 };

  it("starts half a second before the first change and ends a second after the last", () => {
    expect(fitToScreenChanges(window, [0, 1.75, 2.5, 4.25])).toEqual({ startSeconds: 1.25, durationSeconds: 4 });
  });

  it("never reaches outside the measured window", () => {
    expect(fitToScreenChanges(window, [0.5, 8])).toEqual(window);
  });

  it("ignores frames before begin and after end, and keeps the window when nothing changed inside it", () => {
    expect(fitToScreenChanges(window, [0, 0.25, 9.5])).toEqual(window);
  });
});

describe("readFrameSeconds", () => {
  const FRAMES = [
    "#format: frame checksums", "#version: 2", "#tb 0: 1/600", "#media_type 0: video",
    "0,          0,          0,        1,   398, a1", "0,        300,        900,      600,   284, b2", "",
  ].join("\n");

  it("lists every frame's time from the raw recording without decoding it", async () => {
    const exec = vi.fn(async () => ({ exitCode: 0, stdout: FRAMES, stderr: "" }));
    await expect(readFrameSeconds("/run/raw.mov", exec)).resolves.toEqual([0, 1.5]);
    expect(exec).toHaveBeenCalledWith(
      "ffmpeg", ["-v", "error", "-i", "/run/raw.mov", "-map", "0:v:0", "-c", "copy", "-f", "framemd5", "-"], {},
    );
  });

  it("fails with ffmpeg's output when it cannot read the recording", async () => {
    const exec = vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "moov atom not found" }));
    await expect(readFrameSeconds("/run/raw.mov", exec)).rejects.toThrow("ffmpeg could not read /run/raw.mov (exit 1): moov atom not found");
  });
});

describe("serveFlowMarks", () => {
  function marks(begin: FlowMarks["begin"] = async () => {}) {
    return { begin: vi.fn(begin), end: vi.fn() };
  }

  it("answers begin only after the recorder is ready, and records end", async () => {
    let ready: () => void = () => undefined;
    const flow = marks(() => new Promise<void>((resolve) => { ready = resolve; }));
    const server = await serveFlowMarks(flow);
    try {
      let answered = false;
      const begin = fetch(server.beginUrl, { method: "POST" }).then((response) => { answered = true; return response.status; });
      await vi.waitFor(() => expect(flow.begin).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(answered).toBe(false);
      ready();
      expect(await begin).toBe(200);
      expect((await fetch(server.endUrl, { method: "POST" })).status).toBe(200);
      expect(flow.end).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  });

  it("listens on loopback only and answers 404 to any other path", async () => {
    const flow = marks();
    const server = await serveFlowMarks(flow);
    try {
      expect(new URL(server.beginUrl).hostname).toBe("127.0.0.1");
      const other = new URL(server.beginUrl);
      other.pathname = "/begin";
      expect((await fetch(other, { method: "POST" })).status).toBe(404);
      expect(flow.begin).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("answers 500 with the reason when the recorder cannot start, so the flow fails", async () => {
    const server = await serveFlowMarks(marks(async () => { throw new Error("recorder did not start"); }));
    try {
      const response = await fetch(server.beginUrl, { method: "POST" });
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("recorder did not start");
    } finally {
      await server.close();
    }
  });
});

describe("renderMarkScript", () => {
  it("posts to the mark and fails the flow on any other answer than 200", () => {
    const script = renderMarkScript("http://127.0.0.1:5000/t/begin");
    expect(script).toContain('http.post("http://127.0.0.1:5000/t/begin"');
    expect(script).toContain("response.status !== 200");
  });
});
