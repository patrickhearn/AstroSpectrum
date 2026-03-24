/**
 * SkyPack — custom binary format for bundling multi-band sky tiles.
 *
 * A single .spack file replaces 9 separate FITS requests:
 *   ~300–600 KB vs ~2.5 MB, 1 request vs 9, no FITS parsing.
 *
 * Binary layout:
 *   [8]      magic      "SPACK001"
 *   [2]      n_bands    uint16 LE
 *   [2]      width      uint16 LE  (512)
 *   [2]      height     uint16 LE  (512)
 *   [2]      flags      bit 0 = some bands JPEG-encoded (IR bands)
 *   [n×4]    wavelengths  float32 LE, ascending
 *   then for each band:
 *     [4]    chunk_length  uint32 LE
 *     [...]  data          deflate-raw uint8 (optical) or JPEG bytes (IR)
 *
 * Encoding: optical bands (< 1000 nm) → lossless deflate-raw.
 *           IR bands (≥ 1000 nm) → JPEG quality 80 (spatially smooth, artifacts invisible).
 */

const MAGIC          = 'SPACK001'
const IR_THRESHOLD   = 1000   // nm — bands at or above this get JPEG encoding
const JPEG_QUALITY   = 0.80

// Public endpoints are hardcoded (not secrets); token is secret and must be set via env var.
// Override any of these with VITE_* env vars in the Amplify Console if needed.
const CACHE_CDN    = import.meta.env.VITE_CACHE_CDN    || 'https://d28ngel0iettnn.cloudfront.net'
const CACHE_UPLOAD = import.meta.env.VITE_CACHE_UPLOAD || 'https://pwqcba7trvzcposz7gea5hncy40oflzd.lambda-url.us-east-1.on.aws/'
const UPLOAD_TOKEN = import.meta.env.VITE_UPLOAD_TOKEN ?? ''

// ── Cache key ─────────────────────────────────────────────────────────────────

/**
 * Compute the S3 object key for a given (snapped) ra/dec/fov.
 * ra, dec, fov should already be snapped strings (e.g. "83.50", "-05.50", "0.50").
 */
export function cacheKey(raS, decS, fovS) {
  return `sky/ra${raS}_dec${decS}_fov${fovS}.spack`
}

// ── Compression helpers ───────────────────────────────────────────────────────

async function deflateRaw(uint8) {
  const cs = new CompressionStream('deflate-raw')
  const writer = cs.writable.getWriter()
  writer.write(uint8)
  writer.close()
  const chunks = []
  const reader = cs.readable.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.length }
  return out
}

async function inflateRaw(uint8) {
  const ds = new DecompressionStream('deflate-raw')
  const writer = ds.writable.getWriter()
  writer.write(uint8)
  writer.close()
  const chunks = []
  const reader = ds.readable.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.length }
  return out
}

async function jpegEncodeGray(uint8, width, height) {
  const canvas = new OffscreenCanvas(width, height)
  const ctx    = canvas.getContext('2d')
  const idata  = ctx.createImageData(width, height)
  for (let i = 0; i < uint8.length; i++) {
    const v = uint8[i]
    idata.data[i * 4]     = v
    idata.data[i * 4 + 1] = v
    idata.data[i * 4 + 2] = v
    idata.data[i * 4 + 3] = 255
  }
  ctx.putImageData(idata, 0, 0)
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY })
  return new Uint8Array(await blob.arrayBuffer())
}

async function jpegDecodeGray(uint8, width, height) {
  const blob   = new Blob([uint8], { type: 'image/jpeg' })
  const bitmap = await createImageBitmap(blob)
  const canvas = new OffscreenCanvas(width, height)
  const ctx    = canvas.getContext('2d')
  ctx.drawImage(bitmap, 0, 0)
  const idata = ctx.getImageData(0, 0, width, height)
  const gray  = new Uint8Array(width * height)
  for (let i = 0; i < gray.length; i++) gray[i] = idata.data[i * 4]  // R == G == B
  return gray
}

// ── Encode ────────────────────────────────────────────────────────────────────

/**
 * Pack an array of processed band data into a SkyPack ArrayBuffer.
 * @param {Array<{wavelength_nm, gray: Uint8Array, width, height}>} bands
 * @returns {Promise<ArrayBuffer>}
 */
