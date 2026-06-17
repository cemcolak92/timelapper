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
import { rawDecode, probeAudioConfig, copyAudioPackets, probeVideoFps } from './audio-demux.js'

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
async function exportMP4({ clips, outW, outH, totalDuration, state, drawOverlay, onProgress, bitrate: rawBitrate = 0, outDir = null, accel = 'no-preference', trimStart = 0, trimEnd = null }) {
  if (!mp4Supported()) throw new Error('This browser does not support MP4 (WebCodecs/H.264).')
  if (!clips || clips.length === 0) throw new Error('No clips to export.')

  const W = outW - (outW % 2)
  const H = outH - (outH % 2)
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d', { alpha: false })

  // --- Trim window (global seconds) ----------------------------------------
  // Only the [tStart, tEnd] slice of the global timeline is exported; output
  // timestamps are shifted so the file starts at 0.
  const tStart = Math.max(0, Math.min(trimStart || 0, totalDuration))
  const tEnd = (trimEnd == null || !isFinite(trimEnd)) ? totalDuration : Math.max(tStart, Math.min(trimEnd, totalDuration))
  const outDuration = Math.max(0, tEnd - tStart)
  if (outDuration <= 0) throw new Error('Trim range is empty.')
  // A clip's portion that falls inside the trim window, in LOCAL time. null = fully out.
  const windowOf = (clip) => {
    const winStart = Math.max(tStart, clip.offset)
    const winEnd = Math.min(tEnd, clip.offset + (clip.duration || 0))
    if (winEnd <= winStart) return null
    return { localStart: winStart - clip.offset, localEnd: winEnd - clip.offset }
  }

  // Export frame-by-frame at the source's real frame rate (seeking each frame —
  // no real-time playback, so no dropped/skipped frames). Fall back to 30 fps.
  let fps = 30
  try {
    const probed = clips[0]?.file instanceof Blob ? await probeVideoFps(clips[0].file) : null
    if (probed && probed > 0) fps = Math.min(60, Math.max(1, probed))
  } catch { /* keep 30 */ }
  const muxFps = Math.max(1, Math.round(fps))
  console.log('[timelapper video] capture fps =', fps.toFixed(3))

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
    video: { codec: 'avc', width: W, height: H, frameRate: muxFps },
    ...(audioTrack ? { audio: audioTrack } : {}),
  })

  const errRef = { e: null }
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { errRef.e = e; console.error('[timelapper video] VideoEncoder error:', e?.message || e) },
  })
  videoEncoder.configure({ codec, width: W, height: H, bitrate, framerate: muxFps, latencyMode: 'quality', hardwareAcceleration: acceleration })

  let audioEncoder = null
  let audioChunks = 0
  if (audioMode === 'reencode') {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => { audioChunks++; muxer.addAudioChunk(chunk, meta) },
      error: (e) => { errRef.e = e; console.error('[timelapper audio] AudioEncoder error:', e?.message || e) },
    })
    audioEncoder.configure({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000 })
  }

  const vEl = makeOffscreenVideo(true)

  // Progress budget: video goes up to 0.90 in copy mode, 0.97 in reencode mode;
  // the rest is audio copy + file write.
  const videoEnd = audioMode === 'copy' ? 0.90 : 0.97

  try {
    // In RE-ENCODE mode, encode the audio first (trimmed to the window, shifted to 0).
    if (audioMode === 'reencode') {
      for (let i = 0; i < clips.length; i++) {
        const win = windowOf(clips[i])
        if (!win) continue
        await encodeAudioBuffer(audio[i].buffer, clips[i].offset + win.localStart - tStart, audioEncoder, win.localStart, win.localEnd)
      }
    }

    // Video frames (clips in sequence, stepped frame-by-frame; global ts shifted by trim).
    const lastTs = { value: -1 }
    const lastKeyTs = { value: -1 }
    const videoProgress = (frac) => report(0.01 + Math.min(1, frac) * (videoEnd - 0.01), 'Processing video')
    for (let i = 0; i < clips.length; i++) {
      const win = windowOf(clips[i])
      if (!win) continue
      await loadClip(vEl, clips[i].url)
      await captureClipFrames({
        v: vEl, clip: clips[i], localStart: win.localStart, localEnd: win.localEnd, fps,
        canvas, ctx, W, H, state, drawOverlay,
        encoder: videoEncoder, lastTs, lastKeyTs, tStart, onProgress: videoProgress, outDuration, errRef,
      })
    }

    await videoEncoder.flush()
    if (errRef.e) throw errRef.e

    // COPY-THROUGH: after the video is done, write the original AAC audio packet by packet.
    // • Each clip's audio is trimmed to its own video duration (overflowing packets
    //   dropped) → prevents overlap with the next clip's audio and DTS going backwards.
    // • Timestamps are kept monotonically increasing (mp4-muxer requires it).
    // • decoderConfig is only provided on the first packet.
    if (audioMode === 'copy') {
      const tStartUs = Math.round(tStart * 1e6)
      let lastAudioTs = -1
      let firstAudio = true
      for (let i = 0; i < clips.length; i++) {
        const win = windowOf(clips[i])
        if (!win) continue
        // Packets are kept only within this clip's trim window, then shifted so the
        // output starts at 0 (tStart).
        const winStartUs = Math.round((clips[i].offset + win.localStart) * 1e6)
        const winEndUs = Math.round((clips[i].offset + win.localEnd) * 1e6)
        await copyAudioPackets(clips[i].file, clips[i].offset, (p, meta) => {
          if (p.timestamp >= winEndUs) return  // beyond the window end
          if (p.timestamp < winStartUs) return // before the window start
          let ts = p.timestamp - tStartUs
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
    vEl.remove()
    try { if (videoEncoder.state !== 'closed') videoEncoder.close() } catch { /* ignore */ }
    try { if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close() } catch { /* ignore */ }
    // If we exited with an error, close the half-written file stream (free the disk).
    if (stream && !streamDone) { try { await stream.writable.close() } catch { /* ignore */ } }
  }
}

// Encodes a single clip FRAME BY FRAME by seeking, not by real-time playback. The
// video is paused and stepped at a fixed interval (1/fps); every frame is drawn and
// encoded deterministically, so the output never drops/skips frames the way capturing
// a live <video> via requestVideoFrameCallback can. Timestamps are global and shifted
// by tStart so the trimmed output starts at 0.
async function captureClipFrames({ v, clip, localStart, localEnd, fps, canvas, ctx, W, H, state, drawOverlay, encoder, lastTs, lastKeyTs, tStart, onProgress, outDuration, errRef }) {
  v.pause()
  const step = 1 / fps
  const dur = Math.max(0, localEnd - localStart)
  const count = Math.max(1, Math.round(dur * fps))
  const maxLocal = Math.max(0, (clip.duration || localEnd) - 1e-3)

  for (let f = 0; f < count; f++) {
    if (errRef && errRef.e) throw new Error('Video encoder error: ' + (errRef.e.message || errRef.e))
    if (encoder.state === 'closed') throw new Error('Video encoder closed unexpectedly (state=closed).')

    const local = Math.min(localStart + f * step, maxLocal)
    await seekVideo(v, local)

    const global = clip.offset + local
    let ts = Math.round((global - tStart) * 1e6)
    if (ts <= lastTs.value) ts = lastTs.value + 1
    lastTs.value = ts

    drawContained(ctx, v, clip.w, clip.h, W, H)
    drawOverlay(ctx, W, H, state, global)

    const keyFrame = lastKeyTs.value < 0 || ts - lastKeyTs.value >= 2_000_000
    if (keyFrame) lastKeyTs.value = ts

    const frame = new VideoFrame(canvas, { timestamp: ts })
    encoder.encode(frame, { keyFrame })
    frame.close()

    if (onProgress && outDuration) onProgress(Math.min(0.999, (global - tStart) / outDuration))

    // Throttle so the encoder queue can't grow unbounded on slow hardware.
    await waitForLowQueue(encoder, 24)
  }
}

// Seeks a paused <video> to time t (seconds) and resolves once the frame at that
// position is decoded and ready to draw. Resolves immediately if already there.
function seekVideo(v, t) {
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      v.removeEventListener('seeked', done)
      clearTimeout(timer)
      resolve()
    }
    // Guard: if a seek doesn't fire 'seeked' (e.g. target equals current time), don't hang.
    const timer = setTimeout(done, 2000)
    if (Math.abs(v.currentTime - t) < 1e-4 && v.readyState >= 2) { done(); return }
    v.addEventListener('seeked', done)
    try { v.currentTime = t } catch { done() }
  })
}

