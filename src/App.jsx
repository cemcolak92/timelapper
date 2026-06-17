import React, { useEffect, useMemo, useRef, useState } from 'react'
import { drawOverlay, buildRows, formatLap, formatClock, defaultTheme, markerLabel } from './overlay.js'
import { exportVideo, mp4Supported } from './export.js'

const QUALITY_PRESETS = {
  source: { label: 'Original (source quality)', bitrate: 0 }, // 0 → export.js computes from source
  medium: { label: 'Medium (6 Mbps)', bitrate: 6_000_000 },
  high: { label: 'High (12 Mbps)', bitrate: 12_000_000 },
  ultra: { label: 'Very High (20 Mbps)', bitrate: 20_000_000 },
}

let _id = 1
const nextId = () => _id++

// Formats the remaining time (seconds) compactly, e.g. "1m 23s" / "12s".
function fmtEta(sec) {
  if (sec == null || !isFinite(sec)) return '—'
  sec = Math.max(0, Math.round(sec))
  if (sec < 60) return sec + 's'
  const m = Math.floor(sec / 60)
  const s = sec % 60
  if (m < 60) return `${m}m ${s}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

// Reads a video file's duration/resolution (metadata) and returns a clip object.
function probeVideo(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const v = document.createElement('video')
    v.preload = 'metadata'
    v.onloadedmetadata = () => {
      // file: kept so the copy-through audio remux can read the original in slices.
      resolve({ id: nextId(), url, file, name: file.name, duration: v.duration || 0, w: v.videoWidth, h: v.videoHeight })
    }
    v.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read video: ' + file.name)) }
    v.src = url
  })
}

// ---------------------------------------------------------------------------
// Parameter persistence
// All editing parameters (lap lines, markers, main counter, theme) are saved to
// localStorage automatically and restored on page load.
// They can also be exported/imported as a .json file → used as a template.
// ---------------------------------------------------------------------------
const STORAGE_KEY = 'timelapper:params:v1'
const PROJECT_TAG = 'timelapper-params'

function serializeParams(p) {
  return {
    app: PROJECT_TAG,
    version: 1,
    savedAt: new Date().toISOString(),
    keyframes: p.keyframes.map((k) => ({ time: k.time })),
    markers: p.markers.map((m) => ({ time: m.time, type: m.type })),
    mainCounterStartTime: p.mainCounterStartTime,
    showMainCounter: p.showMainCounter,
    overlayPos: p.overlayPos ?? null,
    theme: p.theme,
  }
}

// Converts a raw object into the shape the app uses (with ids); advances the id counter.
function hydrateParams(obj) {
  if (!obj || typeof obj !== 'object') return null
  const keyframes = Array.isArray(obj.keyframes)
    ? obj.keyframes.filter((k) => typeof k.time === 'number').map((k) => ({ id: nextId(), time: k.time }))
    : []
  const markers = Array.isArray(obj.markers)
    ? obj.markers
        .filter((m) => typeof m.time === 'number' && (m.type === 'PIT' || m.type === 'OUTLAP'))
        .map((m) => ({ id: nextId(), time: m.time, type: m.type }))
    : []
  return {
    keyframes: keyframes.sort((a, b) => a.time - b.time),
    markers: markers.sort((a, b) => a.time - b.time),
    mainCounterStartTime: typeof obj.mainCounterStartTime === 'number' ? obj.mainCounterStartTime : 0,
    showMainCounter: obj.showMainCounter !== false,
    overlayPos:
      obj.overlayPos && typeof obj.overlayPos.x === 'number' && typeof obj.overlayPos.y === 'number'
        ? { x: obj.overlayPos.x, y: obj.overlayPos.y }
        : null,
    theme: { ...defaultTheme, ...(obj.theme || {}) },
  }
}

function loadPersisted() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    return hydrateParams(JSON.parse(raw))
  } catch {
    return null
  }
}

// Loaded once at app startup (for lazy state initializers).
const PERSISTED = loadPersisted()

export default function App() {
  const videoRef = useRef(null)
  const canvasRef = useRef(null)
  const fileInputRef = useRef(null)
  const paramsInputRef = useRef(null)
  const rafRef = useRef(0)
  const overlayBoundsRef = useRef(null) // last drawn panel bounds (video coords)
  const dragRef = useRef(null)          // drag offset

  // Clips: videos appended at the end; merged on export.
  const [clips, setClips] = useState([]) // { id, url, name, duration, w, h }
  const [clipIndex, setClipIndex] = useState(0) // which clip the <video> currently shows
  const [currentTime, setCurrentTime] = useState(0) // GLOBAL time (across all clips)
  const [playing, setPlaying] = useState(false)

  // Refs for fresh reads inside rAF / handlers (avoid stale closures).
  const clipsRef = useRef(clips)
  const offsetsRef = useRef([])
  const totalDurationRef = useRef(0)
  const clipIndexRef = useRef(0)
  const currentTimeRef = useRef(0)
  const stateRef = useRef(null)
  const playingRef = useRef(false)
  const pendingSeekRef = useRef(null) // local time to apply after a clip switch

  const [keyframes, setKeyframes] = useState(() => PERSISTED?.keyframes ?? []) // { id, time }
  const [markers, setMarkers] = useState(() => PERSISTED?.markers ?? [])       // { id, time, type }
  const [mainCounterStartTime, setMainCounterStartTime] = useState(() => PERSISTED?.mainCounterStartTime ?? 0)
  const [showMainCounter, setShowMainCounter] = useState(() => PERSISTED?.showMainCounter ?? true)
  const [overlayPos, setOverlayPos] = useState(() => PERSISTED?.overlayPos ?? null) // {x,y} normalized, panel top-left

  // Trim window on the GLOBAL timeline. trimEnd = null → end of the video.
  // Kept out of the persisted params (it is specific to the loaded video).
  const [trimStart, setTrimStart] = useState(0)
  const [trimEnd, setTrimEnd] = useState(null)

  const [theme, setTheme] = useState(() => PERSISTED?.theme ?? { ...defaultTheme })
  const [exporting, setExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState(0)
  const [exportPhase, setExportPhase] = useState('')
  const [exportEta, setExportEta] = useState(null) // seconds (remaining) | null
  const exportStartRef = useRef(0)

  // Export progress + phase + ETA. export.js calls onProgress(value, phase).
  const onExportProgress = (value, phase) => {
    setExportProgress(value)
    if (phase) setExportPhase(phase)
    // ETA: only estimate during the real processing phases with reasonable progress.
    const elapsed = (performance.now() - exportStartRef.current) / 1000
    if (value > 0.02 && value < 0.995 && elapsed > 1) {
      setExportEta(Math.max(0, Math.round((elapsed / value) * (1 - value))))
    } else if (value >= 0.995) {
      setExportEta(0)
    }
  }

  const canMp4 = useMemo(() => mp4Supported(), [])
  const [format, setFormat] = useState(canMp4 ? 'mp4' : 'webm')
  const [quality, setQuality] = useState('source')
  // Hardware acceleration preference: 'auto' | 'gpu' | 'cpu' → WebCodecs values.
  const [accel, setAccel] = useState('auto')

  const state = useMemo(
    () => ({ keyframes, markers, mainCounterStartTime, showMainCounter, overlayPos, theme }),
    [keyframes, markers, mainCounterStartTime, showMainCounter, overlayPos, theme]
  )

  // Global timeline: each clip's start offset + total duration.
  const { offsets, totalDuration } = useMemo(() => {
    const offs = []
    let acc = 0
    for (const c of clips) { offs.push(acc); acc += c.duration || 0 }
    return { offsets: offs, totalDuration: acc }
  }, [clips])

  const outW = clips[0]?.w || 0
  const outH = clips[0]?.h || 0
  const hasVideo = clips.length > 0

  // Effective (clamped) trim bounds on the global timeline.
  const effTrimStart = Math.min(Math.max(0, trimStart), totalDuration)
  const effTrimEnd = trimEnd == null ? totalDuration : Math.min(Math.max(0, trimEnd), totalDuration)
  const isTrimmed = effTrimStart > 0.001 || effTrimEnd < totalDuration - 0.001

  // Update refs on every render (so rAF/handlers read fresh values).
  clipsRef.current = clips
  offsetsRef.current = offsets
  totalDurationRef.current = totalDuration
  clipIndexRef.current = clipIndex
  stateRef.current = state

  // Auto-save to localStorage whenever parameters change.
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(serializeParams(state)))
    } catch {
      /* quota may be full, ignore silently */
    }
  }, [state])

  // --- Add video (clip) ----------------------------------------------------
  // Videos are appended at the END; existing parameters are kept. Multiple files allowed.
  const onAddFiles = async (files) => {
    const list = [...(files || [])].filter((f) => f.type.startsWith('video/'))
    for (const f of list) {
      try {
        const clip = await probeVideo(f)
        setClips((cs) => [...cs, clip])
      } catch (e) {
        alert(e?.message || 'Could not add video')
      }
    }
  }

  const removeClip = (id) => {
    const cs = clipsRef.current
    const idx = cs.findIndex((c) => c.id === id)
    if (idx < 0) return
    try { URL.revokeObjectURL(cs[idx].url) } catch { /* ignore */ }
    const next = cs.filter((c) => c.id !== id)
    setClips(next)
    if (clipIndexRef.current >= next.length) setClipIndex(Math.max(0, next.length - 1))
    if (next.length === 0) { playingRef.current = false; setPlaying(false); setCurrentTime(0) }
  }

  // When the <video> switches to a new clip: apply the pending seek, play if needed.
  const onClipLoaded = () => {
    const v = videoRef.current
    if (!v) return
    if (pendingSeekRef.current != null) {
      try { v.currentTime = pendingSeekRef.current } catch { /* ignore */ }
      pendingSeekRef.current = null
    }
    if (playingRef.current) v.play().catch(() => {})
  }

  // When a clip ends, move to the next; stop if it's the last.
  const onClipEnded = () => {
    const ci = clipIndexRef.current
    const cs = clipsRef.current
    if (ci < cs.length - 1) {
      pendingSeekRef.current = 0
      setClipIndex(ci + 1) // src changes → onClipLoaded plays it (if playingRef is true)
    } else {
      playingRef.current = false
      setPlaying(false)
    }
  }

  // --- Playback loop: track global time + draw the canvas ------------------
  // Reads from refs, so it's set up once (independent of clip/parameter changes).
  useEffect(() => {
    const tick = () => {
      const v = videoRef.current
      const c = canvasRef.current
      const cs = clipsRef.current
      const ci = clipIndexRef.current
      const first = cs[0]
      if (v && c && cs[ci] && first && first.w) {
        const global = (offsetsRef.current[ci] || 0) + (v.currentTime || 0)
        currentTimeRef.current = global
        setCurrentTime(global)

        const W = first.w, H = first.h
        if (c.width !== W) c.width = W
        if (c.height !== H) c.height = H
        const ctx = c.getContext('2d')
        drawContainedPreview(ctx, v, cs[ci].w, cs[ci].h, W, H)
        overlayBoundsRef.current = drawOverlay(ctx, W, H, stateRef.current, global)
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // --- Dragging the Lap Times panel ----------------------------------------
  // Converts the on-screen (CSS) mouse position to the canvas's internal (video)
  // coordinates. Also accounts for the letterbox gaps from object-fit: contain.
  const toVideoCoords = (clientX, clientY) => {
    const c = canvasRef.current
    const rect = c.getBoundingClientRect()
    const w = c.width, h = c.height
    const bufA = w / h, boxA = rect.width / rect.height
    let dispW, dispH, offX, offY
    if (boxA > bufA) {
      dispH = rect.height; dispW = dispH * bufA; offX = (rect.width - dispW) / 2; offY = 0
    } else {
      dispW = rect.width; dispH = dispW / bufA; offX = 0; offY = (rect.height - dispH) / 2
    }
    return { x: ((clientX - rect.left - offX) / dispW) * w, y: ((clientY - rect.top - offY) / dispH) * h }
  }

  const hitOverlay = (x, y) => {
    const b = overlayBoundsRef.current
    return !!b && x >= b.x0 && x <= b.x0 + b.panelW && y >= b.y0 && y <= b.y0 + b.totalH
  }

  const onCanvasPointerDown = (e) => {
    if (!hasVideo) return
    const { x, y } = toVideoCoords(e.clientX, e.clientY)
    if (hitOverlay(x, y)) {
      const b = overlayBoundsRef.current
      dragRef.current = { dx: x - b.x0, dy: y - b.y0 }
      try { canvasRef.current.setPointerCapture(e.pointerId) } catch { /* ignore */ }
      e.preventDefault()
    }
  }

  const onCanvasPointerMove = (e) => {
    const c = canvasRef.current
    if (!c) return
    const { x, y } = toVideoCoords(e.clientX, e.clientY)
    if (dragRef.current) {
      const b = overlayBoundsRef.current
      const maxNX = b ? Math.max(0, (c.width - b.panelW) / c.width) : 1
      const maxNY = b ? Math.max(0, (c.height - b.totalH) / c.height) : 1
      const nx = (x - dragRef.current.dx) / c.width
      const ny = (y - dragRef.current.dy) / c.height
      setOverlayPos({ x: clamp(nx, 0, maxNX), y: clamp(ny, 0, maxNY) })
    } else {
      c.style.cursor = hitOverlay(x, y) ? 'move' : 'default'
    }
  }

  const onCanvasPointerUp = (e) => {
    if (dragRef.current) {
      dragRef.current = null
      try { canvasRef.current.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    }
  }

  // --- Play / pause --------------------------------------------------------
  const togglePlay = () => {
    const v = videoRef.current
    if (!v || !hasVideo) return
    if (v.paused) {
      playingRef.current = true
      v.play().catch(() => {})
      setPlaying(true)
    } else {
      playingRef.current = false
      v.pause()
      setPlaying(false)
    }
  }

  // Seek to a global time: switches to the right clip, loads it if needed and sets local time.
  const seek = (T) => {
    const cs = clipsRef.current
    if (!cs.length) return
    const total = totalDurationRef.current
    T = Math.max(0, Math.min(total, T))
    const offs = offsetsRef.current
    let i = cs.length - 1
    for (let k = 0; k < cs.length; k++) {
      if (T < offs[k] + (cs[k].duration || 0)) { i = k; break }
    }
    const local = Math.max(0, Math.min(cs[i].duration || 0, T - offs[i]))
    currentTimeRef.current = T
    setCurrentTime(T)
    if (i === clipIndexRef.current) {
      const v = videoRef.current
      if (v) { try { v.currentTime = local } catch { /* ignore */ } }
    } else {
      pendingSeekRef.current = local
      setClipIndex(i)
    }
  }

  const step = (frames) => {
    // Step by frames assuming ~30fps (for fine adjustment)
    seek((currentTimeRef.current || 0) + frames / 30)
  }

  // --- Keyframe & marker operations ----------------------------------------
  // All times are on the GLOBAL timeline (across clips).
  const addKeyframe = () => {
    const t = currentTimeRef.current ?? 0
    setKeyframes((ks) => {
      if (ks.some((k) => Math.abs(k.time - t) < 0.001)) return ks
      return [...ks, { id: nextId(), time: t }].sort((a, b) => a.time - b.time)
    })
  }

  const removeKeyframe = (id) =>
    setKeyframes((ks) => ks.filter((k) => k.id !== id))

  const updateKeyframeTime = (id, time) =>
    setKeyframes((ks) =>
      ks.map((k) => (k.id === id ? { ...k, time } : k)).sort((a, b) => a.time - b.time)
    )

  const addMarker = (type) => {
    const t = currentTimeRef.current ?? 0
    setMarkers((ms) =>
      [...ms, { id: nextId(), time: t, type }].sort((a, b) => a.time - b.time)
    )
  }

  const removeMarker = (id) => setMarkers((ms) => ms.filter((m) => m.id !== id))

  const setMainStartHere = () =>
    setMainCounterStartTime(currentTimeRef.current ?? 0)

  // --- Trim (start / end on the global timeline) ---------------------------
  const setTrimStartHere = () => {
    const t = currentTimeRef.current ?? 0
    const end = trimEnd == null ? totalDurationRef.current : trimEnd
    setTrimStart(clamp(t, 0, Math.max(0, end - 0.05)))
  }
  const setTrimEndHere = () => {
    const t = currentTimeRef.current ?? 0
    const total = totalDurationRef.current
    setTrimEnd(t >= total - 0.001 ? null : clamp(t, trimStart + 0.05, total))
  }
  const resetTrim = () => { setTrimStart(0); setTrimEnd(null) }
  // Scrubber handle drags (times are global seconds).
  const onTrimStartDrag = (t) => setTrimStart(clamp(t, 0, effTrimEnd - 0.05))
  const onTrimEndDrag = (t) =>
    setTrimEnd(t >= totalDuration - 0.001 ? null : clamp(t, effTrimStart + 0.05, totalDuration))

  // --- Save / load / reset parameters --------------------------------------
  const applyParams = (p) => {
    setKeyframes(p.keyframes)
    setMarkers(p.markers)
    setMainCounterStartTime(p.mainCounterStartTime)
    setShowMainCounter(p.showMainCounter)
    setOverlayPos(p.overlayPos ?? null)
    setTheme(p.theme)
  }

  const saveParamsToFile = () => {
    const data = JSON.stringify(serializeParams(state), null, 2)
    const blob = new Blob([data], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `lap-params-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }

  const loadParamsFromFile = (file) => {
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      try {
        const obj = JSON.parse(reader.result)
        if (obj.app && obj.app !== PROJECT_TAG) {
          if (!confirm('This file does not look like a Timelapper parameter file. Load it anyway?')) return
        }
        const p = hydrateParams(obj)
        if (!p) { alert('Could not read the file.'); return }
        applyParams(p)
      } catch (e) {
        alert('Invalid parameter file: ' + (e?.message || e))
      }
    }
    reader.readAsText(file)
  }

  const resetParams = () => {
    if (!confirm('Clear all parameters (lap lines, markers, main counter, theme)?')) return
    setKeyframes([])
    setMarkers([])
    setMainCounterStartTime(0)
    setShowMainCounter(true)
    setOverlayPos(null)
    setTheme({ ...defaultTheme })
  }

  // --- Export --------------------------------------------------------------
  const onExport = async () => {
    if (!hasVideo || !outW) return
    setExporting(true)
    setExportProgress(0)
    setExportPhase('Preparing')
    setExportEta(null)
    exportStartRef.current = performance.now()
    setPlaying(false)
    playingRef.current = false
    videoRef.current?.pause()

    // Prepare clips with their global offsets.
    const clipDescs = clips.map((c, i) => ({ url: c.url, file: c.file, duration: c.duration, w: c.w, h: c.h, offset: offsets[i] }))
    // 'auto'|'gpu'|'cpu' → WebCodecs hardwareAcceleration values.
    const accelPref = accel === 'gpu' ? 'prefer-hardware' : accel === 'cpu' ? 'prefer-software' : 'no-preference'
    const common = { clips: clipDescs, outW, outH, totalDuration, state, drawOverlay, onProgress: onExportProgress, bitrate: QUALITY_PRESETS[quality].bitrate, accel: accelPref, trimStart: effTrimStart, trimEnd: isTrimmed ? effTrimEnd : null }

    try {
      await exportVideo({ ...common, format })
    } catch (e) {
      // As requested, no automatic fallback to WebM; the error is reported as-is.
      alert('Export error: ' + (e?.message || e))
      console.error(e)
    } finally {
      setExporting(false)
    }
  }

  // --- Keyboard shortcuts --------------------------------------------------
  useEffect(() => {
    const onKey = (e) => {
      if (exporting) return
      if (e.target.tagName === 'INPUT') return
      if (e.code === 'Space') { e.preventDefault(); togglePlay() }
      else if (e.key === 'k' || e.key === 'K') addKeyframe()
      else if (e.key === 'p' || e.key === 'P') addMarker('PIT')
      else if (e.key === 'o' || e.key === 'O') addMarker('OUTLAP')
      else if (e.key === '[') setTrimStartHere()
      else if (e.key === ']') setTrimEndHere()
      else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1) }
      else if (e.key === 'ArrowRight') { e.preventDefault(); step(1) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exporting, hasVideo])

  // The preview's live rows (the "current view" summary in the right panel).
  const preview = useMemo(
    () => buildRows(state, currentTime),
    [state, currentTime]
  )

  const sortedKfs = useMemo(
    () => [...keyframes].sort((a, b) => a.time - b.time),
    [keyframes]
  )

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">⏱️ Timelapper <span>— Lap Times Video Editor</span></div>
        <div className="topbar-actions">
          <button onClick={() => fileInputRef.current?.click()}>📁 Add Video</button>

          <div className="export-opts">
            <select
              value={format}
              onChange={(e) => setFormat(e.target.value)}
              disabled={exporting}
              title={canMp4 ? 'Output format' : 'This browser does not support MP4'}
            >
              <option value="mp4" disabled={!canMp4}>MP4 (H.264){canMp4 ? '' : ' — unsupported'}</option>
              <option value="webm">WebM (VP9)</option>
            </select>
            <select value={quality} onChange={(e) => setQuality(e.target.value)} disabled={exporting} title="Quality">
              {Object.entries(QUALITY_PRESETS).map(([k, v]) => (
                <option key={k} value={k}>{v.label}</option>
              ))}
            </select>
            <select
              value={accel}
              onChange={(e) => setAccel(e.target.value)}
              disabled={exporting || format !== 'mp4'}
              title="Video encoding acceleration (MP4 only)"
            >
              <option value="auto">Acceleration: Auto</option>
              <option value="gpu">Acceleration: GPU (hardware)</option>
              <option value="cpu">Acceleration: CPU (software)</option>
            </select>
          </div>

          <button
            className="primary"
            disabled={!hasVideo || exporting}
            onClick={onExport}
          >
            {exporting
              ? `Exporting… ${Math.round(exportProgress * 100)}%`
              : `⬇️ Save ${format.toUpperCase()}${clips.length > 1 ? ` (${clips.length} clips)` : ''}`}
          </button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="video/*"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => { onAddFiles(e.target.files); e.target.value = '' }}
        />
        <input
          ref={paramsInputRef}
          type="file"
          accept="application/json,.json"
          style={{ display: 'none' }}
          onChange={(e) => { loadParamsFromFile(e.target.files?.[0]); e.target.value = '' }}
        />
      </header>

      <main className="layout">
        {/* LEFT: video + canvas preview */}
        <section className="stage">
          {!hasVideo ? (
            <Dropzone onFiles={onAddFiles} />
          ) : (
            <>
              <div className="preview-wrap">
                {/* Invisible source video — shows the active clip, plays its audio */}
                <video
                  ref={videoRef}
                  src={clips[clipIndex]?.url}
                  onLoadedData={onClipLoaded}
                  onEnded={onClipEnded}
                  onPlay={() => setPlaying(true)}
                  className="hidden-video"
                  playsInline
                />
                {/* Visible overlaid canvas — the Lap Times panel is draggable */}
                <canvas
                  ref={canvasRef}
                  className="preview-canvas"
                  onPointerDown={onCanvasPointerDown}
                  onPointerMove={onCanvasPointerMove}
                  onPointerUp={onCanvasPointerUp}
                  onPointerCancel={onCanvasPointerUp}
                  onPointerLeave={() => { if (!dragRef.current && canvasRef.current) canvasRef.current.style.cursor = 'default' }}
                />
                {exporting && (
                  <div className="export-overlay">
                    <div className="spinner" />
                    <div className="exp-phase">{exportPhase || 'Exporting'}</div>
                    <div className="exp-bar"><div className="exp-bar-fill" style={{ width: Math.round(exportProgress * 100) + '%' }} /></div>
                    <div className="exp-meta">
                      <span>{Math.round(exportProgress * 100)}%</span>
                      {exportEta != null && <span>· ~{fmtEta(exportEta)} left</span>}
                    </div>
                    <div className="hint">Please don't close this tab.</div>
                  </div>
                )}
              </div>

              <Transport
                playing={playing}
                currentTime={currentTime}
                duration={totalDuration}
                keyframes={sortedKfs}
                markers={markers}
                mainStart={mainCounterStartTime}
                clipBoundaries={offsets.slice(1)}
                trimStart={effTrimStart}
                trimEnd={effTrimEnd}
                onTrimStart={onTrimStartDrag}
                onTrimEnd={onTrimEndDrag}
                onToggle={togglePlay}
                onSeek={seek}
                onStep={step}
              />
            </>
          )}
        </section>

        {/* RIGHT: control panel */}
        <aside className="panel">
          <ProjectBar
            onSave={saveParamsToFile}
            onLoad={() => paramsInputRef.current?.click()}
            onReset={resetParams}
            count={keyframes.length + markers.length}
          />

          <ClipList
            clips={clips}
            clipIndex={clipIndex}
            offsets={offsets}
            totalDuration={totalDuration}
            onAdd={() => fileInputRef.current?.click()}
            onRemove={removeClip}
            onJump={(i) => seek((offsets[i] || 0) + 0.001)}
          />

          <ActionBar
            disabled={!hasVideo}
            onKeyframe={addKeyframe}
            onPit={() => addMarker('PIT')}
            onOutlap={() => addMarker('OUTLAP')}
            onMainStart={setMainStartHere}
          />

          <div className="panel-block">
            <div className="panel-title">
              Trim {isTrimmed && <span className="count">on</span>}
            </div>
            <div className="actionbar-row">
              <button disabled={!hasVideo} className="ghost" onClick={setTrimStartHere} title="Set trim start at the current frame ([ )">
                ⤓ Start here <kbd>[</kbd>
              </button>
              <button disabled={!hasVideo} className="ghost" onClick={setTrimEndHere} title="Set trim end at the current frame ( ])">
                ⤒ End here <kbd>]</kbd>
              </button>
            </div>
            <div className="muted small" style={{ marginTop: 8 }}>
              {fmt(effTrimStart)} → {fmt(effTrimEnd)} · keeps {fmt(Math.max(0, effTrimEnd - effTrimStart))}
            </div>
            <button className="ghost" disabled={!isTrimmed} onClick={resetTrim} style={{ marginTop: 8 }}>
              ↺ Reset trim (full video)
            </button>
            <div className="muted small" style={{ marginTop: 6 }}>
              Drag the green handles on the timeline, or use the buttons. Only this range is exported.
            </div>
          </div>

          <div className="panel-block">
            <div className="panel-title">Main Counter</div>
            <label className="row-toggle">
              <input
                type="checkbox"
                checked={showMainCounter}
                onChange={(e) => setShowMainCounter(e.target.checked)}
              />
              Show main counter
            </label>
            <div className="muted small">
              Start: {formatClock(mainCounterStartTime)} • Now: {formatClock(currentTime - mainCounterStartTime)}
            </div>
          </div>

          <div className="panel-block">
            <div className="panel-title">Lap Times Position</div>
            <div className="muted small" style={{ marginBottom: 8 }}>
              You can move the panel by <b>dragging it on the preview</b>.
              {overlayPos ? ' (moved)' : ' (default: top-right)'}
            </div>
            <button className="ghost" disabled={!overlayPos} onClick={() => setOverlayPos(null)}>
              ↗ Reset to top-right
            </button>
          </div>

          <KeyframeList
            keyframes={sortedKfs}
            currentTime={currentTime}
            onSeek={seek}
            onRemove={removeKeyframe}
            onSetToCurrent={(id) => updateKeyframeTime(id, currentTime)}
          />

          <MarkerList
            markers={markers}
            onSeek={seek}
            onRemove={removeMarker}
          />

          <ThemeEditor theme={theme} setTheme={setTheme} />

          <LivePreview preview={preview} showMainCounter={showMainCounter} theme={theme} />
        </aside>
      </main>

      <footer className={'statusbar' + (exporting ? ' exporting' : '')}>
        {exporting ? (
          <>
            <span><b>{exportPhase || 'Export'}</b> · {Math.round(exportProgress * 100)}%{exportEta != null ? ` · ~${fmtEta(exportEta)} left` : ''}</span>
            <span className="sb-progress"><span className="sb-progress-fill" style={{ width: Math.round(exportProgress * 100) + '%' }} /></span>
          </>
        ) : (
          <>
            <span>Shortcuts: <b>Space</b> play/pause · <b>K</b> lap line · <b>P</b> PIT · <b>O</b> OUT LAP · <b>[ ]</b> trim in/out · <b>← →</b> step frame</span>
            {hasVideo && <span>{outW}×{outH} · {clips.length} clips · {totalDuration.toFixed(1)}s</span>}
          </>
        )}
      </footer>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function Dropzone({ onFiles }) {
  const [over, setOver] = useState(false)
  return (
    <div
      className={'dropzone' + (over ? ' over' : '')}
      onDragOver={(e) => { e.preventDefault(); setOver(true) }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        const fs = [...e.dataTransfer.files].filter((f) => f.type.startsWith('video/'))
        if (fs.length) onFiles(fs)
      }}
    >
      <div className="dz-icon">🎬</div>
      <div className="dz-title">Drag your video here</div>
      <div className="dz-sub">or click to upload (multiple allowed)</div>
      <input
        type="file"
        accept="video/*"
        multiple
        onChange={(e) => onFiles(e.target.files)}
      />
    </div>
  )
}

