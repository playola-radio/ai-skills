import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realExec, realStat, type Exec } from "./effects.ts";
import { composeComparisonPng, encodeVideo, pixelsIdentical, type AudioTrack } from "./media.ts";

const ok = { exitCode: 0, stdout: "", stderr: "" };
const smallStat = async () => ({ size: 1000, mtime: new Date() });

describe("encodeVideo", () => {
  it("encodes H.264 and keeps the source's sound as AAC, faststart", async () => {
    const exec = vi.fn<Exec>(async () => ok);
    await encodeVideo({ sourcePath: "/t/in.webm", destinationPath: "/o/after.mp4", exec, stat: smallStat });
    const args = exec.mock.calls[0]![1];
    expect(args).toEqual(expect.arrayContaining(["-map", "0:v:0", "-map", "0:a?", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "/o/after.mp4", "-vf", "fps=30"]));
    expect(args).not.toContain("-an");
  });

  it("attachmentBoundary: a video of exactly 10,485,760 bytes passes and one byte more fails", async () => {
    const exec = vi.fn<Exec>(async () => ok);
    const encodeOfSize = (size: number) =>
      encodeVideo({ sourcePath: "/t/in.mov", destinationPath: "/o/a.mp4", exec, stat: async () => ({ size, mtime: new Date() }) });
    await expect(encodeOfSize(10_485_760)).resolves.toBeUndefined();
    await expect(encodeOfSize(10_485_761))
      .rejects.toThrow("encoded video is 10485761 bytes, over GitHub's 10485760-byte limit; shorten the flow");
  });

  it("trims to the measured window at a constant frame rate so a still opening screen is kept", async () => {
    const exec = vi.fn<Exec>(async () => ok);
    await encodeVideo({
      sourcePath: "/t/raw.mov", destinationPath: "/o/after.mp4", exec, stat: smallStat,
      trim: { startSeconds: 0.25, durationSeconds: 2 },
    });
    expect(exec.mock.calls[0]![1]).toEqual(expect.arrayContaining(
      ["-vf", "fps=30,tpad=stop_mode=clone:stop_duration=2.25,trim=start=0.25:duration=2,setpts=PTS-STARTPTS"]));
  });

  const VIDEO_CHAIN = "[0:v:0]fps=30,tpad=stop_mode=clone:stop_duration=2.5,trim=start=0.5:duration=2,setpts=PTS-STARTPTS[v]";

  async function argsWithAudio(audio: AudioTrack): Promise<readonly string[]> {
    const exec = vi.fn<Exec>(async () => ok);
    await encodeVideo({
      sourcePath: "/t/raw.mov", destinationPath: "/o/after.mp4", exec, stat: smallStat,
      trim: { startSeconds: 0.5, durationSeconds: 2 }, audio,
    });
    return exec.mock.calls[0]![1];
  }

  it("cuts an audio file that started before the trim from the matching point", async () => {
    const args = await argsWithAudio({ path: "/t/recording.caf", offsetSeconds: 0.25 });
    expect(args.slice(0, 11)).toEqual([
      "-y", "-i", "/t/raw.mov", "-i", "/t/recording.caf", "-filter_complex",
      `${VIDEO_CHAIN};[1:a:0]apad,atrim=start=0.25:duration=2,asetpts=PTS-STARTPTS[a]`, "-map", "[v]", "-map", "[a]",
    ]);
    expect(args).toEqual(expect.arrayContaining(["-c:v", "libx264", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]));
    expect(args).not.toContain("-vf");
  });

  it("delays an audio file that started after the trim did", async () => {
    const args = await argsWithAudio({ path: "/t/recording.caf", offsetSeconds: 0.75 });
    expect(args).toContain(`${VIDEO_CHAIN};[1:a:0]adelay=250.000:all=1,apad,atrim=start=0:duration=2,asetpts=PTS-STARTPTS[a]`);
  });

  it("gives a silent recording a stereo track as long as the video", async () => {
    const args = await argsWithAudio("silence");
    expect(args.slice(0, 7)).toEqual(["-y", "-i", "/t/raw.mov", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]);
    expect(args).toContain(`${VIDEO_CHAIN};[1:a:0]atrim=start=0:duration=2,asetpts=PTS-STARTPTS[a]`);
    expect(args).not.toContain("-shortest");
  });

  it("refuses a separate audio track without a trim to align it to", async () => {
    const exec = vi.fn<Exec>(async () => ok);
    await expect(encodeVideo({ sourcePath: "/t/raw.mov", destinationPath: "/o/a.mp4", exec, stat: smallStat, audio: "silence" }))
      .rejects.toThrow("a separate audio track needs a trim window");
    expect(exec).not.toHaveBeenCalled();
  });

  it("scales every frame to the given size and pads to even dimensions before filling the frame rate", async () => {
    const exec = vi.fn<Exec>(async () => ok);
    await encodeVideo({
      sourcePath: "/t/raw.webm", destinationPath: "/o/after.mp4", exec, stat: smallStat, size: { width: 1440, height: 900 },
    });
    expect(exec.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(["-vf", "scale=1440:900,setsar=1,pad=ceil(iw/2)*2:ceil(ih/2)*2,fps=30"]),
    );
  });

  it("names the step and stderr tail when ffmpeg fails", async () => {
    const exec = vi.fn<Exec>(async () => ({ exitCode: 1, stdout: "", stderr: "boom: bad codec" }));
    await expect(encodeVideo({ sourcePath: "/t/in.webm", destinationPath: "/o/after.mp4", exec, stat: smallStat }))
      .rejects.toThrow("ffmpeg failed encoding /o/after.mp4 (exit 1): boom: bad codec");
  });

  describe("with real ffmpeg", () => {
    let directory: string;
    beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "uxe-encode-")); });
    afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

    async function ffmpeg(args: string[]): Promise<void> {
      const result = await realExec("ffmpeg", ["-v", "error", "-y", ...args]);
      if (result.exitCode !== 0) throw new Error(result.stderr);
    }

    async function streams(path: string): Promise<string[]> {
      const result = await realExec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height,sample_aspect_ratio", "-of", "csv=p=0", path]);
      return result.stdout.trim().split("\n");
    }

    it("keeps a recording's sound and gives a first frame of another size the size of the rest", async () => {
      const segment = async (name: string, color: string, size: string, seconds: number) => {
        const path = join(directory, `${name}.webm`);
        await ffmpeg(["-f", "lavfi", "-i", `color=${color}:size=${size}:duration=${seconds}:rate=10`,
          "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`, "-c:v", "libvpx-vp9", "-c:a", "libopus", path]);
        return path;
      };
      const list = join(directory, "segments.txt");
      await writeFile(list, [await segment("small", "red", "320x180", 0.2), await segment("large", "blue", "320x200", 1)]
        .map((path) => `file '${path}'\n`).join(""));
      const source = join(directory, "mixed.webm");
      await ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", source]);
      const destination = join(directory, "mixed.mp4");
      await encodeVideo({ sourcePath: source, destinationPath: destination, exec: realExec, stat: realStat, size: { width: 320, height: 200 } });
      expect(await streams(destination)).toEqual(["h264,320,200,1:1", "aac"]);
    });

    it("encodes a recording with no sound as video only", async () => {
      const source = join(directory, "silent.mov");
      await ffmpeg(["-f", "lavfi", "-i", "color=green:size=320x200:duration=0.5:rate=10", source]);
      const destination = join(directory, "silent.mp4");
      await encodeVideo({ sourcePath: source, destinationPath: destination, exec: realExec, stat: realStat });
      expect(await streams(destination)).toEqual(["h264,320,200,1:1"]);
    });

    // A still screen gives a single frame, so the padded video must still reach the end of the trim.
    async function stillFrame(): Promise<string> {
      const path = join(directory, "still.mov");
      await ffmpeg(["-f", "lavfi", "-i", "color=green:size=320x200:rate=15", "-frames:v", "1", path]);
      return path;
    }

    async function tone(name: string, silentSeconds: number, toneSeconds: number): Promise<string> {
      const path = join(directory, `${name}.caf`);
      await ffmpeg(["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${toneSeconds}`,
        "-af", `adelay=${silentSeconds * 1000}:all=1`, "-ac", "2", "-c:a", "pcm_f32le", path]);
      return path;
    }

    async function encodeStill(name: string, audio: AudioTrack): Promise<{ streams: string[]; loud: number[] }> {
      const destination = join(directory, `${name}.mp4`);
      await encodeVideo({
        sourcePath: await stillFrame(), destinationPath: destination, exec: realExec, stat: realStat,
        trim: { startSeconds: 0.5, durationSeconds: 1.5 }, audio,
      });
      const probe = await realExec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,channels,duration", "-of", "csv=p=0", destination]);
      const raw = join(directory, `${name}.pcm`);
      await ffmpeg(["-i", destination, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", raw]);
      const bytes = await readFile(raw);
      const loud: number[] = [];
      for (let index = 0; index < bytes.length / 2; index += 1) {
        if (Math.abs(bytes.readInt16LE(index * 2)) > 500) loud.push(index / 48_000);
      }
      return { streams: probe.stdout.trim().split("\n"), loud };
    }

    const EXACT = ["h264,1.500000", "aac,2,1.500000"];

    it("places an earlier-started audio file's tone where it was heard, both tracks exactly the trim long", async () => {
      // Tone 0.8 s into a file that began 0.2 s into the video is 1.0 s into the video, 0.5 s into the cut.
      const { streams, loud } = await encodeStill("early", { path: await tone("early", 0.8, 1), offsetSeconds: 0.2 });
      expect(streams).toEqual(EXACT);
      expect(loud[0]).toBeCloseTo(0.5, 1);
    });

    it("gives a silent recording a silent stereo track exactly the trim long", async () => {
      const { streams, loud } = await encodeStill("quiet", "silence");
      expect(streams).toEqual(EXACT);
      expect(loud).toEqual([]);
    });

    it("leads with silence when the audio attached after the trim started", async () => {
      const { streams, loud } = await encodeStill("late", { path: await tone("late", 0, 1.5), offsetSeconds: 0.8 });
      expect(streams).toEqual(EXACT);
      expect(loud[0]).toBeCloseTo(0.3, 1);
    });

    it("pads audio that ends before the trim does with silence", async () => {
      const { streams, loud } = await encodeStill("short", { path: await tone("short", 0, 0.5), offsetSeconds: 0.5 });
      expect(streams).toEqual(EXACT);
      expect(loud[0]).toBeCloseTo(0, 1);
      expect(loud.at(-1)).toBeCloseTo(0.5, 1);
    });

    it("encodes an odd-dimension viewport by padding to even dimensions", async () => {
      const source = join(directory, "odd.webm");
      await ffmpeg(["-f", "lavfi", "-i", "color=purple:size=393x852:duration=0.5:rate=10", "-c:v", "libvpx-vp9", source]);
      const destination = join(directory, "odd.mp4");
      await encodeVideo({
        sourcePath: source, destinationPath: destination, exec: realExec, stat: realStat, size: { width: 393, height: 852 },
      });
      expect(await streams(destination)).toEqual(["h264,394,852,1:1"]);
    });
  });
});

