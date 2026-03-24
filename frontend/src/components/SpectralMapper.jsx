/**
 * SpectralMapper — single-axis hue-mapping editor.
 *
 * One horizontal source-wavelength axis (log scale, 100 nm – 12.5 µm).
 * Markers sit ON the axis; each marker carries a target visible hue.
 * The shader interpolates linearly between adjacent markers.
 *
 * Interactions:
 *   Drag marker       → reposition source wavelength
 *   Click marker      → open inline hue picker (spectrum strip + presets)
 *   Click empty axis  → add marker (hue interpolated from neighbours)
 *   Dbl-click marker  → remove (min 2 markers)
 *
 * Output preview bar shows the resulting colour at every source wavelength.
 */

import { useRef, useEffect, useCallback, useState } from 'react'

// ── Axis extents ──────────────────────────────────────────────────────────────
const LOG_MIN  = Math.log10(100)
const LOG_MAX  = Math.log10(12500)
const VIS_MIN  = 380
const VIS_MAX  = 700

// ── Canvas layout ─────────────────────────────────────────────────────────────
const CW      = 560
const CH      = 78
const PAD     = 28
const AXIS_Y  = 26   // centre of source-axis bar
const PREV_Y  = 60   // centre of output-preview bar
const BAR_H   = 10
const PT_R    = 9