function ClipList({ clips, clipIndex, offsets, totalDuration, onAdd, onRemove, onJump }) {
  return (
    <div className="panel-block">
      <div className="panel-title">
        Videos (clips) <span className="count">{clips.length}</span>
        {clips.length > 1 && <span className="autosave" style={{ color: 'var(--muted)' }}>{totalDuration.toFixed(1)}s total</span>}
      </div>
      <div className="list">
        {clips.map((c, i) => (
          <div className={'list-item' + (i === clipIndex ? ' active-clip' : '')} key={c.id}>
            <span className="li-index">{i + 1}</span>
            <button className="li-time" title={c.name} onClick={() => onJump(i)} style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {c.name}
            </button>
            <span className="li-dur">{(c.duration || 0).toFixed(1)}s</span>
            <button className="li-del" title="Remove clip" onClick={() => onRemove(c.id)}>✕</button>
          </div>
        ))}
      </div>
      <button className="ghost" style={{ width: '100%', marginTop: 8 }} onClick={onAdd}>➕ Add video (at the end)</button>
      <div className="muted small" style={{ marginTop: 6 }}>
        Clips play in sequence and merge into a single file on export. Resolution follows the first clip; differently sized clips are centered with aspect ratio preserved.
      </div>
    </div>
  )
}

