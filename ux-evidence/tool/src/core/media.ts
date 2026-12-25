import type { Exec, ExecResult, PathStat } from "./effects.ts";
import { MAX_ATTACHMENT_BYTES } from "./results.ts";

function tail(text: string, lineCount: number): string {
  return text.trimEnd().split("\n").slice(-lineCount).join("\n");
}

function assertSucceeded(result: ExecResult, description: string): void {
  if (result.exitCode !== 0) {
    throw new Error(`${description} (exit ${result.exitCode}): ${tail(result.stderr, 20)}`);
  }
}

export interface VideoTrim { startSeconds: number; durationSeconds: number }
export interface VideoSize { width: number; height: number }
// Sound recorded apart from the video: a file that starts offsetSeconds after the video does (negative when it
// started first), or "silence" for a recording that made none.
export type AudioTrack = { path: string; offsetSeconds: number } | "silence";

// Recorders write a frame only when the screen changes, so every recording is filled to a constant frame rate
// before trimming; trimming the raw frames alone would drop a still opening screen. A recording whose frames
// change size (a browser tab's first frame can be smaller) is scaled first with square pixels, or the whole
// video takes the first frame's size or shape. The last frame is held so a still ending reaches the trim end.
function videoFilter(size: VideoSize | undefined, trim: VideoTrim | undefined): string {
  return [
    ...(size === undefined ? [] : [`scale=${size.width}:${size.height}`, "setsar=1", "pad=ceil(iw/2)*2:ceil(ih/2)*2"]),
    "fps=30",
    ...(trim === undefined ? [] : [
      `tpad=stop_mode=clone:stop_duration=${trim.startSeconds + trim.durationSeconds}`,
      `trim=start=${trim.startSeconds}:duration=${trim.durationSeconds}`,
      "setpts=PTS-STARTPTS",
    ]),
  ].join(",");
}

// Cuts or delays the sound so it starts where the trimmed video does, then pads it to the video's length.
function audioFilter(audio: AudioTrack, trim: VideoTrim): string {
  const cut = (startSeconds: number) => `atrim=start=${startSeconds.toFixed(3)}:duration=${trim.durationSeconds},asetpts=PTS-STARTPTS`;
  if (audio === "silence") return cut(0);
  const audioStart = trim.startSeconds - audio.offsetSeconds;
  if (audioStart >= 0) return `apad,${cut(audioStart)}`;
  return `adelay=${(-audioStart * 1000).toFixed(3)}:all=1,apad,${cut(0)}`;
}

function sourceArgs(sourcePath: string, video: string, trim: VideoTrim | undefined, audio: AudioTrack | undefined): string[] {
  if (audio === undefined) return ["-i", sourcePath, "-map", "0:v:0", "-map", "0:a?", "-vf", video];
  if (trim === undefined) throw new Error("a separate audio track needs a trim window to align it to the video");
  const audioInput = audio === "silence" ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"] : ["-i", audio.path];
  return [
    "-i", sourcePath, ...audioInput,
    "-filter_complex", `[0:v:0]${video}[v];[1:a:0]${audioFilter(audio, trim)}[a]`,
    "-map", "[v]", "-map", "[a]",
  ];
}

export async function encodeVideo(input: {
  sourcePath: string;
  destinationPath: string;
  exec: Exec;
  stat: PathStat;
  trim?: VideoTrim;
  size?: VideoSize;
  audio?: AudioTrack;
}): Promise<void> {
  const { sourcePath, destinationPath, exec, stat, trim, size, audio } = input;
  const result = await exec("ffmpeg", [
    "-y", ...sourceArgs(sourcePath, videoFilter(size, trim), trim, audio),
    "-c:v", "libx264", "-preset", "slow", "-crf", "28", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
    "-movflags", "+faststart", destinationPath,
  ], {});
  assertSucceeded(result, `ffmpeg failed encoding ${destinationPath}`);
  const { size: bytes } = await stat(destinationPath);
  if (bytes > MAX_ATTACHMENT_BYTES) {
    throw new Error(`encoded video is ${bytes} bytes, over GitHub's ${MAX_ATTACHMENT_BYTES}-byte limit; shorten the flow`);
  }
}

export async function composeComparisonPng(input: {
  beforePath: string;
  afterPath: string;
  destinationPath: string;
  exec: Exec;
}): Promise<void> {
  const { beforePath, afterPath, destinationPath, exec } = input;
  const result = await exec("ffmpeg", [
    "-y", "-i", beforePath, "-i", afterPath, "-filter_complex", "hstack=inputs=2", destinationPath,
  ], {});
  assertSucceeded(result, `ffmpeg failed composing ${destinationPath}`);
}

async function decodedFingerprint(path: string, exec: Exec): Promise<string> {
  const result = await exec("ffmpeg", [
    "-v", "error", "-i", path, "-map", "0:v:0", "-pix_fmt", "rgba", "-f", "framehash", "-hash", "sha256", "-",
  ], {});
  assertSucceeded(result, `ffmpeg failed decoding ${path}`);
  return result.stdout.split("\n").flatMap((line) => {
    if (line.startsWith("#dimensions")) return [line.trim()];
    if (line.startsWith("#") || line.trim() === "") return [];
    return [line.split(",").slice(-2).map((field) => field.trim()).join(",")];
  }).join("\n");
}

export async function pixelsIdentical(left: string, right: string, exec: Exec): Promise<boolean> {
  return (await decodedFingerprint(left, exec)) === (await decodedFingerprint(right, exec));
}
