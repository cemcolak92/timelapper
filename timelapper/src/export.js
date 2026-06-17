// ----------------------------------------------------------------------------
// export.js — exports the overlaid video. Multiple clips (videos) are merged in
// sequence into a SINGLE output.
//
//   • MP4  : WebCodecs (VideoEncoder H.264 + AudioEncoder AAC) + mp4-muxer.
//            Each clip's frames are fed to one encoder with a global timestamp.
//            Audio is resampled to 48 kHz / stereo and merged.
//   • WebM : canvas.captureStream + MediaRecorder; audio recorded continuously
//            via a WebAudio graph (fallback / when WebCodecs is unavailable).
//
// clips: [{ url, duration, w, h, offset }]  (offset = global start time)
// outW/outH: output resolution (first clip). Differently sized clips are centered
//            with aspect ratio preserved (letterbox).
// ----------------------------------------------------------------------------

import { Muxer, ArrayBufferTarget, FileSystemWritableFileStreamTarget } from 'mp4-muxer'
import { rawDecode, probeAudioConfig, copyAudioPackets } from './audio-demux.js'

export async function exportVideo(opts) {
  const format = opts.format || 'mp4'
  // Ask for the output folder while we still have user activation (the click):
  // the first time it prompts for a folder (e.g. project/dist/assets); afterwards
  // it reuses it without asking. If cancelled / unsupported, returns null and we
  // fall back to the Downloads folder.
  const outDir = await acquireOutputDir()
  const full = { ...opts, outDir }
  if (format !== 'mp4') return exportWebM(full)
  try {
    return await exportMP4(full)
  } catch (e) {
    // If the hardware encoder crashed mid-stream, don't switch to WebM — fall back
    // to CPU (software) H.264 and retry the MP4 (the reliable path).
    if (e && e.retryWithSoftware) {
      console.warn('[timelapper video] Encoder crashed → retrying MP4 with CPU (software)…')
      return await exportMP4({ ...full, accel: 'prefer-software' })
    }
    throw e
  }
}

// ============================================================================
// Output target — stream to disk (doesn't consume RAM for large files)
// ============================================================================

// Tiny IndexedDB to persist the FileSystemDirectoryHandle across sessions.
const FS_DB = 'timelapper-fs'
const FS_STORE = 'handles'
const OUT_DIR_KEY = 'output-dir'

function openIdb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(FS_DB, 1)
    r.onupgradeneeded = () => r.result.createObjectStore(FS_STORE)
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  })
}
async function idbGet(key) {
  const db = await openIdb()
  try {
    return await new Promise((res, rej) => {
      const req = db.transaction(FS_STORE, 'readonly').objectStore(FS_STORE).get(key)
      req.onsuccess = () => res(req.result)
      req.onerror = () => rej(req.error)
    })
  } finally { db.close() }
}
async function idbSet(key, val) {
  const db = await openIdb()
  try {
    await new Promise((res, rej) => {
      const tx = db.transaction(FS_STORE, 'readwrite')
      tx.objectStore(FS_STORE).put(val, key)
      tx.oncomplete = () => res()
      tx.onerror = () => rej(tx.error)
    })
  } finally { db.close() }
}

// Returns the user-chosen output folder (persisted). null if none.
async function acquireOutputDir() {
  if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') return null
  try {
    let handle = await idbGet(OUT_DIR_KEY).catch(() => null)
    if (handle) {
      const opts = { mode: 'readwrite' }
      if ((await handle.queryPermission(opts)) === 'granted') return handle
      if ((await handle.requestPermission(opts)) === 'granted') return handle
    }
    handle = await window.showDirectoryPicker({ id: 'timelapper-out', mode: 'readwrite' })
    await idbSet(OUT_DIR_KEY, handle).catch(() => {})
    return handle
  } catch {
    return null // user cancelled / error → fall back to the Downloads folder
  }
}

