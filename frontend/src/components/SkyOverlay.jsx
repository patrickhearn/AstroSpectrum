/**
 * SkyOverlay — lightweight 2D canvas drawn over the WebGL compositor.
 *
 * Always visible. Renders synchronously from props (no loading state).
 * Layers (back to front):
 *   1. Faint RA/Dec coordinate grid
 *   2. Gaia star field  (sized by magnitude)
 *   3. Named Simbad objects  (diamond marker + label)
 *   4. Centre crosshair
 *
 * pointer-events: none — all mouse events fall through to the WebGL canvas.
 */

import { useEffect, useRef, forwardRef } from 'react'

// ── Type → colour mapping ─────────────────────────────────────────────────────
const OTYPE_COLOR = {
  HII:    '#66ddff',   // emission nebula — cyan
  PN:     '#88ffcc',   // planetary nebula — mint
  SNR:    '#ff8866',   // supernova remnant — orange
  GlCl:   '#ffdd55',   // globular cluster — yellow
  OpCl:   '#ffee88',   // open cluster — pale yellow
  G:      '#dd88ff',   // galaxy — magenta
  GGroup: '#cc66ff',
  Neb:    '#66ddff',
  EmO:    '#66ddff',
  RNe:    '#aaccff',   // reflection nebula — blue-white
  MoC:    '#aaaaaa',
  DNe:    '#888888',
  'As*':  '#ffcc88',
}

function otypeColor(otype) {
  for (const [key, col] of Object.entries(OTYPE_COLOR)) {
    if (otype.startsWith(key)) return col
  }
  return '#99aabb'
}

// ── Coordinate transform ──────────────────────────────────────────────────────
function skyToPixel(ra, dec, view, W, H) {
  const decRad = view.dec * Math.PI / 180
  const x = W / 2 - ((ra  - view.ra)  * Math.cos(decRad) / view.fov) * W
  const y = H / 2 - ((dec - view.dec)                    / view.fov) * H
  return { x, y }
}

function inBounds(x, y, W, H, pad = 20) {
  return x >= -pad && x <= W + pad && y >= -pad && y <= H + pad
}

// ── Grid helpers ─────────────────────────────────────────────────────────────
const NICE_STEPS = [
  1/60, 2/60, 5/60, 10/60, 15/60, 30/60,  // arcminutes
  1, 2, 5, 10, 15, 30,                      // degrees
]

function niceStep(fov) {
  const target = fov / 4
  return NICE_STEPS.find(s => s >= target) ?? 30
}

function formatAngle(deg, isRA) {
  if (isRA) {
    const h = deg / 15
    const hh = Math.floor(h)
    const mm = Math.floor((h - hh) * 60)
    return `${String(hh).padStart(2, '0')}h${String(mm).padStart(2, '0')}m`
  }
  const sign = deg >= 0 ? '+' : '-'
  const abs  = Math.abs(deg)
  const dd   = Math.floor(abs)
  const mm   = Math.floor((abs - dd) * 60)
  return `${sign}${String(dd).padStart(2, '0')}°${String(mm).padStart(2, '0')}′`
}

