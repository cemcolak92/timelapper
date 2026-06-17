// ----------------------------------------------------------------------------
// overlay.js — pure drawing logic.
// Used identically in the live preview (App.jsx) and in the WebM export, so the
// preview matches the output exactly.
// ----------------------------------------------------------------------------

// Formats seconds as mm:ss.sss (for lap times).
export function formatLap(seconds) {
  if (seconds == null || !isFinite(seconds) || seconds < 0) return '--:--.---'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  const ms = Math.round((seconds - Math.floor(seconds)) * 1000)
  // Fix carry if rounding pushes ms to 1000.
  let mm = m, ss = s, mmm = ms
  if (mmm >= 1000) { mmm -= 1000; ss += 1 }
  if (ss >= 60) { ss -= 60; mm += 1 }
  return `${pad(mm, 2)}:${pad(ss, 2)}.${pad(mmm, 3)}`
}

// hh:mm:ss or mm:ss format for the main counter.
export function formatClock(seconds) {
  if (seconds == null || !isFinite(seconds) || seconds < 0) seconds = 0
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}`
  return `${pad(m, 2)}:${pad(s, 2)}`
}

function pad(n, len) {
  return String(n).padStart(len, '0')
}

// Maps the internal marker type (PIT / OUTLAP) to its on-screen label.
export function markerLabel(type) {
  return type === 'OUTLAP' ? 'OUT LAP' : type
}

// ----------------------------------------------------------------------------
// Builds the "rows" from state.
//
// keyframes: lap lines added by the user. Each is { id, time }.
//   - Assumed sorted (App side sorts them).
//   - Lap N = between keyframes[N] and keyframes[N+1].
//   - Lap N duration = keyframes[N+1].time - keyframes[N].time.
//   - After the last keyframe is the "running lap", counting live with currentTime.
//
// markers: PIT / OUTLAP labels added by the user. { id, time, type }.
//   type: 'PIT' | 'OUTLAP'. Interleaved by time at the right place.
//
// mainCounterStartTime: the video time at which the main counter starts from 0.
// ----------------------------------------------------------------------------
export function buildRows(state, currentTime) {
  const { keyframes, markers, mainCounterStartTime } = state
  const kfs = [...keyframes].sort((a, b) => a.time - b.time)
  const mks = [...markers].sort((a, b) => a.time - b.time)

  // Compute lap durations. The counter runs live:
  //   • If the video is currently inside a lap, that lap counts live from 0 (running).
  //   • Completed laps show their final (frozen) duration.
  //   • Laps that haven't started yet are hidden (duration = null).
  const laps = []
  for (let i = 0; i < kfs.length; i++) {
    const start = kfs[i].time
    const next = kfs[i + 1]
    let duration = null
    let running = false
    if (currentTime < start - 1e-9) {
      duration = null // lap hasn't started yet
    } else if (next && currentTime >= next.time) {
      duration = next.time - start // lap completed → final duration
    } else {
      duration = currentTime - start // currently in this lap → count live from 0
      running = true
    }
    laps.push({ index: i + 1, start, duration, running })
  }

  // Find the best (smallest) completed lap (marked by object reference).
  let bestLap = null
  let bestVal = Infinity
  for (const lap of laps) {
    if (!lap.running && lap.duration != null && lap.duration > 0 && lap.duration < bestVal) {
      bestVal = lap.duration
      bestLap = lap
    }
  }

  // Merge events (lap lines + markers) into a single timeline.
  const events = []
  for (const lap of laps) {
    events.push({ time: lap.start, kind: 'lap', lap })
  }
  for (const m of mks) {
    events.push({ time: m.time, kind: 'marker', marker: m })
  }
  events.sort((a, b) => a.time - b.time || sortKindBias(a, b))

  // Produce visible rows (only events that have happened up to currentTime).
  // Laps are numbered by keyframe order (01, 02, 03…); OUT LAP has no number.
  // Markers (PIT / OUT LAP) are shown at the TOP of the panel and only while
  // they are active: they disappear once the next event begins.
  const markerRows = []
  const lapRows = []
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (ev.time > currentTime + 1e-6) continue
    if (ev.kind === 'marker') {
      // A marker is only visible during its own time: hidden once the next event begins.
      const nextTime = i + 1 < events.length ? events[i + 1].time : Infinity
      if (currentTime + 1e-6 >= nextTime) continue // marker is over → don't show it
      markerRows.push({ type: 'marker', label: markerLabel(ev.marker.type) })
    } else {
      const lap = ev.lap
      lapRows.push({
        type: 'lap',
        index: lap.index,
        duration: lap.duration,
        running: lap.running,
        isBest: lap === bestLap,
      })
    }
  }
  // Markers on top, laps below.
  const rows = [...markerRows, ...lapRows]

  // Main counter value.
  const mainCounter = currentTime - (mainCounterStartTime ?? 0)

  return { rows, mainCounter }
}

// When a marker and a lap line share the same time: the lap line (lap start)
// comes first, the marker (PIT/OUTLAP) appears below it.
function sortKindBias(a, b) {
  const rank = (k) => (k.kind === 'lap' ? 0 : 1)
  return rank(a) - rank(b)
}

// ----------------------------------------------------------------------------
// Drawing. Renders the overlay onto ctx over a w×h surface.
// scale: design was made for 1920px width; scales proportionally at other resolutions.
// ----------------------------------------------------------------------------
export function drawOverlay(ctx, w, h, state, currentTime, opts = {}) {
  const { rows, mainCounter } = buildRows(state, currentTime)
  const scale = w / 1920
  const theme = { ...defaultTheme, ...(state.theme || {}) }

  // The title size is derived proportionally from the font size (titleScale factor),
  // so the LAP TIMES title scales together when "Font size" changes.
  const titleFontPx = theme.fontSize * (theme.titleScale ?? 1.15)
  const lineH = theme.fontSize * scale * 1.32
  const titleH = titleFontPx * scale * 1.4
  const font = (px, weight = '700') => `${weight} ${px}px ${theme.fontFamily}`

  // Panel width: measured from the longest line.
  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = 'left'

  // Prepare row texts up front.
  const prepared = []
  // title
  prepared.push({ kind: 'title', text: theme.title })
  // main counter
  if (state.showMainCounter !== false) {
    prepared.push({ kind: 'main', text: formatClock(mainCounter) })
  }
  for (const r of rows) {
    if (r.type === 'marker') {
      prepared.push({ kind: 'marker', text: r.label })
    } else {
      const t = formatLap(r.duration)
      prepared.push({
        kind: 'lap',
        text: `${pad(r.index, 2)}. ${t}`,
        isBest: r.isBest,
        running: r.running,
      })
    }
  }

  // Measure width.
  let maxW = 0
  for (const p of prepared) {
    let px = theme.fontSize * scale
    let weight = '700'
    if (p.kind === 'title') px = titleFontPx * scale
    if (p.kind === 'main') px = theme.fontSize * scale * 1.15
    ctx.font = font(px, weight)
    const lineWidth = ctx.measureText(p.text).width
    if (lineWidth > maxW) maxW = lineWidth
  }

  const panelPadX = 26 * scale
  const panelPadY = 22 * scale
  const panelW = maxW + panelPadX * 2

  // Total height.
  let totalH = panelPadY * 2
  for (const p of prepared) {
    if (p.kind === 'title') totalH += titleH
    else totalH += lineH
  }

  // Position: if the user moved it, state.overlayPos (normalized 0..1, panel
  // top-left corner); otherwise default top-right. Kept inside the frame either way.
  const margin = (state.margin ?? 24) * scale
  let x0, y0
  if (state.overlayPos && typeof state.overlayPos.x === 'number') {
    x0 = state.overlayPos.x * w
    y0 = state.overlayPos.y * h
  } else {
    x0 = w - panelW - margin
    y0 = margin
  }
  // Prevent overflowing outside the frame.
  x0 = Math.min(Math.max(x0, 0), Math.max(0, w - panelW))
  y0 = Math.min(Math.max(y0, 0), Math.max(0, h - totalH))

  // Panel background.
  if (theme.panelBg) {
    roundRect(ctx, x0, y0, panelW, totalH, 14 * scale)
    ctx.fillStyle = theme.panelBg
    ctx.fill()
  }

  // Content.
  let y = y0 + panelPadY
  const textX = x0 + panelPadX

  for (const p of prepared) {
    if (p.kind === 'title') {
      y += titleH
      ctx.font = font(titleFontPx * scale, '800')
      drawTextWithShadow(ctx, p.text, textX, y - titleH * 0.28, theme.titleColor, scale)
      continue
    }

    y += lineH
    const baseline = y - lineH * 0.26

    if (p.kind === 'main') {
      ctx.font = font(theme.fontSize * scale * 1.15, '800')
      drawTextWithShadow(ctx, p.text, textX, baseline, theme.mainColor, scale)
    } else if (p.kind === 'marker') {
      ctx.font = font(theme.fontSize * scale, '800')
      drawTextWithShadow(ctx, p.text, textX, baseline, theme.markerColor, scale)
    } else if (p.kind === 'lap') {
      ctx.font = font(theme.fontSize * scale, '700')
      const color = p.isBest ? theme.bestLapColor : p.running ? theme.runningColor : theme.lapColor
      drawTextWithShadow(ctx, p.text, textX, baseline, color, scale)
    }
  }

  // Return the panel bounds in video coordinates (for dragging / hit-testing).
  return { x0, y0, panelW, totalH }
}

function drawTextWithShadow(ctx, text, x, y, color, scale) {
  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.85)'
  ctx.shadowBlur = 6 * scale
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 2 * scale
  ctx.fillStyle = color
  ctx.fillText(text, x, y)
  ctx.restore()
}

function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

export const defaultTheme = {
  title: 'LAP TIMES',
  fontFamily: "'Segoe UI', 'Roboto Mono', Consolas, monospace",
  titleScale: 1.15, // title = fontSize * titleScale (scales together with the font size)
  fontSize: 40,
  titleColor: '#22ff66',
  lapColor: '#ffffff',
  runningColor: '#ffe14d',
  markerColor: '#ff5a3c',
  mainColor: '#22ff66',
  bestLapColor: '#22ff66',
  panelBg: 'rgba(0,0,0,0.45)',
}