// Prepares a writable stream to flush the MP4 to disk:
//   1) If there's a user folder, write directly there (no download).
//   2) Otherwise write to a temp file in OPFS, then download it as a blob when done.
//   3) If neither is available, null → caller falls back to ArrayBufferTarget (memory).
async function openStreamWritable(outDir, filename) {
  if (outDir) {
    const fh = await outDir.getFileHandle(filename, { create: true })
    const writable = await fh.createWritable()
    return { writable, finish: async () => {} }
  }
  if (navigator.storage && navigator.storage.getDirectory) {
    const root = await navigator.storage.getDirectory()
    const tmpName = '__tmp_export.mp4'
    try { await root.removeEntry(tmpName) } catch { /* didn't exist */ }
    const fh = await root.getFileHandle(tmpName, { create: true })
    const writable = await fh.createWritable()
    return {
      writable,
      finish: async () => {
        const file = await fh.getFile()
        downloadBlob(file, filename, 60_000) // blob is read from disk, not loaded into RAM at once
        setTimeout(() => { root.removeEntry(tmpName).catch(() => {}) }, 60_000)
      },
    }
  }
  return null
}

// Writes a Blob (WebM) to the user folder if present, otherwise downloads it.
async function deliverBlob(blob, filename, outDir) {
  if (outDir) {
    try {
      const fh = await outDir.getFileHandle(filename, { create: true })
      const w = await fh.createWritable()
      await w.write(blob)
      await w.close()
      return
    } catch { /* couldn't write → download */ }
  }
  downloadBlob(blob, filename)
}

export function mp4Supported() {
  return (
    typeof window !== 'undefined' &&
    typeof window.VideoEncoder === 'function' &&
    typeof window.VideoFrame === 'function' &&
    typeof HTMLVideoElement !== 'undefined' &&
    'requestVideoFrameCallback' in HTMLVideoElement.prototype &&
    typeof Muxer === 'function'
  )
}