function Transport({ playing, currentTime, duration, keyframes, markers, mainStart, clipBoundaries = [], trimStart = 0, trimEnd = duration, onTrimStart, onTrimEnd, onToggle, onSeek, onStep }) {
  const barRef = useRef(null)
  const dragRef = useRef(null) // 'start' | 'end' while dragging a trim handle
  const pct = duration ? (currentTime / duration) * 100 : 0
  const startPct = duration ? (trimStart / duration) * 100 : 0
  const endPct = duration ? (trimEnd / duration) * 100 : 100

  const timeFromX = (clientX) => {
    const rect = barRef.current.getBoundingClientRect()
    return clamp((clientX - rect.left) / rect.width, 0, 1) * duration
  }
  const seekFromEvent = (e) => onSeek(timeFromX(e.clientX))

  const handleDown = (which) => (e) => {
    e.stopPropagation(); e.preventDefault()
    dragRef.current = which
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
  }
  const handleMove = (e) => {
    if (!dragRef.current) return
    const t = timeFromX(e.clientX)
    if (dragRef.current === 'start') onTrimStart?.(t)
    else onTrimEnd?.(t)
  }
  const handleUp = (e) => {
    if (!dragRef.current) return
    dragRef.current = null
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  }

  return (
    <div className="transport">
      <button className="play" onClick={onToggle}>{playing ? '⏸' : '▶'}</button>
      <button onClick={() => onStep(-1)} title="1 frame back">⏮</button>
      <button onClick={() => onStep(1)} title="1 frame forward">⏭</button>
      <div className="time-readout">{fmt(currentTime)} / {fmt(duration)}</div>

      <div className="scrub" ref={barRef} onClick={seekFromEvent}>
        <div className="scrub-fill" style={{ width: pct + '%' }} />
        {/* trimmed-out regions (dimmed) + draggable handles */}
        {duration > 0 && (
          <>
            {startPct > 0 && <div className="trim-shade" style={{ left: 0, width: startPct + '%' }} />}
            {endPct < 100 && <div className="trim-shade" style={{ left: endPct + '%', right: 0 }} />}
            <div
              className="trim-handle start"
              style={{ left: startPct + '%' }}
              title="Trim start — drag"
              onClick={(e) => e.stopPropagation()}
              onPointerDown={handleDown('start')}
              onPointerMove={handleMove}
              onPointerUp={handleUp}
              onPointerCancel={handleUp}
            />
            <div
              className="trim-handle end"
              style={{ left: endPct + '%' }}
              title="Trim end — drag"
              onClick={(e) => e.stopPropagation()}
              onPointerDown={handleDown('end')}
              onPointerMove={handleMove}
              onPointerUp={handleUp}
              onPointerCancel={handleUp}
            />
          </>
        )}
        {/* clip boundaries */}
        {duration > 0 && clipBoundaries.map((b, i) => (
          <div key={'cb' + i} className="tick clip" style={{ left: (b / duration) * 100 + '%' }} title={`Clip ${i + 2} start`} />
        ))}
        {/* main counter start */}
        {duration > 0 && (
          <div className="tick main" style={{ left: (mainStart / duration) * 100 + '%' }} title="Main counter start" />
        )}
        {/* lap lines */}
        {duration > 0 && keyframes.map((k, i) => (
          <div key={k.id} className="tick kf" style={{ left: (k.time / duration) * 100 + '%' }} title={`Lap ${i + 1} start`} />
        ))}
        {/* markers */}
        {duration > 0 && markers.map((m) => (
          <div key={m.id} className={'tick mk ' + m.type.toLowerCase()} style={{ left: (m.time / duration) * 100 + '%' }} title={m.type} />
        ))}
        <div className="playhead" style={{ left: pct + '%' }} />
      </div>
    </div>
  )
}

