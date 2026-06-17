// ----------------------------------------------------------------------------
// audio-demux.js — decodes the audio of a video/audio URL into a raw AudioBuffer.
//
// Two-stage:
//   1) decodeAudioData(whole file) — fast; good for short sounds, WebM, small MP4s.
//   2) mp4box.js demux + WebCodecs AudioDecoder — for large/camera MP4s where
//      decodeAudioData often fails (EncodingError); this path is more tolerant.
//
// Return value: an AudioBuffer at the source sample rate, or null if there is no audio.
// Resampling (48k/stereo + trim to duration) is done by the caller.
// ----------------------------------------------------------------------------

let _mp4boxPromise = null
function loadMp4Box() {
  if (!_mp4boxPromise) _mp4boxPromise = import('mp4box').then((m) => m.default || m)
  return _mp4boxPromise
}

// Feeds a Blob/File to mp4box in 16 MB slices (without loading the whole file into
// RAM). Stops early if stop() returns true (for probing, once moov is found).
async function feedSlices(mp4, file, stop) {
  const CHUNK = 16 * 1024 * 1024
  let pos = 0
  while (pos < file.size) {
    if (stop && stop()) break
    const buf = await file.slice(pos, Math.min(pos + CHUNK, file.size)).arrayBuffer()
    buf.fileStart = pos
    mp4.appendBuffer(buf)
    pos += CHUNK
  }
  mp4.flush()
}

// Is the file's audio track AAC, and with what parameters? Reads up to moov.
// Returns: { codec, sampleRate, channels, description } | null (no audio / not AAC).
export async function probeAudioConfig(file) {
  const MP4Box = await loadMp4Box()
  const mp4 = MP4Box.createFile()
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    mp4.onError = () => finish(null)
    mp4.onReady = (info) => {
      const track = info.audioTracks && info.audioTracks[0]
      if (!track) return finish(null)
      finish({
        codec: track.codec,
        sampleRate: track.audio.sample_rate,
        channels: track.audio.channel_count || 2,
        description: audioDescription(mp4, track.id),
      })
    }
    feedSlices(mp4, file, () => done).then(() => finish(null)).catch(() => finish(null))
  })
}

// Copies the original AAC audio packets directly, WITHOUT decoding to PCM (lossless
// remux). onChunk({ data, type, timestamp(µs), duration(µs) }, meta) is called per
// packet. meta (decoderConfig) is passed on EVERY call so the caller can attach it to
// whichever packet it emits first — important when leading packets are trimmed away.
// Processed samples are released to keep memory bounded.
export async function copyAudioPackets(file, offsetSec, onChunk) {
  const MP4Box = await loadMp4Box()
  const mp4 = MP4Box.createFile()
  let count = 0
  await new Promise((resolve, reject) => {
    mp4.onError = (e) => reject(new Error('mp4box: ' + e))
    mp4.onReady = (info) => {
      const track = info.audioTracks && info.audioTracks[0]
      if (!track) return reject(new Error('no audio track'))
      const meta0 = {
        decoderConfig: {
          codec: track.codec,
          sampleRate: track.audio.sample_rate,
          numberOfChannels: track.audio.channel_count || 2,
          description: audioDescription(mp4, track.id) || undefined,
        },
      }
      mp4.onSamples = (id, _u, samples) => {
        for (const s of samples) {
          const ts = Math.round((s.cts / s.timescale + offsetSec) * 1e6)
          const dur = Math.round((s.duration / s.timescale) * 1e6)
          onChunk({ data: s.data, type: s.is_sync ? 'key' : 'delta', timestamp: ts, duration: dur }, meta0)
          count++
        }
        if (samples.length) mp4.releaseUsedSamples(id, samples[samples.length - 1].number)
      }
      mp4.setExtractionOptions(track.id, null, { nbSamples: 500 })
      mp4.start()
    }
    feedSlices(mp4, file, () => false).then(resolve).catch(reject)
  })
  return count
}

// Reads the video track's average frame rate (frames ÷ duration) from moov.
// Used by the exporter to step frame-by-frame at the source's real rate. Returns a
// number (fps) or null when it can't be determined (non-MP4, no video track, error).
export async function probeVideoFps(file) {
  const MP4Box = await loadMp4Box()
  const mp4 = MP4Box.createFile()
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    mp4.onError = () => finish(null)
    mp4.onReady = (info) => {
      const track = info.videoTracks && info.videoTracks[0]
      if (!track) return finish(null)
      const durSec = track.duration && track.timescale ? track.duration / track.timescale : 0
      const fps = durSec > 0 && track.nb_samples ? track.nb_samples / durSec : 0
      finish(fps > 0 && isFinite(fps) ? fps : null)
    }
    feedSlices(mp4, file, () => done).then(() => finish(null)).catch(() => finish(null))
  })
}

// Quick coarse RMS for silence checks (first ~200k samples).
function quickRms(buf) {
  const d = buf.getChannelData(0)
  const n = Math.min(d.length, 200000)
  let s = 0
  for (let i = 0; i < n; i++) s += d[i] * d[i]
  return n ? Math.sqrt(s / n) : 0
}

export async function rawDecode(url) {
  // 1) Fast path
  try {
    const buf = await (await fetch(url)).arrayBuffer()
    const AC = window.AudioContext || window.webkitAudioContext
    if (AC) {
      const actx = new AC()
      try {
        const d = await actx.decodeAudioData(buf)
        if (d && d.length > 0) {
          console.log('[timelapper audio] decodeAudioData OK', { ch: d.numberOfChannels, sr: d.sampleRate, rms: +quickRms(d).toFixed(5) })
          return d
        }
      } catch (e) { console.log('[timelapper audio] decodeAudioData failed → trying mp4box:', e?.message || e) } finally { try { actx.close() } catch { /* ignore */ } }
    }
  } catch (e) { console.log('[timelapper audio] fetch/decode error → mp4box:', e?.message || e) }

  // 2) Robust path
  try {
    const d = await decodeViaWebCodecs(url)
    console.log('[timelapper audio] mp4box path result', d ? { ch: d.numberOfChannels, sr: d.sampleRate, rms: +quickRms(d).toFixed(5) } : 'null (no audio)')
    return d
  } catch (e) {
    console.log('[timelapper audio] mp4box path error:', e?.message || e)
    return null
  }
}