// ============================================================================
// MP4 — WebCodecs (multi-clip merge)
// ============================================================================
async function exportMP4({ clips, outW, outH, totalDuration, state, drawOverlay, onProgress, bitrate: rawBitrate = 0, outDir = null, accel = 'no-preference', trimStart, trimEnd }) {
  if (!mp4Supported()) throw new Error('This browser does not support MP4 (WebCodecs/H.264).')
  if (!clips || clips.length === 0) throw new Error('No clips to export.')

  // Trim (crop) window on the GLOBAL timeline. Only [t0, t1) is exported and the
  // output is re-based so it starts at 0. Defaults to the whole timeline.
  const t0 = Math.max(0, Math.min(trimStart ?? 0, totalDuration))
  let t1 = trimEnd == null ? totalDuration : Math.min(trimEnd, totalDuration)
  if (!(t1 > t0)) t1 = totalDuration // invalid window → fall back to full export
  const FPS = 30

  const W = outW - (outW % 2)
  const H = outH - (outH % 2)
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d', { alpha: false })

  // Bitrate: if 0/empty, target the source video's own bitrate → preserves the
  // original quality (the video must be re-encoded anyway since the overlay is burned in).
  const bitrate = rawBitrate || estimateSourceBitrate(clips, W, H)
  console.log('[timelapper video] target bitrate =', Math.round(bitrate / 1000), 'kbps', rawBitrate ? '(fixed)' : '(from source)')

  // Pick a codec + acceleration and verify it REALLY works (probe). The user's
  // preference (GPU/CPU/Auto) is tried first; if it doesn't work, falls back to the
  // others — so the codec can't close mid-run ("closed codec" error) and the MP4 is
  // produced regardless.
  const picked = await pickWorkingEncoder(W, H, 60, bitrate, accel)
  if (!picked) throw new Error('Could not start a video encoder (tried hardware and software).')
  const { codec, acceleration } = picked

  const report = (v, phase) => { if (onProgress) onProgress(v, phase) }
  report(0.001, 'Checking audio')

  // --- Audio strategy -------------------------------------------------------
  // 1) COPY-THROUGH (preferred): if all clips are AAC and compatible, copy the
  //    original audio packets directly WITHOUT decoding to PCM — lossless,
  //    memory-friendly (2GB+), no silence.
  // 2) RE-ENCODE: otherwise decodeResampled + AAC encode (normalized to 48k/stereo).
  let audioMode = 'none'
  let copyCfg = null
  const haveFiles = clips.every((c) => c.file instanceof Blob)
  if (haveFiles) {
    try {
      const cfgs = await Promise.all(clips.map((c) => probeAudioConfig(c.file).catch(() => null)))
      const allAac = cfgs.every((c) => c && /mp4a/.test(c.codec))
      const consistent = allAac && cfgs.every((c) => c.sampleRate === cfgs[0].sampleRate && c.channels === cfgs[0].channels)
      if (allAac && consistent) { audioMode = 'copy'; copyCfg = cfgs[0] }
    } catch { /* probe failed → try re-encode */ }
  }

  // If copy-through isn't viable: decode the audio to PCM (for re-encode).
  const audio = []
  if (audioMode !== 'copy') {
    report(0.002, 'Decoding audio')
    let anyAudio = false
    for (const clip of clips) {
      const a = await decodeResampled(clip.url, clip.duration)
      audio.push(a)
      if (a.hadAudio) anyAudio = true
    }
    if (anyAudio && typeof window.AudioEncoder === 'function') audioMode = 'reencode'
  }
  console.log('[timelapper audio] mode =', audioMode, copyCfg ? `(${copyCfg.codec} ${copyCfg.sampleRate}Hz ${copyCfg.channels}ch)` : '')

  // Stream the output to disk (prevents "array buffer allocation failed" on large files).
  const filename = suggestName('video/mp4')
  const stream = await openStreamWritable(outDir, filename)
  let streamDone = false
  const audioTrack =
    audioMode === 'copy' ? { codec: 'aac', numberOfChannels: copyCfg.channels, sampleRate: copyCfg.sampleRate }
      : audioMode === 'reencode' ? { codec: 'aac', numberOfChannels: 2, sampleRate: 48000 }
        : null
  const muxer = new Muxer({
    target: stream
      ? new FileSystemWritableFileStreamTarget(stream.writable)
      : new ArrayBufferTarget(),
    // When streaming, moov goes at the end (fastStart:false): requires no chunk count,
    // never throws "expected chunks" on large files; plays fine locally.
    fastStart: stream ? false : 'in-memory',
    firstTimestampBehavior: 'offset',
    video: { codec: 'avc', width: W, height: H, frameRate: 30 },
    ...(audioTrack ? { audio: audioTrack } : {}),
  })

  const errRef = { e: null }
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { errRef.e = e; console.error('[timelapper video] VideoEncoder error:', e?.message || e) },
  })
  videoEncoder.configure({ codec, width: W, height: H, bitrate, framerate: 30, latencyMode: 'quality', hardwareAcceleration: acceleration })

  let audioEncoder = null
  let audioChunks = 0
  if (audioMode === 'reencode') {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => { audioChunks++; muxer.addAudioChunk(chunk, meta) },
      error: (e) => { errRef.e = e; console.error('[timelapper audio] AudioEncoder error:', e?.message || e) },
    })
    audioEncoder.configure({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000 })
  }

  // Progress budget: video goes up to 0.90 in copy mode, 0.97 in reencode mode;
  // the rest is audio copy + file write.
  const videoEnd = audioMode === 'copy' ? 0.90 : 0.97

  try {
    // In RE-ENCODE mode, encode the audio first (trimmed to the export window).
    if (audioMode === 'reencode') {
      for (let i = 0; i < clips.length; i++) {
        await encodeAudioBuffer(audio[i].buffer, clips[i].offset, t0, t1, audioEncoder)
      }
    }

    // Video frames — deterministic constant-frame-rate capture over the (trimmed)
    // timeline. Seeking to each frame instead of playing in real time guarantees no
    // dropped or unevenly-spaced frames, so the exported file plays back smoothly.
    const videoProgress = (frac) => report(0.01 + Math.min(1, frac) * (videoEnd - 0.01), 'Processing video')
    await captureTimeline({
      clips, t0, t1, fps: FPS, canvas, ctx, W, H, state, drawOverlay,
      encoder: videoEncoder, onProgress: videoProgress, errRef,
    })

    await videoEncoder.flush()
    if (errRef.e) throw errRef.e

    // COPY-THROUGH: after the video is done, write the original AAC audio packet by packet.
    // • Each clip's audio is trimmed to its own video duration (overflowing packets
    //   dropped) → prevents overlap with the next clip's audio and DTS going backwards.
    // • Timestamps are kept monotonically increasing (mp4-muxer requires it).
    // • decoderConfig is only provided on the first packet.
    if (audioMode === 'copy') {
      let lastAudioTs = -1
      let firstAudio = true
      const t0Us = Math.round(t0 * 1e6)
      const t1Us = Math.round(t1 * 1e6)
      for (let i = 0; i < clips.length; i++) {
        // Upper bound = whichever comes first: this clip's video end or the trim Out point.
        const clipEndUs = Math.round((clips[i].offset + (clips[i].duration || 0)) * 1e6)
        const upperUs = Math.min(clipEndUs, t1Us)
        await copyAudioPackets(clips[i].file, clips[i].offset, (p, meta) => {
          // p.timestamp is the packet's GLOBAL time (µs). Keep only what's inside
          // [t0, t1) and re-base so the trimmed output starts at 0.
          if (p.timestamp < t0Us || p.timestamp >= upperUs) return
          let ts = p.timestamp - t0Us
          if (ts <= lastAudioTs) ts = lastAudioTs + 1
          lastAudioTs = ts
          audioChunks++
          muxer.addAudioChunkRaw(p.data, p.type, ts, p.duration, firstAudio ? meta : undefined)
          firstAudio = false
        })
        report(videoEnd + ((i + 1) / clips.length) * (0.99 - videoEnd), 'Copying audio')
        if (errRef.e) throw errRef.e
      }
    }
    if (audioEncoder) await audioEncoder.flush()
    console.log('[timelapper audio] mode =', audioMode, '| audio packets =', audioChunks, '| encoderError =', errRef.e ? (errRef.e.message || errRef.e) : null)
    if (errRef.e) throw errRef.e

    report(0.99, 'Writing file')
    muxer.finalize()

    if (stream) {
      await stream.writable.close()
      streamDone = true
      await stream.finish() // OPFS: triggers download; user folder: already in place
      report(1, 'Done')
      return null // written to disk, no blob
    }

    const blob = new Blob([muxer.target.buffer], { type: 'video/mp4' })
    report(1, 'Done')
    deliverBlob(blob, filename, outDir)
    return blob
  } catch (e) {
    // If the video encoder crashed and software hasn't been tried yet: tag the error
    // so the upper layer retries the whole export with CPU (software).
    if (errRef.e && acceleration !== 'prefer-software') {
      const retry = new Error(e?.message || String(e))
      retry.retryWithSoftware = true
      throw retry
    }
    throw e
  } finally {
    try { if (videoEncoder.state !== 'closed') videoEncoder.close() } catch { /* ignore */ }
    try { if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close() } catch { /* ignore */ }
    // If we exited with an error, close the half-written file stream (free the disk).
    if (stream && !streamDone) { try { await stream.writable.close() } catch { /* ignore */ } }
  }
}

