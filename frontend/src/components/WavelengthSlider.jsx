/**
 * Dual-handle wavelength range slider with a log-scale axis.
 *
 * Internally stores values as log10(wavelength_nm).
 * Emits onChange(wlMin, wlMax) in nm only when the user releases the handle.
 */

import React, { useCallback, useMemo } from 'react'
import Slider from 'rc-slider'
import 'rc-slider/assets/index.css'

// Slider axis limits (nm)
const WL_MIN_NM = 100
const WL_MAX_NM = 12500

// log10 limits
const LOG_MIN = Math.log10(WL_MIN_NM)
const LOG_MAX = Math.log10(WL_MAX_NM)

// Visible spectrum for gradient overlay
const VIS_MIN_NM = 380
const VIS_MAX_NM = 700

function nmToLog(nm) {
  return Math.log10(nm)
}
function logToNm(logVal) {
  return Math.round(10 ** logVal)
}

/** Bruton's wavelength → CSS rgb string (380–780 nm). */
function wlToCss(nm) {
  let r, g, b, factor
  const gamma = 0.8
  const wl = nm

  if (wl >= 380 && wl < 440) {
    r = -(wl - 440) / (440 - 380); g = 0; b = 1
  } else if (wl >= 440 && wl < 490) {
    r = 0; g = (wl - 440) / (490 - 440); b = 1
  } else if (wl >= 490 && wl < 510) {
    r = 0; g = 1; b = -(wl - 510) / (510 - 490)
  } else if (wl >= 510 && wl < 580) {
    r = (wl - 510) / (580 - 510); g = 1; b = 0
  } else if (wl >= 580 && wl < 645) {
    r = 1; g = -(wl - 645) / (645 - 580); b = 0
  } else if (wl >= 645 && wl <= 780) {
    r = 1; g = 0; b = 0
  } else {
    return 'rgb(40,40,40)'
  }

  if (wl >= 380 && wl < 420) factor = 0.3 + 0.7 * (wl - 380) / 40
  else if (wl <= 700) factor = 1.0
  else factor = 0.3 + 0.7 * (780 - wl) / 80

  const toU8 = (c) => Math.round(((c * factor) ** gamma) * 255)
  return `rgb(${toU8(r)},${toU8(g)},${toU8(b)})`
}

/** Build a CSS gradient for the slider track showing visible-light colors. */
function buildTrackGradient() {
  const stops = []
  const logVisMin = nmToLog(VIS_MIN_NM)
  const logVisMax = nmToLog(VIS_MAX_NM)
  const totalRange = LOG_MAX - LOG_MIN

  // left grey zone
  const visStart = ((logVisMin - LOG_MIN) / totalRange) * 100
  const visEnd = ((logVisMax - LOG_MIN) / totalRange) * 100

  stops.push(`#222 0%`)
  stops.push(`#222 ${visStart.toFixed(1)}%`)

  // visible spectrum gradient
  const steps = 20
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const logWl = logVisMin + t * (logVisMax - logVisMin)
    const nm = 10 ** logWl
    const pct = ((logWl - LOG_MIN) / totalRange) * 100
    stops.push(`${wlToCss(nm)} ${pct.toFixed(1)}%`)
  }

  stops.push(`#222 ${visEnd.toFixed(1)}%`)
  stops.push(`#222 100%`)

  return `linear-gradient(to right, ${stops.join(', ')})`
}

const TRACK_GRADIENT = buildTrackGradient()

function formatWl(nm) {
  if (nm >= 1000) return `${(nm / 1000).toFixed(2)} μm`
  return `${nm} nm`
}

export default function WavelengthSlider({ bands, value, onChange }) {
  // value = [wlMin, wlMax] in nm
  const [logMin, logMax] = [nmToLog(value[0]), nmToLog(value[1])]

  const handleChange = useCallback((logVals) => {
    const nmMin = logToNm(logVals[0])
    const nmMax = logToNm(logVals[1])
    onChange([nmMin, nmMax])
  }, [onChange])

  // Build tick marks from band wavelengths
  const marks = useMemo(() => {
    const m = {}
    if (!bands) return m
    for (const band of bands) {
      const logWl = nmToLog(band.wavelength_nm)
      if (logWl < LOG_MIN || logWl > LOG_MAX) continue
      m[logWl.toFixed(4)] = {
        style: { color: band.available ? '#a0c4ff' : '#555', fontSize: 10, whiteSpace: 'nowrap' },
        label: band.name,
      }
    }
    return m
  }, [bands])

  const totalRange = LOG_MAX - LOG_MIN
  const leftPct = ((logMin - LOG_MIN) / totalRange) * 100
  const rightPct = ((logMax - LOG_MIN) / totalRange) * 100

  return (
    <div style={{ padding: '0 24px' }}>
      {/* wavelength label */}
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 13, color: '#aaa' }}>
        <span>Min: <strong style={{ color: '#e0e0e8' }}>{formatWl(value[0])}</strong></span>
        <span style={{ color: '#888' }}>Wavelength range</span>
        <span>Max: <strong style={{ color: '#e0e0e8' }}>{formatWl(value[1])}</strong></span>
      </div>

      {/* gradient track underlay */}
      <div style={{ position: 'relative', height: 8, borderRadius: 4, marginBottom: 4, background: TRACK_GRADIENT }} />

      {/* selected range highlight */}
      <div style={{
        position: 'relative',
        height: 4,
        marginTop: -8,
        marginBottom: 4,
        borderRadius: 2,
        overflow: 'hidden',
      }}>
        <div style={{
          position: 'absolute',
          left: `${leftPct}%`,
          width: `${rightPct - leftPct}%`,
          height: '100%',
          background: 'rgba(255,255,255,0.25)',
          borderRadius: 2,
        }} />
      </div>

      <Slider
        range
        min={LOG_MIN}
        max={LOG_MAX}
        step={0.001}
        value={[logMin, logMax]}
        onChange={handleChange}
        marks={marks}
        trackStyle={[{ background: 'rgba(160,196,255,0.4)', height: 4 }]}
        handleStyle={[
          { borderColor: '#a0c4ff', background: '#1a1a2e', opacity: 1, width: 16, height: 16, marginTop: -6 },
          { borderColor: '#a0c4ff', background: '#1a1a2e', opacity: 1, width: 16, height: 16, marginTop: -6 },
        ]}
        railStyle={{ background: 'transparent', height: 4 }}
        dotStyle={{ display: 'none' }}
      />

      {/* axis labels */}
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 40, fontSize: 11, color: '#555' }}>
        <span>100 nm (UV)</span>
        <span>380 nm</span>
        <span>700 nm</span>
        <span>1.25 μm</span>
        <span>12.5 μm (IR)</span>
      </div>
    </div>
  )
}