describe("composeComparisonPng", () => {
  it("stacks before and after side by side", async () => {
    const exec = vi.fn<Exec>(async () => ok);
    await composeComparisonPng({ beforePath: "/o/b.png", afterPath: "/o/a.png", destinationPath: "/o/c.png", exec });
    expect(exec).toHaveBeenCalledWith("ffmpeg",
      ["-y", "-i", "/o/b.png", "-i", "/o/a.png", "-filter_complex", "hstack=inputs=2", "/o/c.png"], expect.anything());
  });

  it("names the step when ffmpeg fails", async () => {
    const exec = vi.fn<Exec>(async () => ({ exitCode: 1, stdout: "", stderr: "bad size" }));
    await expect(composeComparisonPng({ beforePath: "/o/b.png", afterPath: "/o/a.png", destinationPath: "/o/c.png", exec }))
      .rejects.toThrow("ffmpeg failed composing /o/c.png (exit 1): bad size");
  });
});

describe("pixelsIdentical", () => {
  const RED = [255, 0, 0, 255];
  const BLUE = [0, 0, 255, 255];
  let directory: string;

  beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "uxe-pixels-")); });
  afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

  async function png(name: string, size: string, pixels: readonly number[][], outputPixelFormat: string): Promise<string> {
    const raw = join(directory, `${name}.rgba`);
    const path = join(directory, `${name}.png`);
    await writeFile(raw, Buffer.from(pixels.flat()));
    const result = await realExec("ffmpeg", [
      "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", size, "-i", raw, "-pix_fmt", outputPixelFormat, path,
    ]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return path;
  }

  it("differentEncodingSamePixels: differently encoded red images compare equal", async () => {
    const left = await png("red-rgb", "2x2", [RED, RED, RED, RED], "rgb24");
    const right = await png("red-rgba", "2x2", [RED, RED, RED, RED], "rgba");
    expect(Buffer.compare(await readFile(left), await readFile(right))).not.toBe(0);
    await expect(pixelsIdentical(left, right, realExec)).resolves.toBe(true);
  });

  it("onePixelChanged: one blue pixel makes the images differ", async () => {
    const left = await png("all-red", "2x2", [RED, RED, RED, RED], "rgba");
    const right = await png("one-blue", "2x2", [RED, RED, RED, BLUE], "rgba");
    await expect(pixelsIdentical(left, right, realExec)).resolves.toBe(false);
  });

  it("wrongDimensionsDiffer: a 1x4 image differs from a 2x2 image with the same pixels", async () => {
    const left = await png("tall", "1x4", [RED, RED, RED, RED], "rgba");
    const right = await png("square", "2x2", [RED, RED, RED, RED], "rgba");
    await expect(pixelsIdentical(left, right, realExec)).resolves.toBe(false);
  });

  it("names the image ffmpeg could not decode", async () => {
    const exec = vi.fn<Exec>(async () => ({ exitCode: 1, stdout: "", stderr: "Invalid data" }));
    await expect(pixelsIdentical("/o/a.png", "/o/b.png", exec))
      .rejects.toThrow("ffmpeg failed decoding /o/a.png (exit 1): Invalid data");
  });
});