// Deterministic constant-frame-rate capture over the trimmed global timeline.
//
// Instead of playing the video in real time (which drops frames under load and
// yields a variable-frame-rate file that stutters on playback), we step frame by
// frame: for each output frame we seek the source to the exact time, draw it, and
// encode it with an evenly-spaced timestamp. The result is true CFR → smooth.
//
// Frames span the window [t0, t1); clip switches are handled transparently and the
// output timeline is re-based to start at 0.
async function captureTimeline({ clips, t0, t1, fps, canvas, ctx, W, H, state, drawOverlay, encoder, onProgress, errRef }) {
  const frameCount = Math.max(1, Math.round((t1 - t0) * fps))
  const frameDurUs = Math.round(1e6 / fps)
  const v = makeOffscreenVideo(true)
  let loadedIdx = -1
  let lastKeyTs = -1
  try {
    for (let n = 0; n < frameCount; n++) {
      if (errRef && errRef.e) throw new Error('Video encoder error: ' + (errRef.e.message || errRef.e))
      if (encoder.state === 'closed') throw new Error('Video encoder closed unexpectedly (state=closed).')

      const gT = t0 + n / fps
      // Find the clip that contains this global time.
      let i = clips.length - 1
      for (let k = 0; k < clips.length; k++) {
        if (gT < clips[k].offset + (clips[k].duration || 0)) { i = k; break }
      }
      const clip = clips[i]
      const localT = Math.max(0, Math.min((clip.duration || 0) - 1e-3, gT - clip.offset))

      if (i !== loadedIdx) { await loadClip(v, clip.url); loadedIdx = i }
      await seekAndWait(v, localT)

      drawContained(ctx, v, clip.w, clip.h, W, H)
      drawOverlay(ctx, W, H, state, gT) // overlay keyed to the ORIGINAL global time

      const ts = Math.round((n / fps) * 1e6)
      const keyFrame = lastKeyTs < 0 || ts - lastKeyTs >= 2_000_000
      if (keyFrame) lastKeyTs = ts

      const frame = new VideoFrame(canvas, { timestamp: ts, duration: frameDurUs })
      encoder.encode(frame, { keyFrame })
      frame.close()

      // Light backpressure: seeking already paces us, but keep the queue bounded.
      if (encoder.encodeQueueSize > 8) await waitForLowQueue(encoder, 4)
      if (onProgress) onProgress((n + 1) / frameCount)
    }
  } finally {
    v.remove()
  }
}