// mp4box demux + WebCodecs AudioDecoder. MP4/MOV only (AAC with esds is the common case).
export async function decodeViaWebCodecs(url) {
  if (typeof window.AudioDecoder !== 'function') return null
  const mod = await import('mp4box')
  const MP4Box = mod.default || mod
  const ab = await (await fetch(url)).arrayBuffer()
  ab.fileStart = 0
  const file = MP4Box.createFile()

  // Info + audio track
  const track = await new Promise((res, rej) => {
    file.onReady = (info) => res(info.audioTracks && info.audioTracks[0])
    file.onError = (e) => rej(new Error('mp4box: ' + e))
    file.appendBuffer(ab)
    file.flush()
  })
  if (!track) return null

  const srcRate = track.audio.sample_rate
  const nCh = track.audio.channel_count || 2
  const parts = Array.from({ length: nCh }, () => [])
  let total = 0
  let decErr = null

  const decoder = new AudioDecoder({
    output: (data) => {
      try {
        const frames = data.numberOfFrames
        // Read AudioData in ITS OWN format (forcing a conversion caused errors and
        // silent buffers on some sources); then normalize to f32.
        const fmt = data.format                       // 'f32-planar','s16','s16-planar',...
        const planar = fmt.endsWith('-planar')
        const sampleType = fmt.replace('-planar', '')  // 'f32' | 's16' | 's32' | 'u8'
        if (planar) {
          for (let c = 0; c < nCh; c++) {
            const raw = new ArrayBuffer(data.allocationSize({ planeIndex: c }))
            data.copyTo(raw, { planeIndex: c })
            parts[c].push(toFloat32(raw, sampleType))
          }
        } else {
          // Interleaved: single buffer → split into channels.
          const raw = new ArrayBuffer(data.allocationSize({ planeIndex: 0 }))
          data.copyTo(raw, { planeIndex: 0 })
          const inter = toFloat32(raw, sampleType)
          for (let c = 0; c < nCh; c++) {
            const arr = new Float32Array(frames)
            for (let i = 0; i < frames; i++) arr[i] = inter[i * nCh + c]
            parts[c].push(arr)
          }
        }
        total += frames
      } catch (e) {
        decErr = e
      } finally {
        data.close()
      }
    },
    error: (e) => { decErr = e },
  })
  const desc = audioDescription(file, track.id)
  console.log('[timelapper audio] mp4box track', { codec: track.codec, sr: srcRate, ch: nCh, descBytes: desc ? desc.byteLength : 0 })
  const cfg = { codec: track.codec, sampleRate: srcRate, numberOfChannels: nCh }
  if (desc) cfg.description = desc
  decoder.configure(cfg)

  // Collect samples (the whole file is in hand → start() delivers synchronously).
  const samples = await new Promise((res) => {
    const all = []
    file.onSamples = (_id, _u, s) => { all.push(...s) }
    file.setExtractionOptions(track.id, null, { nbSamples: 1_000_000 })
    file.start()
    setTimeout(() => res(all), 0)
  })

  for (const s of samples) {
    decoder.decode(new EncodedAudioChunk({
      type: s.is_sync ? 'key' : 'delta',
      timestamp: Math.round((s.cts / s.timescale) * 1e6),
      duration: Math.round((s.duration / s.timescale) * 1e6),
      data: s.data,
    }))
  }
  await decoder.flush()
  try { decoder.close() } catch { /* ignore */ }
  if (decErr) throw decErr
  if (total === 0) return null

  const out = new AudioBuffer({ numberOfChannels: nCh, length: total, sampleRate: srcRate })
  for (let c = 0; c < nCh; c++) {
    const ch = out.getChannelData(c)
    let off = 0
    for (const p of parts[c]) { ch.set(p, off); off += p.length }
  }
  return out
}

// Converts a raw PCM buffer (AudioData's native sample type) to a Float32Array
// in the [-1, 1] range.
function toFloat32(buf, sampleType) {
  if (sampleType === 'f32') return new Float32Array(buf)
  if (sampleType === 's16') {
    const v = new Int16Array(buf), o = new Float32Array(v.length)
    for (let i = 0; i < v.length; i++) o[i] = v[i] / 32768
    return o
  }
  if (sampleType === 's32') {
    const v = new Int32Array(buf), o = new Float32Array(v.length)
    for (let i = 0; i < v.length; i++) o[i] = v[i] / 2147483648
    return o
  }
  if (sampleType === 'u8') {
    const v = new Uint8Array(buf), o = new Float32Array(v.length)
    for (let i = 0; i < v.length; i++) o[i] = (v[i] - 128) / 128
    return o
  }
  return new Float32Array(buf)
}

// AAC DecoderSpecificInfo (AudioSpecificConfig) — from the esds box.
function audioDescription(file, trackId) {
  try {
    const trak = file.getTrackById(trackId)
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
      const esds = entry.esds
      const dcd = esds && esds.esd && esds.esd.descs && esds.esd.descs[0]
      const dsi = dcd && dcd.descs && dcd.descs[0]
      if (dsi && dsi.data) return new Uint8Array(dsi.data)
    }
  } catch { /* ignore */ }
  return null
}