// ── Main draw ────────────────────────────────────────────────────────────────
function draw(canvas, view, stars, objects, placeholder, dragDelta) {
  const ctx = canvas.getContext('2d')
  const W = canvas.width, H = canvas.height
  ctx.clearRect(0, 0, W, H)

  // Placeholder mode: fill dark background so the star field is the primary view
  if (placeholder) {
    ctx.fillStyle = '#05050f'
    ctx.fillRect(0, 0, W, H)
  }

  // 1. Grid ──────────────────────────────────────────────────────────────────
  const step     = niceStep(view.fov)
  const raStep   = step / Math.cos(view.dec * Math.PI / 180)  // stretch RA lines
  const raStart  = Math.floor((view.ra  - view.fov) / raStep)  * raStep
  const decStart = Math.floor((view.dec - view.fov) / step)    * step

  ctx.strokeStyle = 'rgba(255,255,255,0.07)'
  ctx.lineWidth   = 1
  ctx.setLineDash([3, 6])
  ctx.font        = '9px monospace'
  ctx.fillStyle   = 'rgba(180,200,255,0.35)'

  // RA lines (vertical)
  for (let ra = raStart; ra <= view.ra + view.fov + raStep; ra += raStep) {
    const { x: x0 } = skyToPixel(ra, view.dec - view.fov, view, W, H)
    const { x: x1 } = skyToPixel(ra, view.dec + view.fov, view, W, H)
    ctx.beginPath(); ctx.moveTo(x0, H + 20); ctx.lineTo(x1, -20); ctx.stroke()
    if (x0 > 4 && x0 < W - 4)
      ctx.fillText(formatAngle((ra + 360) % 360, true), x0 + 2, H - 4)
  }

  // Dec lines (horizontal)
  for (let dec = decStart; dec <= view.dec + view.fov + step; dec += step) {
    const { y: y0 } = skyToPixel(view.ra - view.fov, dec, view, W, H)
    ctx.beginPath(); ctx.moveTo(-20, y0); ctx.lineTo(W + 20, y0); ctx.stroke()
    if (y0 > 10 && y0 < H - 4)
      ctx.fillText(formatAngle(dec, false), 4, y0 - 2)
  }
  ctx.setLineDash([])

  // 2. Stars ─────────────────────────────────────────────────────────────────
  if (stars?.length) {
    const rScale = placeholder ? 1.4 : 1.0
    for (const star of stars) {
      let { x, y } = skyToPixel(star.ra, star.dec, view, W, H)
      // 3-D parallax: near stars shift more than far stars during drag
      if (dragDelta && star.dist_pc > 0) {
        const factor = Math.min(0.4, 3 / star.dist_pc)
        x += -factor * dragDelta.dx
        y += -factor * dragDelta.dy
      }
      if (!inBounds(x, y, W, H)) continue
      const r = Math.max(0.8, 4.5 * Math.pow(2.512, -(star.mag - 1) / 5)) * rScale
      const alpha = Math.min(1.0, r / 3.5 + (placeholder ? 0.35 : 0.2))
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fillStyle = `rgba(220,230,255,${alpha.toFixed(2)})`
      ctx.fill()
    }
  }

  // Vignette in placeholder mode — darkens edges for depth feel
  if (placeholder) {
    const grad = ctx.createRadialGradient(W / 2, H / 2, W * 0.25, W / 2, H / 2, W * 0.75)
    grad.addColorStop(0, 'rgba(0,0,0,0)')
    grad.addColorStop(1, 'rgba(0,0,8,0.65)')
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, W, H)
  }

  // 3. Named objects ─────────────────────────────────────────────────────────
  if (objects?.length) {
    ctx.font = '11px sans-serif'
    for (const obj of objects) {
      const { x, y } = skyToPixel(obj.ra, obj.dec, view, W, H)
      if (!inBounds(x, y, W, H, 60)) continue
      const color = otypeColor(obj.otype)

      // Diamond marker
      ctx.strokeStyle = color
      ctx.lineWidth   = 1.2
      ctx.beginPath()
      ctx.moveTo(x,     y - 5)
      ctx.lineTo(x + 5, y)
      ctx.lineTo(x,     y + 5)
      ctx.lineTo(x - 5, y)
      ctx.closePath()
      ctx.stroke()

      // Label with dark background
      const label   = obj.name
      const metrics = ctx.measureText(label)
      const lx = x + 8, ly = y + 4
      ctx.fillStyle = 'rgba(0,0,0,0.55)'
      ctx.fillRect(lx - 1, ly - 11, metrics.width + 4, 14)
      ctx.fillStyle = color
      ctx.fillText(label, lx + 1, ly)
    }
  }

  // 4. Crosshair ─────────────────────────────────────────────────────────────
  const cx = W / 2, cy = H / 2
  ctx.strokeStyle = 'rgba(255,255,255,0.22)'
  ctx.lineWidth   = 1
  ctx.beginPath()
  ctx.moveTo(cx - 12, cy); ctx.lineTo(cx - 4, cy)
  ctx.moveTo(cx + 4,  cy); ctx.lineTo(cx + 12, cy)
  ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy - 4)
  ctx.moveTo(cx, cy + 4);  ctx.lineTo(cx, cy + 12)
  ctx.stroke()
}

// ── Component ─────────────────────────────────────────────────────────────────
const SkyOverlay = forwardRef(function SkyOverlay({ view, stars, objects, placeholder, dragDelta }, ref) {
  const canvasRef = useRef(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !view) return
    draw(canvas, view, stars, objects, placeholder, dragDelta)
  })  // intentionally no dep array — redraw on every render (instant)

  return (
    <canvas
      ref={el => {
        canvasRef.current = el
        if (typeof ref === 'function') ref(el)
        else if (ref) ref.current = el
      }}
      width={512}
      height={512}
      style={{
        position: 'absolute', inset: 0,
        width: '100%', height: '100%',
        pointerEvents: 'none',
      }}
    />
  )
})

export default SkyOverlay