// Seeks a (paused) video to time t and resolves once the new frame is ready to draw.
function seekAndWait(v, t) {
  return new Promise((resolve) => {
    // Already on the target frame (e.g. first frame after a fresh load) → draw as-is.
    if (Math.abs((v.currentTime || 0) - t) < 1e-3) { resolve(); return }
    let settled = false
    const done = () => { if (settled) return; settled = true; cleanup(); resolve() }
    const cleanup = () => { v.removeEventListener('seeked', onSeeked); clearTimeout(timer) }
    const onSeeked = () => {
      // After 'seeked' the new frame is decoded; wait one rVFC so it's actually painted
      // (with a short fallback in case the callback doesn't fire for an identical frame).
      if ('requestVideoFrameCallback' in v) {
        v.requestVideoFrameCallback(() => done())
        setTimeout(done, 60)
      } else {
        done()
      }
    }
    const timer = setTimeout(done, 1500) // safety: never hang the whole export on one seek
    v.addEventListener('seeked', onSeeked)
    try { v.currentTime = t } catch { done() }
  })
}

// Encodes an AudioBuffer (48k/stereo) to AAC, restricted to the part of this clip
// that falls inside the trim window [t0, t1), and re-based so the output starts at 0.
async function encodeAudioBuffer(buffer, offsetSec, t0, t1, encoder) {
  const ch = buffer.numberOfChannels
  const sampleRate = buffer.sampleRate
  const length = buffer.length
  const clipStart = offsetSec
  const clipEnd = offsetSec + length / sampleRate
  const gStart = Math.max(t0, clipStart)
  const gEnd = Math.min(t1, clipEnd)
  if (!(gEnd > gStart)) return // this clip is entirely outside the trim window

  const startSample = Math.max(0, Math.round((gStart - clipStart) * sampleRate))
  const endSample = Math.min(length, Math.round((gEnd - clipStart) * sampleRate))

  const channels = []
  for (let c = 0; c < ch; c++) channels.push(buffer.getChannelData(c))

  const CHUNK = 8192
  const outOffUs = (gStart - t0) * 1e6 // where this clip's audio lands in the trimmed output
  for (let off = startSample; off < endSample; off += CHUNK) {
    const n = Math.min(CHUNK, endSample - off)
    const planar = new Float32Array(n * ch)
    for (let c = 0; c < ch; c++) planar.set(channels[c].subarray(off, off + n), c * n)
    const data = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: n,
      numberOfChannels: ch,
      timestamp: Math.round(outOffUs + ((off - startSample) / sampleRate) * 1e6),
      data: planar,
    })
    encoder.encode(data)
    data.close()
    await waitForLowQueue(encoder, 16)
  }
}

