/**
 * Sky viewer canvas with pan/zoom navigation and object name search.
 *
 * The canvas itself is managed by the WebGL compositor (passed as prop).
 * This component adds:
 *   - Mouse drag to pan (RA/Dec)
 *   - Scroll wheel to zoom (FOV)
 *   - Object name search box (calls /api/resolve)
 *   - RA/Dec/FOV coordinate overlay
 */

import React, { useRef, useState, useCallback, useEffect, useLayoutEffect } from 'react'
import SkyOverlay from './SkyOverlay.jsx'
import { resolveName } from '../services/simbadService.js'

function computeDragView(startRa, startDec, fov, dx, dy, rectW, rectH) {
  const decRad = startDec * Math.PI / 180
  const newRa  = ((startRa + dx * fov / rectW / Math.cos(decRad)) + 360) % 360
  const newDec = Math.max(-90, Math.min(90, startDec - dy * fov / rectH))
  return { ra: newRa, dec: newDec, fov }
}

const FOV_MIN = 0.05   // degrees
const FOV_MAX = 30.0

function formatCoord(raDeg, decDeg) {
  const raH = raDeg / 15
  const raHH = Math.floor(raH)
  const raMM = Math.floor((raH - raHH) * 60)
  const raSS = ((raH - raHH) * 60 - raMM) * 60
  const decSign = decDeg >= 0 ? '+' : '-'
  const decAbs = Math.abs(decDeg)
  const decDD = Math.floor(decAbs)
  const decMM = Math.floor((decAbs - decDD) * 60)
  return `${String(raHH).padStart(2,'0')}h${String(raMM).padStart(2,'0')}m${raSS.toFixed(1).padStart(4,'0')}s  ${decSign}${String(decDD).padStart(2,'0')}°${String(decMM).padStart(2,'0')}'`
}

function formatFOV(fov) {
  if (fov < 1) return `${(fov * 60).toFixed(1)}'`
  return `${fov.toFixed(2)}°`
}

