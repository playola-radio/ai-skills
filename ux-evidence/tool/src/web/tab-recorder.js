// Runs inside the recorder page, injected as written: a compiled function would carry compiler helpers
// (tsx adds __name) that do not exist in the page.
//
// uxEvidenceStart captures the tab picked by --auto-select-tab-capture-source-by-title. Voice-call processing
// (echo cancellation, noise suppression, gain control, mono) is off so music and volume changes are recorded
// as played. Chunks go to uxEvidenceChunk one at a time, in order; uxEvidenceStop waits for the last one.
window.uxEvidenceStart = async ({ width, height, timeoutMs }) => {
  let failure = "";
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`tab capture did not start within ${timeoutMs} ms`)), timeoutMs);
  });
  const start = (async () => {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30, width, height },
      audio: {
        suppressLocalAudioPlayback: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2,
      },
      selfBrowserSurface: "exclude",
    });
    if (stream.getAudioTracks().length === 0) throw new Error("tab capture has no sound track");

    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp9,opus", videoBitsPerSecond: 4_000_000 });
    let sent = Promise.resolve();
    recorder.ondataavailable = (event) => {
      if (event.data.size === 0) return;
      const data = event.data;
      sent = sent.then(async () => window.uxEvidenceChunk(new Uint8Array(await data.arrayBuffer()).toBase64()));
    };
    window.uxEvidenceStop = () => new Promise((resolve, reject) => {
      const ended = () => new Error(`tab capture ended before the flow finished${failure && `: ${failure}`}`);
      if (recorder.state === "inactive") {
        reject(ended());
        return;
      }
      recorder.onstop = () => {
        for (const track of stream.getTracks()) track.stop();
        sent.then(() => (failure ? reject(ended()) : resolve()), reject);
      };
      recorder.stop();
    });
    await new Promise((resolve, reject) => {
      recorder.onerror = (event) => {
        failure = String(event.error ?? "recorder error");
        reject(new Error(`tab capture failed: ${failure}`));
      };
      recorder.onstart = resolve;
      recorder.start(500);
    });
  })();
  await Promise.race([start, timeout]).finally(() => clearTimeout(timer));
};