// Decodes a clip's audio and resamples it to 48 kHz / stereo at exactly durationSec
// length (pads with silence if shorter, trims if longer). Silence if there's no audio.
async function decodeResampled(url, durationSec) {
  const rate = 48000
  const ch = 2
  // Two-stage decode: decodeAudioData first, mp4box + AudioDecoder if it fails.
  // (decodeAudioData often fails on large/camera MP4s; hence the fallback.)
  let decoded = null
  try { decoded = await rawDecode(url) } catch { decoded = null }
  const frames = Math.max(1, Math.round((durationSec || 0) * rate))
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext
  const oac = new OAC(ch, frames, rate)
  if (decoded) {
    const src = oac.createBufferSource()
    src.buffer = decoded
    src.connect(oac.destination)
    src.start(0)
  }
  const rendered = await oac.startRendering()
  return { buffer: rendered, hadAudio: !!decoded }
}

// ============================================================================
// WebM — MediaRecorder (multi-clip merge, fallback)
// ============================================================================
async function exportWebM({ clips, outW, outH, totalDuration, state, drawOverlay, onProgress, bitrate = 12_000_000, outDir = null, trimStart, trimEnd }) {
  if (!clips || clips.length === 0) throw new Error('No clips to export.')

  // Trim window on the global timeline (defaults to the whole timeline).
  const t0 = Math.max(0, Math.min(trimStart ?? 0, totalDuration))
  let t1 = trimEnd == null ? totalDuration : Math.min(trimEnd, totalDuration)
  if (!(t1 > t0)) t1 = totalDuration
  const trimDur = Math.max(1e-6, t1 - t0)
  // Clip that contains the In point + its local start time.
  let startIdx = clips.length - 1
  for (let k = 0; k < clips.length; k++) {
    if (t0 < clips[k].offset + (clips[k].duration || 0)) { startIdx = k; break }
  }
  const startLocal = Math.max(0, t0 - (clips[startIdx].offset || 0))

  const W = outW, H = outH
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')
  const stream = canvas.captureStream(30)

  const vEl = makeOffscreenVideo(false)

  // Audio: continuous recording through a single WebAudio graph (persists across clips).
  let actx = null, destNode = null, srcNode = null
  try {
    const AC = window.AudioContext || window.webkitAudioContext
    if (AC) {
      actx = new AC()
      destNode = actx.createMediaStreamDestination()
      try {
        srcNode = actx.createMediaElementSource(vEl)
        srcNode.connect(destNode)
      } catch { /* couldn't route audio */ }
      const at = destNode.stream.getAudioTracks()[0]
      if (at) stream.addTrack(at)
    }
  } catch { /* continue without audio */ }

  const mimeType = pickWebmMime()
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: bitrate })
  const chunks = []
  recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data) }

  return new Promise((resolve, reject) => {
    let ci = 0
    let rafId = 0
    let finished = false

    const cleanup = () => {
      cancelAnimationFrame(rafId)
      try { srcNode && srcNode.disconnect() } catch { /* ignore */ }
      try { actx && actx.close() } catch { /* ignore */ }
      try { stream.getVideoTracks().forEach((t) => t.stop()) } catch { /* ignore */ }
      vEl.remove()
    }
    const stop = () => {
      if (finished) return
      finished = true
      try { if (recorder.state !== 'inactive') recorder.stop() } catch (e) { reject(e) }
    }

    recorder.onstop = () => {
      cleanup()
      const blob = new Blob(chunks, { type: mimeType })
      if (onProgress) onProgress(1)
      deliverBlob(blob, suggestName(mimeType), outDir).finally(() => resolve(blob))
    }
    recorder.onerror = (e) => { cleanup(); reject(e.error || new Error('MediaRecorder error')) }

    const loop = () => {
      const clip = clips[ci]
      if (clip) {
        const g = (clip.offset || 0) + (vEl.currentTime || 0)
        if (g >= t1) { stop(); return } // reached the trim Out point
        drawContained(ctx, vEl, clip.w || vEl.videoWidth, clip.h || vEl.videoHeight, W, H)
        drawOverlay(ctx, W, H, state, g)
        if (onProgress) onProgress(Math.min(0.999, (g - t0) / trimDur))
      }
      if (!finished) rafId = requestAnimationFrame(loop)
    }

    const playClip = async (i) => {
      ci = i
      await loadClip(vEl, clips[i].url)
      // First clip starts at the In point; later clips start at 0.
      try { vEl.currentTime = i === startIdx ? startLocal : 0 } catch { /* ignore */ }
      vEl.onended = () => {
        if (i < clips.length - 1) playClip(i + 1).catch((e) => { cleanup(); reject(e) })
        else stop()
      }
      await vEl.play()
    }

    ;(async () => {
      try {
        if (actx && actx.state === 'suspended') { try { await actx.resume() } catch { /* ignore */ } }
        recorder.start(250)
        loop()
        await playClip(startIdx)
      } catch (e) {
        cleanup(); reject(e)
      }
    })()
  })
}

