// Records the sound one simulated iOS app plays, and nothing else, with a Core Audio process tap.
// Built and run by ux-evidence (src/ios/audio.ts).
//
//   audio-tap check                 exit 0 when this process may capture audio, 3 when it may not
//   audio-tap record <pid> <file>   writes <pid>'s sound to <file> (CAF) until SIGINT or SIGTERM
//
// record prints one JSON object per line on stdout:
//   {"event":"ready"}                            listening; the app may not have opened its audio yet
//   {"atMs":<number>,"event":"first-sample"}     host time of the file's first sample, CLOCK_MONOTONIC_RAW ms
//   {"appExited":<bool>,"event":"stopped","frames":<n>}
// No first-sample means the app never used sound, and no file is written.

import AVFoundation
import CoreAudio
import Foundation

func emit(_ object: [String: Any]) {
  var line = try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  line.append(0x0A)
  FileHandle.standardOutput.write(line)
}

func fail(_ message: String, code: Int32 = 1) -> Never {
  FileHandle.standardError.write(Data("audio-tap: \(message)\n".utf8))
  exit(code)
}

func check(_ status: OSStatus, _ what: String) {
  if status != noErr { fail("\(what) failed (OSStatus \(status))") }
}

// Private TCC call, as the open-source AudioCap sample uses: 0 granted, 1 denied, 2 not asked yet. Creating
// a tap without permission would instead show a prompt and wait, which an unattended run cannot answer.
func permissionStatus() -> String {
  typealias Preflight = @convention(c) (CFString, CFDictionary?) -> Int32
  guard let framework = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW),
        let symbol = dlsym(framework, "TCCAccessPreflight") else { return "unknown: TCCAccessPreflight not found" }
  switch unsafeBitCast(symbol, to: Preflight.self)("kTCCServiceAudioCapture" as CFString, nil) {
  case 0: return "granted"
  case 1: return "denied"
  case 2: return "not granted yet"
  case let other: return "unknown: \(other)"
  }
}

func requirePermission() {
  let status = permissionStatus()
  if status != "granted" { fail("audio capture permission is \(status)", code: 3) }
}

func processObject(for pid: pid_t) -> AudioObjectID? {
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var qualifier = pid
  var object = AudioObjectID(kAudioObjectUnknown)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  let status = AudioObjectGetPropertyData(
    AudioObjectID(kAudioObjectSystemObject), &address, UInt32(MemoryLayout<pid_t>.size), &qualifier, &size, &object)
  return status == noErr && object != kAudioObjectUnknown ? object : nil
}

// Core Audio stamps buffers with mach_absolute_time, which stops while the Mac sleeps; Node's hrtime is
// CLOCK_MONOTONIC_RAW, which does not. Report on Node's clock.
func monotonicMilliseconds(hostTime: UInt64) -> Double {
  let hostNow = mach_absolute_time()
  let monotonicNow = Int64(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW))
  let delta = hostTime <= hostNow
    ? -Int64(AudioConvertHostTimeToNanos(hostNow - hostTime))
    : Int64(AudioConvertHostTimeToNanos(hostTime - hostNow))
  return Double(monotonicNow + delta) / 1_000_000
}

// Every property is touched only on the main queue, except the file, frames and firstSampleSeen, which only
// the writes queue touches until stop() has stopped the device and drained that queue.
final class Recorder: @unchecked Sendable {
  let pid: pid_t
  let url: URL
  let writes = DispatchQueue(label: "audio-tap.writes")
  var tap = AudioObjectID(kAudioObjectUnknown)
  var device = AudioObjectID(kAudioObjectUnknown)
  var ioProc: AudioDeviceIOProcID?
  var file: AVAudioFile?
  var frames: AVAudioFramePosition = 0
  var firstSampleSeen = false
  var appExited = false

  init(pid: pid_t, url: URL) {
    self.pid = pid
    self.url = url
  }