export async function encodeSkyPack(bands) {
  const sorted  = [...bands].sort((a, b) => a.wavelength_nm - b.wavelength_nm)
  const n       = sorted.length
  const { width, height } = sorted[0]
  const hasIR   = sorted.some(b => b.wavelength_nm >= IR_THRESHOLD)

  // Encode all bands concurrently
  const chunks = await Promise.all(sorted.map(b =>
    b.wavelength_nm >= IR_THRESHOLD
      ? jpegEncodeGray(b.gray, b.width, b.height)
      : deflateRaw(b.gray)
  ))

  const headerSize = 8 + 2 + 2 + 2 + 2 + n * 4
  const bodySize   = chunks.reduce((s, c) => s + 4 + c.length, 0)
  const buf = new ArrayBuffer(headerSize + bodySize)
  const dv  = new DataView(buf)
  const u8  = new Uint8Array(buf)

  let off = 0
  for (let i = 0; i < 8; i++) u8[off++] = MAGIC.charCodeAt(i)
  dv.setUint16(off, n, true);           off += 2
  dv.setUint16(off, width, true);       off += 2
  dv.setUint16(off, height, true);      off += 2
  dv.setUint16(off, hasIR ? 1 : 0, true); off += 2
  for (const b of sorted) { dv.setFloat32(off, b.wavelength_nm, true); off += 4 }
  for (const chunk of chunks) {
    dv.setUint32(off, chunk.length, true); off += 4
    u8.set(chunk, off); off += chunk.length
  }
  return buf
}

// ── Decode ────────────────────────────────────────────────────────────────────

/**
 * Unpack a SkyPack ArrayBuffer into per-band grayscale arrays.
 * @param {ArrayBuffer} buffer
 * @returns {Promise<Array<{wavelength_nm, gray: Uint8Array, width, height}>>}
 */
export async function decodeSkyPack(buffer) {
  const dv = new DataView(buffer)
  const u8 = new Uint8Array(buffer)

  const magic = String.fromCharCode(...u8.slice(0, 8))
  if (magic !== MAGIC) throw new Error('Not a SkyPack file')

  let off = 8
  const n      = dv.getUint16(off, true); off += 2
  const width  = dv.getUint16(off, true); off += 2
  const height = dv.getUint16(off, true); off += 2
  const flags  = dv.getUint16(off, true); off += 2
  const hasIR  = (flags & 1) !== 0

  const wavelengths = []
  for (let i = 0; i < n; i++) { wavelengths.push(dv.getFloat32(off, true)); off += 4 }

  // Pre-slice all chunks sequentially (offsets must be computed in order)
  const slices = wavelengths.map(wl => {
    const len   = dv.getUint32(off, true); off += 4
    const data  = u8.slice(off, off + len); off += len
    return { wl, data }
  })

  // Decode concurrently
  return Promise.all(slices.map(async ({ wl, data }) => {
    const gray = (hasIR && wl >= IR_THRESHOLD)
      ? await jpegDecodeGray(data, width, height)
      : await inflateRaw(data)
    return { wavelength_nm: wl, gray, width, height }
  }))
}

// ── Cache I/O ─────────────────────────────────────────────────────────────────

/**
 * Check the CloudFront CDN cache for a sky patch.
 * Returns decoded bands on hit, null on miss or if caching is unconfigured.
 */
export async function checkCache(raS, decS, fovS) {
  if (!CACHE_CDN) return null
  const key = cacheKey(raS, decS, fovS)
  try {
    const res = await fetch(`${CACHE_CDN}/${key}`, { method: 'GET' })
    if (!res.ok) return null   // 403/404 = cache miss
    return decodeSkyPack(await res.arrayBuffer())
  } catch {
    return null   // network error → treat as miss, fall back to hips2fits
  }
}

/**
 * Encode loaded band data as SkyPack and upload to the Lambda cache endpoint.
 * Fire-and-forget — errors are swallowed so they never block the UI.
 */
export async function buildAndUploadSkyPack(bands, raS, decS, fovS) {
  if (!CACHE_UPLOAD || !UPLOAD_TOKEN) return
  const key = cacheKey(raS, decS, fovS)
  const buf = await encodeSkyPack(bands)
  await fetch(`${CACHE_UPLOAD}?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Upload-Token': UPLOAD_TOKEN,
    },
    body: buf,
  })
}