// ============================================================================
// Shared helpers
// ============================================================================
function makeOffscreenVideo(muted) {
  const v = document.createElement('video')
  v.muted = muted
  v.playsInline = true
  v.preload = 'auto'
  v.crossOrigin = 'anonymous'
  v.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none'
  document.body.appendChild(v)
  return v
}

function loadClip(v, url) {
  return new Promise((resolve, reject) => {
    const onLoaded = () => { cleanup(); resolve() }
    const onErr = () => { cleanup(); reject(new Error('Failed to load clip')) }
    const cleanup = () => {
      v.removeEventListener('loadeddata', onLoaded)
      v.removeEventListener('error', onErr)
    }
    v.addEventListener('loadeddata', onLoaded)
    v.addEventListener('error', onErr)
    if (v.src !== url) { v.src = url; v.load() }
    else if (v.readyState >= 2) { cleanup(); resolve() }
  })
}

// Draws the video onto the W×H canvas, centered with aspect ratio preserved (letterbox).
function drawContained(ctx, v, vw, vh, W, H) {
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, W, H)
  if (!vw || !vh) { try { ctx.drawImage(v, 0, 0, W, H) } catch { /* ignore */ } return }
  const s = Math.min(W / vw, H / vh)
  const dw = vw * s, dh = vh * s
  const dx = (W - dw) / 2, dy = (H - dh) / 2
  try { ctx.drawImage(v, dx, dy, dw, dh) } catch { /* ignore */ }
}

function waitForLowQueue(encoder, threshold) {
  if (encoder.encodeQueueSize <= threshold) return Promise.resolve()
  return new Promise((res) => {
    const handler = () => {
      if (encoder.encodeQueueSize <= threshold) {
        encoder.removeEventListener('dequeue', handler)
        res()
      }
    }
    encoder.addEventListener('dequeue', handler)
  })
}

// Picks a working (codec, acceleration) combination. The user's preference (accel)
// is tried first; if it doesn't hold, falls back to the other modes so the MP4 can
// still be produced. Every candidate is verified by ACTUALLY encoding a few frames
// (probe) — so the codec won't close mid-run during the real export.
async function pickWorkingEncoder(w, h, fps, bitrate, accel) {
  const order =
    accel === 'prefer-hardware' ? ['prefer-hardware', 'no-preference', 'prefer-software']
    : accel === 'prefer-software' ? ['prefer-software', 'no-preference']
    : ['no-preference', 'prefer-software']
  const codecs = avcCandidates(w, h, fps)
  for (const acceleration of order) {
    for (const codec of codecs) {
      try {
        const s = await VideoEncoder.isConfigSupported({ codec, width: w, height: h, bitrate, framerate: fps, hardwareAcceleration: acceleration })
        if (!s || !s.supported) continue
        if (await encoderProbe(codec, w, h, bitrate, acceleration)) return { codec, acceleration }
      } catch { /* try the next one */ }
    }
  }
  return null
}