// Encodes an AudioBuffer (48k/stereo) to AAC; timestamps it with the given output
// offset. Only the [sliceStartSec, sliceEndSec) portion is encoded (for trimming).
async function encodeAudioBuffer(buffer, offsetSec, encoder, sliceStartSec = 0, sliceEndSec = Infinity) {
  const ch = buffer.numberOfChannels
  const sampleRate = buffer.sampleRate
  const startFrame = Math.max(0, Math.floor(sliceStartSec * sampleRate))
  const endFrame = Math.min(buffer.length, Math.ceil(sliceEndSec * sampleRate))
  const length = endFrame - startFrame
  if (length <= 0) return
  const channels = []
  for (let c = 0; c < ch; c++) channels.push(buffer.getChannelData(c))

  const CHUNK = 8192
  const offUs = offsetSec * 1e6
  for (let off = 0; off < length; off += CHUNK) {
    const n = Math.min(CHUNK, length - off)
    const planar = new Float32Array(n * ch)
    for (let c = 0; c < ch; c++) planar.set(channels[c].subarray(startFrame + off, startFrame + off + n), c * n)
    const data = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: n,
      numberOfChannels: ch,
      timestamp: Math.round(offUs + (off / sampleRate) * 1e6),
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
async function exportWebM({ clips, outW, outH, totalDuration, state, drawOverlay, onProgress, bitrate = 12_000_000, outDir = null, trimStart = 0, trimEnd = null }) {
  if (!clips || clips.length === 0) throw new Error('No clips to export.')

  // Trim window (global seconds). Each surviving clip keeps only its in-window part.
  const tStart = Math.max(0, Math.min(trimStart || 0, totalDuration))
  const tEnd = (trimEnd == null || !isFinite(trimEnd)) ? totalDuration : Math.max(tStart, Math.min(trimEnd, totalDuration))
  const outDuration = Math.max(0, tEnd - tStart)
  if (outDuration <= 0) throw new Error('Trim range is empty.')
  const segments = clips
    .map((c) => {
      const winStart = Math.max(tStart, c.offset)
      const winEnd = Math.min(tEnd, c.offset + (c.duration || 0))
      return winEnd > winStart ? { clip: c, localStart: winStart - c.offset, localEnd: winEnd - c.offset } : null
    })
    .filter(Boolean)
  if (segments.length === 0) throw new Error('Trim range is empty.')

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
    let seg = segments[0]
    let advancing = false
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

    const advance = (i) => {
      if (advancing) return
      advancing = true
      if (i < segments.length - 1) playSeg(i + 1).catch((e) => { cleanup(); reject(e) })
      else stop()
    }

    const loop = () => {
      const clip = seg.clip
      if (clip) {
        drawContained(ctx, vEl, clip.w || vEl.videoWidth, clip.h || vEl.videoHeight, W, H)
        const g = (clip.offset || 0) + (vEl.currentTime || 0)
        drawOverlay(ctx, W, H, state, g)
        if (onProgress && outDuration) onProgress(Math.min(0.999, (g - tStart) / outDuration))
        // Stop this segment once playback passes its (trimmed) end.
        if (!advancing && vEl.currentTime >= seg.localEnd - 1e-3) advance(segments.indexOf(seg))
      }
      if (!finished) rafId = requestAnimationFrame(loop)
    }

    const playSeg = async (i) => {
      advancing = false
      seg = segments[i]
      await loadClip(vEl, seg.clip.url)
      try { vEl.currentTime = seg.localStart } catch { /* ignore */ }
      vEl.onended = () => advance(i)
      await vEl.play()
    }

    ;(async () => {
      try {
        if (actx && actx.state === 'suspended') { try { await actx.resume() } catch { /* ignore */ } }
        recorder.start(250)
        loop()
        await playSeg(0)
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