function ProjectBar({ onSave, onLoad, onReset, count }) {
  return (
    <div className="panel-block projectbar">
      <div className="panel-title">
        Parameters <span className="count">{count}</span>
        <span className="autosave" title="Parameters are stored automatically in the browser">● auto-saved</span>
      </div>
      <div className="projectbar-row">
        <button className="ghost" onClick={onSave} title="Download all parameters as a .json file">💾 Save</button>
        <button className="ghost" onClick={onLoad} title="Load a .json parameter file">📂 Load</button>
        <button className="ghost danger" onClick={onReset} title="Clear all parameters">🗑 Reset</button>
      </div>
      <div className="muted small">
        These settings are kept even when you load a new video; they are applied on top.
      </div>
    </div>
  )
}

function ActionBar({ disabled, onKeyframe, onPit, onOutlap, onMainStart }) {
  return (
    <div className="panel-block actionbar">
      <button disabled={disabled} className="big kf-btn" onClick={onKeyframe}>
        ➕ Add Lap Line <kbd>K</kbd>
      </button>
      <div className="actionbar-row">
        <button disabled={disabled} className="pit-btn" onClick={onPit}>PIT <kbd>P</kbd></button>
        <button disabled={disabled} className="out-btn" onClick={onOutlap}>OUT LAP <kbd>O</kbd></button>
      </div>
      <button disabled={disabled} className="ghost" onClick={onMainStart}>
        🏁 Start main counter here
      </button>
    </div>
  )
}