// ── Coord helpers ─────────────────────────────────────────────────────────────
const AXIS_W = CW - 2 * PAD
function srcToX(nm)  { return PAD + ((Math.log10(Math.max(nm, 1)) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * AXIS_W }
function xToSrc(x)   { const t = Math.max(0, Math.min(1, (x - PAD) / AXIS_W)); return Math.round(10 ** (LOG_MIN + t * (LOG_MAX - LOG_MIN))) }
function visToT(nm)  { return (nm - VIS_MIN) / (VIS_MAX - VIS_MIN) }

// ── Wavelength → CSS (Bruton) ─────────────────────────────────────────────────
function wlToCss(nm) {
  let r = 0, g = 0, b = 0, f = 1
  if      (nm >= 380 && nm < 440) { r = -(nm - 440) / 60; b = 1 }
  else if (nm >= 440 && nm < 490) { g = (nm - 440) / 50;  b = 1 }
  else if (nm >= 490 && nm < 510) { g = 1; b = -(nm - 510) / 20 }
  else if (nm >= 510 && nm < 580) { r = (nm - 510) / 70; g = 1 }
  else if (nm >= 580 && nm < 645) { r = 1; g = -(nm - 645) / 65 }
  else if (nm >= 645 && nm <= 780) { r = 1 }
  else return '#282828'

  if      (nm < 420) f = 0.3 + 0.7 * (nm - 380) / 40
  else if (nm > 700) f = 0.3 + 0.7 * (780 - nm) / 80
  const u = c => Math.round(Math.max(0, Math.min(1, c * f)) ** 0.8 * 255)
  return `rgb(${u(r)},${u(g)},${u(b)})`
}

// ── Interpolate vis from sorted control points ────────────────────────────────
function interpolateVis(src, points) {
  const s = [...points].sort((a, b) => a.src - b.src)
  if (!s.length)              return 540
  if (src <= s[0].src)        return s[0].vis
  if (src >= s[s.length-1].src) return s[s.length-1].vis
  for (let i = 1; i < s.length; i++) {
    if (src <= s[i].src) {
      const t = (src - s[i-1].src) / (s[i].src - s[i-1].src)
      return Math.round(s[i-1].vis + t * (s[i].vis - s[i-1].vis))
    }
  }
  return 540
}

// ── Canvas draw ───────────────────────────────────────────────────────────────
function drawCanvas(canvas, points, activeId) {
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, CW, CH)

  const sorted = [...points].sort((a, b) => a.src - b.src)

  // 1. Source axis — same log-scale gradient as WavelengthSlider
  {
    const g = ctx.createLinearGradient(PAD, 0, PAD + AXIS_W, 0)
    const visS = (Math.log10(380) - LOG_MIN) / (LOG_MAX - LOG_MIN)
    const visE = (Math.log10(700) - LOG_MIN) / (LOG_MAX - LOG_MIN)
    g.addColorStop(0, '#1c1c2c')
    g.addColorStop(Math.max(0, visS - 0.001), '#1c1c2c')
    for (let i = 0; i <= 16; i++) {
      const t = i / 16
      const nm = 10 ** (Math.log10(380) + t * (Math.log10(700) - Math.log10(380)))
      g.addColorStop(visS + t * (visE - visS), wlToCss(nm))
    }
    g.addColorStop(Math.min(1, visE + 0.001), '#1c1c2c')
    g.addColorStop(1, '#1c1c2c')
    ctx.fillStyle = g
    ctx.beginPath(); ctx.roundRect(PAD, AXIS_Y - BAR_H / 2, AXIS_W, BAR_H, 3); ctx.fill()
  }

  // 2. Output preview — computed colour at every pixel
  {
    const img = ctx.createImageData(AXIS_W, 1)
    for (let px = 0; px < AXIS_W; px++) {
      const src = xToSrc(PAD + px)
      const vis = interpolateVis(src, points)
      // Parse wlToCss to get actual RGB (re-compute inline for speed)
      let r = 0, g = 0, b = 0, f = 1
      if      (vis >= 380 && vis < 440) { r = -(vis-440)/60; b = 1 }
      else if (vis >= 440 && vis < 490) { g = (vis-440)/50; b = 1 }
      else if (vis >= 490 && vis < 510) { g = 1; b = -(vis-510)/20 }
      else if (vis >= 510 && vis < 580) { r = (vis-510)/70; g = 1 }
      else if (vis >= 580 && vis < 645) { r = 1; g = -(vis-645)/65 }
      else if (vis >= 645)              { r = 1 }
      if      (vis < 420) f = 0.3 + 0.7*(vis-380)/40
      else if (vis > 700) f = 0.3 + 0.7*(780-vis)/80
      const u = c => Math.round(Math.max(0, Math.min(1, c*f))**0.8 * 255)
      const i = px * 4
      img.data[i]   = u(r); img.data[i+1] = u(g)
      img.data[i+2] = u(b); img.data[i+3] = 255
    }
    // Scale 1px row to full bar height using putImageData + drawImage trick
    const tmp = document.createElement('canvas'); tmp.width = AXIS_W; tmp.height = 1
    tmp.getContext('2d').putImageData(img, 0, 0)
    ctx.drawImage(tmp, PAD, PREV_Y - BAR_H / 2, AXIS_W, BAR_H)
    // Rounded clip
    ctx.save()
    ctx.globalCompositeOperation = 'destination-in'
    ctx.fillStyle = '#fff'
    ctx.beginPath(); ctx.roundRect(PAD, PREV_Y - BAR_H / 2, AXIS_W, BAR_H, 3); ctx.fill()
    ctx.restore()
  }

  // 3. Connecting tick lines from markers to preview
  for (const pt of sorted) {
    const x = srcToX(pt.src)
    ctx.strokeStyle = wlToCss(pt.vis)
    ctx.globalAlpha = 0.35
    ctx.lineWidth = 1
    ctx.beginPath(); ctx.moveTo(x, AXIS_Y + BAR_H/2 + 2); ctx.lineTo(x, PREV_Y - BAR_H/2 - 2); ctx.stroke()
    ctx.globalAlpha = 1
  }

  // 4. Markers
  for (const pt of points) {
    const x      = srcToX(pt.src)
    const active = pt.id === activeId
    ctx.beginPath()
    ctx.arc(x, AXIS_Y, PT_R + (active ? 2 : 0), 0, Math.PI * 2)
    ctx.fillStyle = wlToCss(pt.vis)
    ctx.fill()
    ctx.strokeStyle = active ? '#fff' : 'rgba(255,255,255,0.6)'
    ctx.lineWidth   = active ? 2.5 : 1.5
    ctx.stroke()
    // Small source-wl label
    ctx.font = '8px monospace'
    ctx.fillStyle = 'rgba(160,180,210,0.7)'
    ctx.textAlign = 'center'
    const lbl = pt.src >= 1000 ? `${(pt.src/1000).toFixed(1)}µ` : `${pt.src}`
    ctx.fillText(lbl, x, AXIS_Y - PT_R - 3)
  }
  ctx.textAlign = 'left'
}

// ── Hue preset swatches (60° steps) ──────────────────────────────────────────
// Visible-spectrum approximate equivalents of HSL hues at 60° intervals
const HUE_PRESETS = [
  { label: 'violet', vis: 415 },
  { label: 'blue',   vis: 455 },
  { label: 'cyan',   vis: 495 },
  { label: 'green',  vis: 540 },
  { label: 'yellow', vis: 575 },
  { label: 'red',    vis: 660 },
]

function formatSrc(nm) {
  if (nm >= 1000) return `${(nm/1000).toFixed(2)} µm`
  return `${nm} nm`
}

// ── Component ─────────────────────────────────────────────────────────────────
export default function SpectralMapper({ points, onChange }) {
  const canvasRef  = useRef(null)
  const dragRef    = useRef(null)
  const pointsRef  = useRef(points)
  pointsRef.current = points

  const [activeId, setActiveId] = useState(null)

  // Stable ref to activeId for event handlers
  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId

  // Redraw whenever anything changes
  useEffect(() => {
    if (canvasRef.current) drawCanvas(canvasRef.current, points, activeId)
  })

  const toCanvas = useCallback((e) => {
    const r = canvasRef.current.getBoundingClientRect()
    return { x: (e.clientX - r.left) * (CW / r.width), y: (e.clientY - r.top) * (CH / r.height) }
  }, [])

  const hitTest = useCallback((x, y) => {
    for (const pt of pointsRef.current)
      if (Math.hypot(x - srcToX(pt.src), y - AXIS_Y) <= PT_R + 5) return pt.id
    return null
  }, [])

  const onMouseDown = useCallback((e) => {
    if (e.button !== 0) return
    const { x, y } = toCanvas(e)
    const id = hitTest(x, y)
    if (id != null) {
      dragRef.current = id
      setActiveId(id)
      e.preventDefault()
    }
  }, [hitTest, toCanvas])

  const onMouseMove = useCallback((e) => {
    if (dragRef.current == null) return
    const { x } = toCanvas(e)
    const id = dragRef.current
    const sorted = [...pointsRef.current].sort((a, b) => a.src - b.src)
    const idx    = sorted.findIndex(p => p.id === id)
    const lo     = idx > 0                  ? sorted[idx - 1].src + 1   : 100
    const hi     = idx < sorted.length - 1  ? sorted[idx + 1].src - 1   : 12500
    const src    = Math.max(lo, Math.min(hi, xToSrc(x)))
    onChange(pointsRef.current.map(pt => pt.id === id ? { ...pt, src } : pt))
  }, [onChange, toCanvas])

  const onMouseUp = useCallback(() => { dragRef.current = null }, [])

  const onClick = useCallback((e) => {
    const { x, y } = toCanvas(e)
    const id = hitTest(x, y)
    if (id != null) {
      setActiveId(prev => prev === id ? null : id)
    } else if (Math.abs(y - AXIS_Y) <= BAR_H / 2 + PT_R + 4) {
      // Add new marker on axis
      const src = xToSrc(x)
      const vis = interpolateVis(src, pointsRef.current)
      const newPt = { id: Date.now(), src, vis }
      onChange([...pointsRef.current, newPt])
      setActiveId(newPt.id)
    } else {
      setActiveId(null)
    }
  }, [hitTest, onChange, toCanvas])

  const onDblClick = useCallback((e) => {
    const { x, y } = toCanvas(e)
    const id = hitTest(x, y)
    if (id != null && pointsRef.current.length > 2) {
      onChange(pointsRef.current.filter(p => p.id !== id))
      setActiveId(null)
    }
  }, [hitTest, onChange, toCanvas])

  // ── Hue picker for active marker ───────────────────────────────────────────
  const activePoint = points.find(p => p.id === activeId)

  const setVis = useCallback((vis) => {
    onChange(pointsRef.current.map(pt => pt.id === activeId ? { ...pt, vis } : pt))
  }, [activeId, onChange])

  return (
    <div>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4, fontSize: 11, color: '#666' }}>
        <span style={{ color: '#888' }}>Source → hue mapping</span>
        <span>click to select · drag to move · dbl-click to remove · click axis to add</span>
      </div>

      {/* Canvas */}
      <canvas
        ref={canvasRef}
        width={CW}
        height={CH}
        style={{ width: '100%', height: 'auto', display: 'block', cursor: dragRef.current ? 'grabbing' : 'crosshair' }}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onMouseLeave={onMouseUp}
        onClick={onClick}
        onDoubleClick={onDblClick}
      />

      {/* Axis labels */}
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: '#444', padding: '2px 28px 0' }}>
        <span>100 nm</span><span>380 nm</span><span>700 nm</span><span>1.25 µm</span><span>12.5 µm</span>
      </div>

      {/* Hue picker for selected marker */}
      {activePoint && (
        <div style={{
          margin: '10px 0 0', padding: '8px 10px',
          background: '#0d0d1a', border: '1px solid #2a2a4a', borderRadius: 6,
        }}>
          <div style={{ fontSize: 11, color: '#888', marginBottom: 6 }}>
            Marker at <strong style={{ color: '#a0c4ff' }}>{formatSrc(activePoint.src)}</strong>
            {' → '}
            <strong style={{ color: wlToCss(activePoint.vis) }}>{activePoint.vis} nm</strong>
          </div>

          {/* Continuous visible spectrum strip */}
          <div
            style={{
              height: 18, borderRadius: 3, marginBottom: 6,
              background: `linear-gradient(to right, ${
                Array.from({length: 13}, (_, i) => {
                  const nm = VIS_MIN + i / 12 * (VIS_MAX - VIS_MIN)
                  return `${wlToCss(nm)} ${(i/12*100).toFixed(0)}%`
                }).join(', ')
              })`,
              cursor: 'crosshair', position: 'relative',
            }}
            onClick={e => {
              const r = e.currentTarget.getBoundingClientRect()
              const t = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))
              setVis(Math.round(VIS_MIN + t * (VIS_MAX - VIS_MIN)))
            }}
          >
            {/* Cursor indicating current vis position */}
            <div style={{
              position: 'absolute', top: 0, bottom: 0,
              left: `${visToT(activePoint.vis) * 100}%`,
              width: 2, background: 'white', transform: 'translateX(-50%)',
              pointerEvents: 'none',
            }} />
          </div>

          {/* Hue presets at 60° intervals */}
          <div style={{ display: 'flex', gap: 5 }}>
            {HUE_PRESETS.map(({ label, vis }) => (
              <button
                key={label}
                onClick={() => setVis(vis)}
                style={{
                  flex: 1, padding: '3px 0', fontSize: 10, cursor: 'pointer',
                  background: activePoint.vis === vis ? wlToCss(vis) : '#1a1a2a',
                  color: activePoint.vis === vis ? '#000' : wlToCss(vis),
                  border: `1px solid ${wlToCss(vis)}`,
                  borderRadius: 3,
                }}
              >{label}</button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** Default 2-point identity map for visible range */
export const DEFAULT_MAP = [
  { id: 1, src: 380, vis: 380 },
  { id: 2, src: 700, vis: 700 },
]