  // The app connects to Core Audio only when it first uses sound, which can be after the flow begins.
  // Returns true once the tap is running.
  func attachIfReady() -> Bool {
    guard let object = processObject(for: pid) else { return false }
    let description = CATapDescription(stereoMixdownOfProcesses: [object])
    description.uuid = UUID()
    description.isPrivate = true
    description.muteBehavior = .mutedWhenTapped
    check(AudioHardwareCreateProcessTap(description, &tap), "creating the process tap")

    var formatAddress = AudioObjectPropertyAddress(
      mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var stream = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    check(AudioObjectGetPropertyData(tap, &formatAddress, 0, nil, &size, &stream), "reading the tap format")
    guard let format = AVAudioFormat(streamDescription: &stream) else { fail("the tap's audio format is not supported") }
    let bytesPerFrame = stream.mBytesPerFrame

    let aggregate: [String: Any] = [
      kAudioAggregateDeviceNameKey: "ux-evidence-audio-tap",
      kAudioAggregateDeviceUIDKey: UUID().uuidString,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString]],
    ]
    check(AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &device), "creating the capture device")
    // Runs on Core Audio's real-time thread: copy the samples and hand them to the writes queue. The
    // allocation is a deliberate trade-off for a short recording, not a playback path.
    check(AudioDeviceCreateIOProcIDWithBlock(&ioProc, device, nil) { [self] now, input, inputTime, _, _ in
      let source = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
      guard let first = source.first, bytesPerFrame > 0 else { return }
      let frameCount = first.mDataByteSize / bytesPerFrame
      guard frameCount > 0, let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) else { return }
      copy.frameLength = frameCount
      let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
      guard source.count == destination.count else { return }
      for (from, to) in zip(source, destination) {
        if let data = from.mData, let target = to.mData {
          memcpy(target, data, Int(min(from.mDataByteSize, to.mDataByteSize)))
        }
      }
      let hostTime = inputTime.pointee.mFlags.contains(.hostTimeValid) ? inputTime.pointee.mHostTime
        : now.pointee.mFlags.contains(.hostTimeValid) ? now.pointee.mHostTime : mach_absolute_time()
      writes.async { [self] in write(copy, format: format, hostTime: hostTime) }
    }, "adding the capture callback")
    check(AudioDeviceStart(device, ioProc), "starting the capture")
    return true
  }

  func write(_ buffer: AVAudioPCMBuffer, format: AVAudioFormat, hostTime: UInt64) {
    do {
      if file == nil {
        file = try AVAudioFile(forWriting: url, settings: format.settings, commonFormat: format.commonFormat, interleaved: format.isInterleaved)
      }
      try file!.write(from: buffer)
    } catch {
      fail("cannot write \(url.path): \(error.localizedDescription)")
    }
    frames += AVAudioFramePosition(buffer.frameLength)
    if !firstSampleSeen {
      firstSampleSeen = true
      emit(["event": "first-sample", "atMs": monotonicMilliseconds(hostTime: hostTime)])
    }
  }

  func stop() -> Never {
    if let ioProc {
      AudioDeviceStop(device, ioProc)
      AudioDeviceDestroyIOProcID(device, ioProc)
    }
    if device != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(device) }
    if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
    writes.sync {
      file?.close()
      file = nil
    }
    emit(["event": "stopped", "frames": frames, "appExited": appExited])
    exit(0)
  }
}

let arguments = CommandLine.arguments
switch arguments.dropFirst().first {
case "check" where arguments.count == 2:
  requirePermission()
  print("granted")
case "record" where arguments.count == 4:
  guard let pid = pid_t(arguments[2]), pid > 0 else { fail("not a process id: \(arguments[2])") }
  requirePermission()
  let recorder = Recorder(pid: pid, url: URL(fileURLWithPath: arguments[3]))
  var sources: [DispatchSourceProtocol] = []
  let poll = DispatchSource.makeTimerSource(queue: .main)
  // Watch for the exit before checking the process exists, so an exit in between is not missed.
  let exited = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
  exited.setEventHandler {
    recorder.appExited = true
    poll.cancel()
  }
  exited.resume()
  if kill(pid, 0) != 0 { fail("no process \(pid)") }
  for signalNumber in [SIGINT, SIGTERM] {
    signal(signalNumber, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .main)
    source.setEventHandler {
      poll.cancel()
      recorder.stop()
    }
    source.resume()
    sources.append(source)
  }
  poll.schedule(deadline: .now(), repeating: .milliseconds(50))
  poll.setEventHandler { if recorder.attachIfReady() { poll.cancel() } }
  poll.resume()
  sources.append(contentsOf: [exited, poll])
  emit(["event": "ready"])
  dispatchMain()
default:
  fail("usage: audio-tap check | audio-tap record <pid> <file>")
}