function KeyframeList({ keyframes, currentTime, onSeek, onRemove, onSetToCurrent }) {
  return (
    <div className="panel-block">
      <div className="panel-title">
        Lap Lines <span className="count">{keyframes.length}</span>
      </div>
      {keyframes.length === 0 && (
        <div className="muted small">No lap lines yet. Move the video to the moment you want and press <b>K</b>.</div>
      )}
      <div className="list">
        {keyframes.map((k, i) => {
          const next = keyframes[i + 1]
          const dur = next ? next.time - k.time : null
          return (
            <div className="list-item" key={k.id}>
              <span className="li-index">#{i + 1}</span>
              <button className="li-time" onClick={() => onSeek(k.time)} title="Go to this moment">
                {fmt(k.time)}
              </button>
              <span className="li-dur">{dur != null ? formatLap(dur) : '— (running)'}</span>
              <button className="li-mini" title="Move to current frame" onClick={() => onSetToCurrent(k.id)}>⟳</button>
              <button className="li-del" title="Delete" onClick={() => onRemove(k.id)}>✕</button>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function MarkerList({ markers, onSeek, onRemove }) {
  if (markers.length === 0) return null
  return (
    <div className="panel-block">
      <div className="panel-title">Labels (PIT / OUT LAP) <span className="count">{markers.length}</span></div>
      <div className="list">
        {markers.map((m) => (
          <div className="list-item" key={m.id}>
            <span className={'li-tag ' + m.type.toLowerCase()}>{markerLabel(m.type)}</span>
            <button className="li-time" onClick={() => onSeek(m.time)}>{fmt(m.time)}</button>
            <button className="li-del" onClick={() => onRemove(m.id)}>✕</button>
          </div>
        ))}
      </div>
    </div>
  )
}

function ThemeEditor({ theme, setTheme }) {
  const [open, setOpen] = useState(false)
  const set = (k) => (e) => setTheme((t) => ({ ...t, [k]: e.target.value }))
  return (
    <div className="panel-block">
      <button className="collapse" onClick={() => setOpen((o) => !o)}>
        {open ? '▾' : '▸'} Appearance Settings
      </button>
      {open && (
        <div className="theme-grid">
          <label>Title<input type="text" value={theme.title} onChange={set('title')} /></label>
          <label>Title color<input type="color" value={theme.titleColor} onChange={set('titleColor')} /></label>
          <label>Lap color<input type="color" value={theme.lapColor} onChange={set('lapColor')} /></label>
          <label>Running lap<input type="color" value={theme.runningColor} onChange={set('runningColor')} /></label>
          <label>PIT/OUT color<input type="color" value={theme.markerColor} onChange={set('markerColor')} /></label>
          <label>Main counter color<input type="color" value={theme.mainColor} onChange={set('mainColor')} /></label>
          <label>Best lap color<input type="color" value={theme.bestLapColor} onChange={set('bestLapColor')} /></label>
          <label className="full">Font size: {theme.fontSize}px
            <input type="range" min="20" max="72" value={theme.fontSize}
              onChange={(e) => setTheme((t) => ({ ...t, fontSize: +e.target.value }))} />
          </label>
        </div>
      )}
    </div>
  )
}

function LivePreview({ preview, showMainCounter, theme }) {
  return (
    <div className="panel-block live">
      <div className="panel-title">Live Overlay (now)</div>
      <div className="live-box">
        <div className="lp-title" style={{ color: theme.titleColor }}>{theme.title}</div>
        {showMainCounter && <div className="lp-main" style={{ color: theme.mainColor }}>{formatClock(preview.mainCounter)}</div>}
        {preview.rows.length === 0 && <div className="muted small">—</div>}
        {preview.rows.map((r, i) =>
          r.type === 'marker' ? (
            <div className="lp-marker" key={i} style={{ color: theme.markerColor }}>{r.label}</div>
          ) : (
            <div
              className="lp-lap"
              key={i}
              style={{ color: r.isBest ? theme.bestLapColor : r.running ? theme.runningColor : theme.lapColor }}
            >
              {String(r.index).padStart(2, '0')}. {formatLap(r.duration)}
            </div>
          )
        )}
      </div>
    </div>
  )
}

function clamp(v, lo, hi) {
  return Math.min(Math.max(v, lo), hi)
}

// Draws the active clip onto the W×H canvas, centered with aspect ratio preserved (letterbox).
function drawContainedPreview(ctx, v, vw, vh, W, H) {
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, W, H)
  if (!vw || !vh) { try { ctx.drawImage(v, 0, 0, W, H) } catch { /* ignore */ } return }
  const s = Math.min(W / vw, H / vh)
  const dw = vw * s, dh = vh * s
  const dx = (W - dw) / 2, dy = (H - dh) / 2
  try { ctx.drawImage(v, dx, dy, dw, dh) } catch { /* ignore */ }
}

// mm:ss.cc format (for the transport readout)
function fmt(t) {
  if (!isFinite(t)) t = 0
  const m = Math.floor(t / 60)
  const s = Math.floor(t % 60)
  const cs = Math.floor((t - Math.floor(t)) * 100)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}
