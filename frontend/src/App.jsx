import React, { useState, useEffect, useRef, useCallback } from 'react'
import SkyMap from './components/SkyMap.jsx'
import ThreeDView from './components/ThreeDView.jsx'
import WavelengthSlider from './components/WavelengthSlider.jsx'
import SpectralMapper, { DEFAULT_MAP } from './components/SpectralMapper.jsx'
import { useWebGLCompositor } from './hooks/useWebGLCompositor.js'
import { BANDS as STATIC_BANDS } from './config/bands.js'
import { fetchStars } from './services/gaiaService.js'
import { fetchObjects } from './services/simbadService.js'
import { checkCache, buildAndUploadSkyPack } from './services/skypackService.js'

// M42 default position
const DEFAULT_VIEW  = { ra: 83.82, dec: -5.39, fov: 0.5 }
const DEFAULT_RANGE = [380, 700]

export default function App() {
  const canvasRef  = useRef(null)
  const compositor = useWebGLCompositor(canvasRef)

  const [bands,      setBands]      = useState(STATIC_BANDS)
  const [view,       setView]       = useState(DEFAULT_VIEW)
  const [range,      setRange]      = useState(DEFAULT_RANGE)
  const [loading,    setLoading]    = useState(false)
  const [bandStatus, setBandStatus] = useState({})
  const [mode,       setMode]       = useState('2d')    // '2d' | '3d'
  const [advancedMap, setAdvancedMap] = useState(false)
  const [mapPoints,  setMapPoints]  = useState(DEFAULT_MAP)
  const [stars,      setStars]      = useState([])
  const [objects,    setObjects]    = useState([])
  const [centroidMap, setCentroidMap] = useState(null)
  const [showBands,  setShowBands]  = useState(false)

  // Accumulate per-band gray data for centroid computation
  const bandDataRef    = useRef({})   // { bandId: {wl, gray, w, h} }
  // Track last-fetched position to skip reloads on tiny drags
  const lastFetchRef   = useRef(null) // { ra, dec, fov }
  // Session-level tile cache: tileUrl → {gray, width, height}
  const tileCacheRef   = useRef(new Map())

  // ── Spectral centroid depth map ──────────────────────────────────────────
  const recomputeCentroid = useCallback(() => {
    const entries = Object.values(bandDataRef.current)
    if (entries.length < 2) return
    const { w, h } = entries[0]
    const sumWl  = new Float32Array(w * h)
    const sumBr  = new Float32Array(w * h)
    for (const { wl, gray } of entries) {
      for (let i = 0; i < gray.length; i++) {
        const b = gray[i] / 255
        sumWl[i] += b * wl
        sumBr[i] += b
      }
    }
    const data = new Float32Array(w * h)
    let minWl = Infinity, maxWl = -Infinity
    for (let i = 0; i < data.length; i++) {
      data[i] = sumBr[i] > 0.02 ? sumWl[i] / sumBr[i] : 0
      if (data[i] > 0) { minWl = Math.min(minWl, data[i]); maxWl = Math.max(maxWl, data[i]) }
    }
    setCentroidMap({ data, width: w, height: h, minWl, maxWl })
  }, [])

  // ── Tile fetching ────────────────────────────────────────────────────────
  const fetchTiles = useCallback(async (ra, dec, fov) => {
    if (!bands.length) return
    const available = bands.filter(b => b.available)
    if (!available.length) return

    // Skip reload if position hasn't changed more than 8% of FOV
    if (lastFetchRef.current) {
      const { ra: lr, dec: ld, fov: lf } = lastFetchRef.current
      const dRA  = Math.abs(((ra - lr + 540) % 360) - 180) * Math.cos(dec * Math.PI / 180)
      const dDec = Math.abs(dec - ld)
      const dFov = Math.abs(fov - lf) / fov
      if (dRA < fov * 0.08 && dDec < fov * 0.08 && dFov < 0.05) return
    }
    lastFetchRef.current = { ra, dec, fov }

    // Clear old tiles immediately — WebGL canvas goes black, no snap-back artifact
    compositor.clearBands?.()

    bandDataRef.current = {}
    setCentroidMap(null)
    setBandStatus(Object.fromEntries(available.map(b => [b.id, 'loading'])))

    // Snap to 0.05° grid to maximise browser cache hits across sessions
    const STEP = 0.05
    const snap = v => Math.round(v / STEP) * STEP
    const raS   = snap(ra).toFixed(2)
    const decS  = snap(dec).toFixed(2)
    const fovS  = snap(fov).toFixed(2)

    // ── SkyPack cache check (1 CDN request instead of 9 FITS requests) ──────
    const cached = await checkCache(raS, decS, fovS)
    if (cached) {
      const byWl = Object.fromEntries(available.map(b => [Math.round(b.wavelength_nm), b]))
      const newStatus = {}
      for (const decoded of cached) {
        const band = byWl[Math.round(decoded.wavelength_nm)]
        if (!band) continue
        compositor.updateBandTexture(band.id, decoded.wavelength_nm, decoded.gray, decoded.width, decoded.height)
        bandDataRef.current[band.id] = { wl: decoded.wavelength_nm, gray: decoded.gray, w: decoded.width, h: decoded.height }
        newStatus[band.id] = 'loaded'
      }
      setBandStatus(prev => ({ ...prev, ...newStatus }))
      recomputeCentroid()
      return
    }

    async function loadBand(band) {
      const cacheKey = `${band.hipsId}|${raS}|${decS}|${fovS}`
      try {
        const cached = tileCacheRef.current.get(cacheKey)
        let gray, width, height
        if (cached) {
          ;({ gray, width, height } = cached)
        } else {
          const { fetchTile } = await import('./services/fitsService.js')
          ;({ gray, width, height } = await fetchTile(band.hipsId, raS, decS, fovS))
          if (tileCacheRef.current.size >= 500) {
            tileCacheRef.current.delete(tileCacheRef.current.keys().next().value)
          }
          tileCacheRef.current.set(cacheKey, { gray, width, height })
        }

        compositor.updateBandTexture(band.id, band.wavelength_nm, gray, width, height)
        bandDataRef.current[band.id] = { wl: band.wavelength_nm, gray, w: width, h: height }
        recomputeCentroid()
        setBandStatus(prev => ({ ...prev, [band.id]: 'loaded' }))
      } catch (err) {
        console.warn(`Failed to load band ${band.id}:`, err)
        setBandStatus(prev => ({ ...prev, [band.id]: 'error' }))
      }
    }

    // Preview band (DSS Red) first, rest in background
    const preview = available.reduce((best, b) =>
      Math.abs(b.wavelength_nm - 658) < Math.abs(best.wavelength_nm - 658) ? b : best
    )
    const rest = available.filter(b => b.id !== preview.id)

    setLoading(true)
    await loadBand(preview)
    setLoading(false)
    Promise.allSettled(rest.map(loadBand)).then(() => {
      // Background: encode all loaded bands as SkyPack and upload to cache
      const allBands = Object.values(bandDataRef.current).map(b => ({
        wavelength_nm: b.wl, gray: b.gray, width: b.w, height: b.h,
      }))
      if (allBands.length >= 2) {
        buildAndUploadSkyPack(allBands, raS, decS, fovS).catch(() => {})
      }
    })

    // Prefetch 4 cardinal neighbours
    const dRa  = fov / Math.cos(dec * Math.PI / 180)
    const dDec = fov * 0.75
    import('./services/fitsService.js').then(({ fetchTile }) => {
      for (const pos of [
        { ra: (ra + dRa + 360) % 360, dec },
        { ra: (ra - dRa + 360) % 360, dec },
        { ra, dec: Math.min(90, dec + dDec) },
        { ra, dec: Math.max(-90, dec - dDec) },
      ]) {
        const pRaS = snap(pos.ra).toFixed(2), pDecS = snap(pos.dec).toFixed(2)
        for (const band of available) {
          fetchTile(band.hipsId, pRaS, pDecS, fovS).catch(() => {})
        }
      }
    })
  }, [bands, compositor, recomputeCentroid])

  // Fetch stars and named objects whenever view changes
  useEffect(() => {
    const { ra, dec, fov } = view
    fetchStars(ra, dec, fov).then(setStars).catch(console.error)
    fetchObjects(ra, dec, fov).then(setObjects).catch(console.error)
  }, [view])

  // Initial load
  useEffect(() => {
    fetchTiles(DEFAULT_VIEW.ra, DEFAULT_VIEW.dec, DEFAULT_VIEW.fov)
  }, [])  // eslint-disable-line

  const handleViewChange = useCallback((ra, dec, fov) => {
    setView({ ra, dec, fov })
    fetchTiles(ra, dec, fov)
  }, [fetchTiles])

  const handleRangeChange = useCallback((newRange) => {
    setRange(newRange)
    if (!advancedMap) compositor.setWavelengthRange?.(newRange[0], newRange[1])
  }, [compositor, advancedMap])

  const handleMapChange = useCallback((pts) => {
    setMapPoints(pts)
    compositor.setColorMap?.(pts)
  }, [compositor])

  const toggleAdvancedMap = useCallback(() => {
    setAdvancedMap(prev => {
      const next = !prev
      if (next) {
        const pts = [
          { id: 1, src: range[0], vis: 380 },
          { id: 2, src: range[1], vis: 700 },
        ]
        setMapPoints(pts)
        compositor.setColorMap?.(pts)
      } else {
        compositor.setWavelengthRange?.(range[0], range[1])
      }
      return next
    })
  }, [compositor, range])

  useEffect(() => {
    compositor.setWavelengthRange?.(DEFAULT_RANGE[0], DEFAULT_RANGE[1])
  }, [compositor])

  return (
    <div style={{ position: 'fixed', inset: 0, overflow: 'hidden', background: '#050508' }}>

      {/* Sky map — square, centered, fills the shorter screen dimension */}
      <div style={{
        position: 'absolute',
        top: '50%', left: '50%',
        transform: 'translate(-50%, -50%)',
        width: 'min(100vw, 100vh)',
        height: 'min(100vw, 100vh)',
      }}>
        <SkyMap
          canvasRef={canvasRef}
          view={view}
          onViewChange={handleViewChange}
          loading={loading}
          showMap={mode === '2d'}
          stars={stars}
          objects={objects}
        />
      </div>

      <ThreeDView
        compositorCanvasRef={canvasRef}
        stars={stars}
        centroidMap={centroidMap}
        view={view}
        visible={mode === '3d'}
      />

      {/* Mode toggle — top-right */}
      <div style={{
        position: 'fixed', top: 16, right: 16, zIndex: 20,
        display: 'flex', borderRadius: 6, overflow: 'hidden',
        border: '1px solid #2a2a4a', background: 'rgba(5,5,15,0.8)',
        backdropFilter: 'blur(4px)',
      }}>
        {['2d', '3d'].map(m => (
          <button
            key={m}
            onClick={() => setMode(m)}
            style={{
              padding: '5px 20px', fontSize: 12, cursor: 'pointer',
              background: mode === m ? '#1a1a4a' : 'transparent',
              color: mode === m ? '#a0c4ff' : '#555',
              border: 'none', letterSpacing: 1,
              borderRight: m === '2d' ? '1px solid #2a2a4a' : 'none',
            }}
          >
            {m.toUpperCase()}
          </button>
        ))}
      </div>

      {/* Bottom controls — wavelength slider + band info */}
      <div style={{
        position: 'fixed', bottom: 24,
        left: '50%', transform: 'translateX(-50%)',
        width: 'min(640px, 90vw)', zIndex: 20,
        display: 'flex', flexDirection: 'column', gap: 6,
      }}>
        {showBands && (
          <div style={{
            background: 'rgba(5,5,15,0.88)', borderRadius: 6,
            border: '1px solid #1a1a2e', padding: '10px 14px',
            backdropFilter: 'blur(6px)',
          }}>
            <BandStatusTable bands={bands} bandStatus={bandStatus} range={range} />
          </div>
        )}

        {advancedMap && (
          <div style={{
            background: 'rgba(5,5,15,0.88)', borderRadius: 6,
            border: '1px solid #1a1a2e', padding: '10px 14px',
            backdropFilter: 'blur(6px)',
          }}>
            <SpectralMapper points={mapPoints} onChange={handleMapChange} />
          </div>
        )}

        <div style={{
          background: 'rgba(5,5,15,0.82)', borderRadius: 8,
          border: '1px solid #1a1a2e', padding: '10px 14px',
          backdropFilter: 'blur(6px)',
          display: 'flex', flexDirection: 'column', gap: 6,
        }}>
          {!advancedMap && <WavelengthSlider bands={bands} value={range} onChange={handleRangeChange} />}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button
              onClick={() => setShowBands(s => !s)}
              style={{
                fontSize: 11, padding: '3px 10px', cursor: 'pointer',
                background: showBands ? '#1a1a4a' : 'transparent',
                border: `1px solid ${showBands ? '#4a4aaa' : '#2a2a4a'}`,
                borderRadius: 4, color: showBands ? '#a0c4ff' : '#555',
              }}
            >
              {showBands ? '▲ Bands' : '▼ Bands'}
            </button>
            <button
              onClick={toggleAdvancedMap}
              style={{
                fontSize: 11, padding: '3px 10px', cursor: 'pointer',
                background: advancedMap ? '#1a1a4a' : 'transparent',
                border: `1px solid ${advancedMap ? '#4a4aaa' : '#2a2a4a'}`,
                borderRadius: 4, color: advancedMap ? '#a0c4ff' : '#555',
              }}
            >
              {advancedMap ? '▲ Simple range' : '▼ Custom mapping'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function BandStatusTable({ bands, bandStatus, range }) {
  const [wlMin, wlMax] = range
  return (
    <div style={{ fontSize: 12, color: '#555' }}>
      <div style={{
        display: 'grid', gridTemplateColumns: '1fr 80px 70px 60px 100px',
        gap: '3px 10px', paddingBottom: 4, borderBottom: '1px solid #1a1a2e',
        marginBottom: 5, color: '#333', textTransform: 'uppercase', letterSpacing: 0.5,
      }}>
        <span>Band</span><span>λ</span><span>Region</span><span>Status</span><span>→ Visible as</span>
      </div>
      {[...bands].sort((a, b) => a.wavelength_nm - b.wavelength_nm).map(b => {
        const t      = (b.wavelength_nm - wlMin) / (wlMax - wlMin)
        const inRange = t >= 0 && t <= 1
        const wlVis  = inRange ? Math.round(380 + t * 320) : null
        const status = bandStatus[b.id]
        const statusColor = status === 'loaded' ? '#4caf50' : status === 'error' ? '#f44336' : status === 'loading' ? '#ff9800' : '#444'
        const statusIcon  = status === 'loaded' ? '✓' : status === 'error' ? '✗' : status === 'loading' ? '⟳' : '—'
        return (
          <div key={b.id} style={{
            display: 'grid', gridTemplateColumns: '1fr 80px 70px 60px 100px',
            gap: '3px 10px', padding: '2px 0',
            opacity: !b.available ? 0.25 : inRange ? 1 : 0.4,
          }}>
            <span style={{ color: '#7090c0' }}>{b.name}</span>
            <span>{b.wavelength_nm >= 1000 ? `${(b.wavelength_nm / 1000).toFixed(2)}μm` : `${b.wavelength_nm}nm`}</span>
            <span>{b.region}</span>
            <span style={{ color: statusColor }}>{!b.available ? '—' : statusIcon}</span>
            <span style={{ color: wlVis ? `hsl(${270 - Math.round((wlVis - 380) / 320 * 270)},70%,65%)` : '#333' }}>
              {wlVis ? `~${wlVis}nm` : '—'}
            </span>
          </div>
        )
      })}
    </div>
  )
}
