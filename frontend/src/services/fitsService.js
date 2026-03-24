/**
 * Fetches sky tiles from the CDS hips2fits service.
 *
 * Returns raw FITS data, parses it in the browser, applies percentile
 * normalisation (2–98%), and returns a Uint8Array of grayscale values
 * identical in shape to what the Python backend previously returned.
 *
 * hips2fits URL docs: https://alasky.cds.unistra.fr/hips-image-services/hips2fits
 */

const HIPS2FITS = 'https://alasky.cds.unistra.fr/hips-image-services/hips2fits'

// ── Minimal FITS parser ───────────────────────────────────────────────────────
// Handles 2-D primary HDU with BITPIX = -32 (float32) or 16 (int16).

function parseFits(buffer) {
  const bytes = new Uint8Array(buffer)
  const dec   = new TextDecoder('ascii')

  let naxis1 = 0, naxis2 = 0, bitpix = 0, bzero = 0, bscale = 1
  let offset = 0

  // Read 2880-byte header blocks until END card
  outer: while (offset < bytes.length) {
    const block = dec.decode(bytes.subarray(offset, offset + 2880))
    for (let i = 0; i < 36; i++) {
      const card = block.slice(i * 80, (i + 1) * 80)
      const key  = card.slice(0, 8).trimEnd()
      const val  = card.slice(10, 30).trim().replace(/'/g, '')
      if (key === 'NAXIS1') naxis1 = parseInt(val, 10)
      if (key === 'NAXIS2') naxis2 = parseInt(val, 10)
      if (key === 'BITPIX') bitpix = parseInt(val, 10)
      if (key === 'BZERO')  bzero  = parseFloat(val)
      if (key === 'BSCALE') bscale = parseFloat(val)
      if (key === 'END')    { offset += 2880; break outer }
    }
    offset += 2880
  }

  if (!naxis1 || !naxis2) throw new Error('FITS: could not read NAXIS1/NAXIS2')

  const n    = naxis1 * naxis2
  const raw  = new Float32Array(n)
  const view = new DataView(buffer, offset)

  if (bitpix === -32) {
    for (let i = 0; i < n; i++)
      raw[i] = view.getFloat32(i * 4, false) * bscale + bzero
  } else if (bitpix === 16) {
    for (let i = 0; i < n; i++)
      raw[i] = view.getInt16(i * 2, false) * bscale + bzero
  } else if (bitpix === -64) {
    for (let i = 0; i < n; i++)
      raw[i] = view.getFloat64(i * 8, false) * bscale + bzero
  } else {
    throw new Error(`FITS: unsupported BITPIX ${bitpix}`)
  }

  return { raw, width: naxis1, height: naxis2 }
}

// ── Percentile normalisation (mirrors Python backend) ────────────────────────

function percentileNorm(raw, lo = 2, hi = 98) {
  // Filter out NaN/Inf
  const finite = []
  for (let i = 0; i < raw.length; i++)
    if (isFinite(raw[i])) finite.push(raw[i])
  if (finite.length === 0) return new Uint8Array(raw.length)

  finite.sort((a, b) => a - b)
  const vmin = finite[Math.floor(finite.length * lo / 100)]
  const vmax = finite[Math.floor(finite.length * hi / 100)]
  const span = vmax - vmin || 1

  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++)
    out[i] = isFinite(raw[i]) ? Math.round(Math.max(0, Math.min(1, (raw[i] - vmin) / span)) * 255) : 0
  return out
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Fetch a 512×512 grayscale tile for the given HiPS survey and sky position.
 * Returns { gray: Uint8Array, width: number, height: number }
 * or throws on network/parse error.
 */
export async function fetchTile(hipsId, ra, dec, fov) {
  const url = `${HIPS2FITS}?hips=${encodeURIComponent(hipsId)}` +
    `&ra=${ra}&dec=${dec}&fov=${fov}&width=512&height=512` +
    `&projection=TAN&coordsys=icrs&format=fits`

  const res = await fetch(url)
  if (!res.ok) throw new Error(`hips2fits HTTP ${res.status} for ${hipsId}`)
  const buf  = await res.arrayBuffer()
  const { raw, width, height } = parseFits(buf)
  const gray = percentileNorm(raw)
  return { gray, width, height }
}