// Smoke-tests a config: configure with the REAL settings (latencyMode) + encode a
// few frames + flush. Cheaply catches a hardware encoder that fails early under
// load; if it does, the selection falls back to software.
async function encoderProbe(codec, w, h, bitrate, acceleration) {
  let enc, err = null
  try {
    enc = new VideoEncoder({ output: () => {}, error: (e) => { err = e } })
    enc.configure({ codec, width: w, height: h, bitrate, framerate: 30, latencyMode: 'quality', hardwareAcceleration: acceleration })
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h
    const cx = cv.getContext('2d')
    for (let i = 0; i < 12; i++) {
      if (err || enc.state === 'closed') break
      cx.fillStyle = i % 2 ? '#0a0a0a' : '#1a1a1a'; cx.fillRect(0, 0, w, h)
      const f = new VideoFrame(cv, { timestamp: Math.round((i / 30) * 1e6) })
      enc.encode(f, { keyFrame: i === 0 }); f.close()
    }
    await enc.flush().catch((e) => { err = err || e })
    const ok = !err && enc.state !== 'closed'
    try { if (enc.state !== 'closed') enc.close() } catch { /* ignore */ }
    return ok
  } catch {
    try { if (enc && enc.state !== 'closed') enc.close() } catch { /* ignore */ }
    return false
  }
}

const H264_LEVELS = [
  { id: '1E', fs: 1620,  mbps: 40500 },
  { id: '1F', fs: 3600,  mbps: 108000 },
  { id: '20', fs: 5120,  mbps: 216000 },
  { id: '28', fs: 8192,  mbps: 245760 },
  { id: '2A', fs: 8704,  mbps: 522240 },
  { id: '32', fs: 22080, mbps: 589824 },
  { id: '33', fs: 36864, mbps: 983040 },
  { id: '34', fs: 36864, mbps: 2073600 },
]

// Estimates the source videos' own bitrate (file size ÷ duration) and returns a
// target bitrate that preserves the original quality. For multiple clips the highest
// requirement is used; clamped to a sensible floor/ceiling.
function estimateSourceBitrate(clips, W, H) {
  let best = 0
  for (const c of clips) {
    if (c.file && c.file.size && c.duration > 0) {
      const bps = (c.file.size * 8) / c.duration // total (video+audio) bits/sec
      if (bps > best) best = bps
    }
  }
  if (!best) {
    // No file info → resolution-based high-quality default (~0.18 bpp @30fps).
    return Math.min(80_000_000, Math.max(12_000_000, Math.round(W * H * 30 * 0.18)))
  }
  // Subtract audio (~6%) + encoder headroom (15%); target a bit above the original.
  const target = Math.round(best * 0.94 * 1.15)
  return Math.min(120_000_000, Math.max(8_000_000, target))
}

function avcCandidates(w, h, fps) {
  const fs = Math.ceil(w / 16) * Math.ceil(h / 16)
  const mbps = fs * fps
  const out = []
  for (const L of H264_LEVELS) {
    if (L.fs >= fs && L.mbps >= mbps) out.push('avc1.6400' + L.id)
  }
  if (out.length === 0) out.push('avc1.640034')
  return out
}

function pickWebmMime() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ]
  for (const c of candidates) if (MediaRecorder.isTypeSupported(c)) return c
  return 'video/webm'
}

function suggestName(mime) {
  const ext = mime.includes('mp4') ? 'mp4' : 'webm'
  const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  return `lap-times-${ts}.${ext}`
}

function downloadBlob(blob, filename, revokeAfterMs = 4000) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), revokeAfterMs)
}