export default function SkyMap({
  canvasRef,
  view,          // {ra, dec, fov}
  onViewChange,  // (ra, dec, fov) => void — called after drag/zoom stops
  loading,       // bool
  showMap = true, // false → show search only (3D mode)
  stars,
  objects,
}) {
  const containerRef    = useRef(null)
  const overlayRef      = useRef(null)
  const dragRef         = useRef(null)  // {startX, startY, startRa, startDec, lastLive, lastDx, lastDy}
  const pendingTimerRef = useRef(null)
  const prevLoadingRef  = useRef(false)
  const [search, setSearch] = useState('')
  const [searchError, setSearchError] = useState(null)
  const [searching, setSearching] = useState(false)
  const [dragView, setDragView]       = useState(null)  // live coords during active drag
  const [dragDelta, setDragDelta]     = useState(null)  // {dx, dy} raw pixels during drag
  const [pendingView, setPendingView] = useState(null)  // held after drag until tiles load
  const debounceRef = useRef(null)

  const scheduleViewChange = useCallback((ra, dec, fov) => {
    clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => onViewChange(ra, dec, fov), 600)
  }, [onViewChange])

  // ── Synchronously set canvas opacity before browser paint (avoids async flash) ──
  // During drag: opacity=1 (user sees old image translating with CSS transform).
  // On mouseup: onMouseUp directly sets opacity=0 before this runs, hiding snap-back.
  // During pendingView (loading after drop): opacity=0, overlay shows star-field.
  useLayoutEffect(() => {
    if (!canvasRef.current) return
    const hidden = !!pendingView
    canvasRef.current.style.transition = hidden ? 'none' : 'opacity 0.4s'
    canvasRef.current.style.opacity    = hidden ? '0' : '1'
  })

  // ── Mouse drag ──────────────────────────────────────────────────────────
  const onMouseDown = useCallback((e) => {
    if (e.button !== 0) return
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startRa: view.ra,
      startDec: view.dec,
    }
    e.preventDefault()
  }, [view])

  const onMouseMove = useCallback((e) => {
    if (!dragRef.current) return
    const { startX, startY, startRa, startDec } = dragRef.current
    const rect = containerRef.current.getBoundingClientRect()
    const dx = e.clientX - startX
    const dy = e.clientY - startY
    // Translate only the WebGL canvas — overlay redraws at live coords instead
    if (canvasRef.current) canvasRef.current.style.transform = `translate(${dx}px, ${dy}px)`
    const live = computeDragView(startRa, startDec, view.fov, dx, dy, rect.width, rect.height)
    dragRef.current.lastLive = live
    dragRef.current.lastDx   = dx
    dragRef.current.lastDy   = dy
    setDragView(live)
    setDragDelta({ dx, dy })
    scheduleViewChange(live.ra, live.dec, live.fov)
  }, [view.fov, scheduleViewChange, canvasRef])

  const onMouseUp = useCallback(() => {
    if (!dragRef.current) return
    const last = dragRef.current.lastLive
    dragRef.current = null
    // Synchronously hide and reset canvas before the browser can paint the snap-back
    if (canvasRef.current) {
      canvasRef.current.style.transition = 'none'
      canvasRef.current.style.opacity    = '0'
      canvasRef.current.style.transform  = ''
    }
    setDragView(null)
    setDragDelta(null)
    if (last) {
      setPendingView(last)
      // Fallback: clear placeholder after 5 s if loading never fires
      clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = setTimeout(() => setPendingView(null), 5000)
    }
  }, [canvasRef])

  // ── Scroll zoom ─────────────────────────────────────────────────────────
  const onWheel = useCallback((e) => {
    e.preventDefault()
    const factor = e.deltaY > 0 ? 1.2 : 1 / 1.2
    const newFov = Math.max(FOV_MIN, Math.min(FOV_MAX, view.fov * factor))
    scheduleViewChange(view.ra, view.dec, newFov)
  }, [view, scheduleViewChange])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [onWheel])

  // Clear placeholder once the first tile finishes loading (loading: true → false)
  useEffect(() => {
    if (prevLoadingRef.current && !loading) {
      clearTimeout(pendingTimerRef.current)
      setPendingView(null)
    }
    prevLoadingRef.current = loading
  }, [loading])

  // ── Name search ─────────────────────────────────────────────────────────
  const handleSearch = useCallback(async (e) => {
    e.preventDefault()
    if (!search.trim()) return
    setSearching(true)
    setSearchError(null)
    try {
      const { ra, dec } = await resolveName(search.trim())
      onViewChange(ra, dec, view.fov)
    } catch (err) {
      setSearchError(err.message)
    } finally {
      setSearching(false)
    }
  }, [search, view.fov, onViewChange])

  const activeView = dragView ?? pendingView ?? view
  const isPlaceholder = !!(dragView || pendingView)

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      {/* Floating search bar — top-left overlay */}
      {showMap && (
        <div style={{ position: 'absolute', top: 12, left: 12, zIndex: 10, width: 280 }}>
          <form onSubmit={handleSearch} style={{ display: 'flex', gap: 6 }}>
            <input
              value={search}
              onChange={e => { setSearch(e.target.value); setSearchError(null) }}
              placeholder="Object name (M42, Crab Nebula…)"
              style={{
                flex: 1, padding: '6px 10px',
                background: 'rgba(5,5,15,0.75)',
                border: `1px solid ${searchError ? '#ff6b6b' : '#2a2a4a'}`,
                borderRadius: 4, color: '#e0e0e8', fontSize: 13,
                backdropFilter: 'blur(4px)',
              }}
            />
            <button
              type="submit"
              disabled={searching}
              style={{
                padding: '6px 14px', background: 'rgba(20,20,50,0.85)',
                border: '1px solid #2a2a4a',
                borderRadius: 4, color: '#a0c4ff', cursor: 'pointer', fontSize: 13,
              }}
            >
              {searching ? '…' : 'Go'}
            </button>
          </form>
          {searchError && (
            <div style={{ color: '#ff6b6b', fontSize: 12, marginTop: 4 }}>{searchError}</div>
          )}
        </div>
      )}

      {/* Map area */}
      <div
        ref={containerRef}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onMouseLeave={onMouseUp}
        style={{
          display: showMap ? 'block' : 'none',
          position: 'absolute',
          inset: 0,
          background: '#050508',
          overflow: 'hidden',
          cursor: dragRef.current ? 'grabbing' : 'grab',
        }}
      >
        {/* opacity is set synchronously via useLayoutEffect — not in style prop */}
        <canvas
          ref={canvasRef}
          width={512}
          height={512}
          style={{ width: '100%', height: '100%', display: 'block' }}
        />
        <SkyOverlay
          ref={overlayRef}
          view={activeView}
          stars={stars}
          objects={objects}
          placeholder={isPlaceholder}
          dragDelta={dragDelta}
        />

        {/* Loading spinner — only while fetching, not during drag placeholder */}
        {loading && !isPlaceholder && (
          <div style={{
            position: 'absolute', inset: 0,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <div style={{
              width: 36, height: 36,
              border: '3px solid #1e1e2e', borderTop: '3px solid #a0c4ff',
              borderRadius: '50%', animation: 'spin 0.8s linear infinite',
            }} />
          </div>
        )}

        {/* Coordinate overlay — positioned below the search bar */}
        <div style={{
          position: 'absolute', top: 56, left: 12,
          background: 'rgba(0,0,0,0.65)', borderRadius: 4,
          padding: '3px 7px', fontSize: 11, fontFamily: 'monospace', color: '#a0c4ff',
          pointerEvents: 'none',
        }}>
          {formatCoord((dragView ?? view).ra, (dragView ?? view).dec)}
        </div>

        {/* FOV overlay */}
        <div style={{
          position: 'absolute', bottom: 8, right: 8,
          background: 'rgba(0,0,0,0.65)', borderRadius: 4,
          padding: '3px 7px', fontSize: 11, fontFamily: 'monospace', color: '#888',
          pointerEvents: 'none',
        }}>
          FOV {formatFOV(view.fov)}
        </div>

        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    </div>
  )
}
