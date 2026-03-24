# Astro Spectrum — Architecture

## What it is

A multi-wavelength astronomical sky viewer. You pick any point in the sky, it fetches real observational data across 9 wavelength bands (UV → mid-infrared), blends them on the GPU in real time, and lets you drag a slider to remap the spectral range to visible colour. Pan, zoom, see named objects and Gaia stars with distance-based parallax depth.

---

## High-level overview

```
┌─────────────────────────────────────────────────────────────┐
│                        Browser                              │
│                                                             │
│  React UI  ──►  WebGL compositor  ──►  Canvas               │
│     │                  ▲                                     │
│     │           Uint8 grayscale                             │
│     │           per band (512×512)                          │
│     ▼                  │                                    │
│  Services              │                                    │
│  ├─ fitsService ───────┘   fetches FITS, parses, normalises │
│  ├─ skypackService ─────── CDN cache check / upload         │
│  ├─ gaiaService ────────── star positions + distances       │
│  └─ simbadService ─────── named deep-sky objects            │
└────────────┬──────────────────┬────────────────────────────-┘
             │                  │
     cache miss               cache hit
             │                  │
             ▼                  ▼
   ┌──────────────────┐  ┌──────────────────────────────────┐
   │  External APIs   │  │  AWS (our infrastructure)        │
   │  (public CORS)   │  │                                  │
   │                  │  │  CloudFront CDN                  │
   │  CDS hips2fits   │  │  └─► S3 astro-spectrum-cache     │
   │  ESA Gaia TAP    │  │                                  │
   │  CDS SIMBAD TAP  │  │  Lambda (upload handler)         │
   └──────────────────┘  │  └─► writes .spack to S3         │
                         └──────────────────────────────────┘
```

**No traditional backend.** All data fetching runs in the browser directly against public, CORS-enabled astronomical APIs. AWS is used only for our own tile cache layer.

---

## Frontend

### Stack

| Layer | Technology |
|---|---|
| UI framework | React 18 + Vite |
| 2D sky overlay | Canvas 2D API |
| Spectral compositor | WebGL 2 |
| 3D parallax view | Three.js |
| Hosting | AWS Amplify (static) |

### Wavelength bands

Nine surveys spanning UV to mid-IR:

| Band | λ (nm) | Survey (HiPS ID) |
|---|---|---|
| GALEX FUV | 152 | `CDS/P/GALEXGR6_7/FUV` |
| GALEX NUV | 227 | `CDS/P/GALEXGR6_7/NUV` |
| DSS2 Blue | 445 | `CDS/P/DSS2/blue` |
| DSS2 Red | 658 | `CDS/P/DSS2/red` |
| 2MASS J | 1 250 | `CDS/P/2MASS/J` |
| 2MASS H | 1 650 | `CDS/P/2MASS/H` |
| 2MASS K | 2 170 | `CDS/P/2MASS/K` |
| WISE W1 | 3 400 | `CDS/P/allWISE/W1` |
| WISE W3 | 12 000 | `CDS/P/allWISE/W3` |

### Data pipeline (per navigation)

```
1. fitsService.fetchTile()
   └─ GET hips2fits?hips=CDS/P/DSS2/red&ra=...&fov=...&format=fits
      └─ 512×512 FITS file (~1 MB raw, ~300 KB gzip)
         └─ parseFits() → Float32Array
            └─ percentileNorm(2–98%) → Uint8Array (0–255)

2. compositor.updateBandTexture()
   └─ upload Uint8Array to GPU as GL_R8 texture (262 KB VRAM)

3. WebGL fragment shader (runs per frame, ~0 ms)
   ├─ 50 synthetic wavelength slices (u_synth_min → u_synth_max)
   ├─ per-slice: bilinear interpolate between adjacent real bands
   ├─ map interpolated λ → visible colour via CIE curve
   └─ accumulate + gamma correct → RGB pixel
```

DSS Red (658 nm) is fetched first as a preview; the other 8 bands load in parallel behind it.

### Sky overlay (Canvas 2D)

Drawn on a transparent canvas stacked above the WebGL canvas. Layers:

1. RA/Dec coordinate grid (dashed, adaptive step size)
2. Gaia DR3 star field — dot size by magnitude, alpha by brightness
3. SIMBAD named objects — diamond marker + label, colour by object type
4. Centre crosshair

During drag, the overlay switches to **placeholder mode**: dark background, stars 40% larger, radial depth vignette, and per-star parallax offset (`3 / dist_pc` × drag delta pixels) so near stars visibly float in front of far ones.

### WebGL compositor (`useWebGLCompositor.js`)

- Up to 9 grayscale GL_R8 textures (one per band), sorted by wavelength
- Piecewise-linear colour map (up to 8 control points): maps source λ → visible λ
- `setWavelengthRange(min, max)` — simple linear 2-point map
- `setColorMap(points)` — advanced false-colour remapping
- `clearBands()` — clears all textures instantly (called on navigation to prevent old-tile snap-back)

---

## Caching — SkyPack format

### The problem

Nine FITS requests per sky position = ~2.5 MB, 9 round-trips, heavy FITS parsing. Every user fetches the same data cold from CDS servers.

### The solution

After a user visits a position for the first time, the browser packages all loaded bands into a single `.spack` file and uploads it to our S3 cache. Every subsequent visitor — on any device — gets one CDN request (~300–600 KB) instead of nine.

### SkyPack binary format

```
Offset  Size      Field
──────  ────      ─────
0       8 bytes   Magic: "SPACK001"
8       2 bytes   n_bands (uint16 LE)
10      2 bytes   width   (uint16 LE, always 512)
12      2 bytes   height  (uint16 LE, always 512)
14      2 bytes   flags   (bit 0 = IR bands JPEG-encoded)
16      n × 4     wavelengths (float32 LE, ascending)

then for each band:
  4 bytes   chunk_length (uint32 LE)
  [chunk_length bytes] data:
    optical (< 1000 nm) → deflate-raw compressed Uint8
    IR (≥ 1000 nm)      → JPEG quality 80 bytes
```

**Encoding rationale:**
- Optical bands (GALEX, DSS2) use lossless deflate-raw. Astronomical spatial correlation gives 3–8× compression — ~40–100 KB/band.
- IR bands (2MASS, WISE) use JPEG quality 80. These surveys are spatially smooth; JPEG block artifacts are invisible and irrelevant to spectral interpolation. ~20–50 KB/band.
- All compression uses native browser APIs (`CompressionStream`, `OffscreenCanvas`) — no libraries.

**Typical sizes:**

| | Requests | Wire size |
|---|---|---|
| Cold (hips2fits FITS) | 9 | ~2.5 MB |
| Warm (SkyPack CDN) | 1 | ~300–600 KB |

---

## AWS infrastructure

### Overview

```
                    ┌─────────────────────────────────────┐
                    │         astro-spectrum-cache         │
                    │         S3 bucket (private)          │
                    │                                      │
                    │  sky/ra083.50_dec-05.50_fov0.50.spack│
                    │  sky/ra120.00_dec+45.00_fov1.00.spack│
                    │  ...                                 │
                    └────────────┬──────────────┬──────────┘
                                 │ OAC read     │ write
                                 ▼              ▼
                    ┌─────────────────┐  ┌──────────────────┐
                    │   CloudFront    │  │  Lambda function  │
                    │   CDN (global)  │  │  skypack-upload   │
                    │                 │  │                   │
                    │ d28ngel0iettnn  │  │ pwqcba7trvzcposz  │
                    │ .cloudfront.net │  │ .lambda-url.      │
                    │                 │  │  us-east-1.on.aws │
                    └────────────┬────┘  └────────┬─────────┘
                                 │                │
                              GET read         POST write
                                 │                │
                    ─────────────┴────────────────┴──────────
                                      Browser
```

### S3 bucket: `astro-spectrum-cache`

- **Region:** us-east-1
- **Access:** private — no public access, no ACLs
- **Reads:** only via CloudFront (OAC policy)
- **Writes:** only via Lambda (IAM role `skypack-lambda-role`)
- **Cache-Control** on objects: `public, max-age=31536000, immutable` (1 year — sky tiles don't change)
- **Lifecycle:** none — tiles accumulate indefinitely (costs negligible at S3 storage rates)

### CloudFront distribution: `EDKO54CMWB849`

- **Domain:** `d28ngel0iettnn.cloudfront.net`
- **Origin:** S3 bucket via Origin Access Control (OAC `E1V67PFV0NV1TG`)
- **Cache policy:** AWS managed `CachingOptimized` — respects `Cache-Control` from S3
- **Price class:** PriceClass_100 (North America + Europe edge locations)
- **Protocol:** HTTPS only (redirect HTTP)
- **Compression:** Brotli + gzip enabled

> **Why the root URL returns `AccessDenied`**
>
> `https://d28ngel0iettnn.cloudfront.net/` → S3 has no object at key `/` → S3 returns 403 → CloudFront forwards it. This is correct and expected. The CDN only serves specific `.spack` paths, e.g.:
> `https://d28ngel0iettnn.cloudfront.net/sky/ra083.50_dec-05.50_fov0.50.spack`
> Those paths are populated the first time a user visits that sky position. Before any visit, all paths are empty.

### Lambda function: `skypack-upload`

- **Runtime:** Python 3.12, 256 MB, 15 s timeout
- **Trigger:** Function URL (public HTTPS, no auth — protected by `X-Upload-Token` header)
- **URL:** `https://pwqcba7trvzcposz7gea5hncy40oflzd.lambda-url.us-east-1.on.aws/`
- **What it does:**
  1. Validates `X-Upload-Token` header matches `UPLOAD_TOKEN` env var
  2. Validates `?key=sky/...spack` matches expected pattern (prevents path traversal)
  3. Validates magic bytes `SPACK001` (prevents garbage uploads)
  4. Checks if object already exists in S3 (idempotent — skips re-upload)
  5. Writes to S3 with `Cache-Control: immutable`
- **IAM role:** `skypack-lambda-role` — `s3:PutObject`, `s3:GetObject`, `s3:HeadObject` on bucket only

### AWS Amplify

- **Source:** GitHub repo, `master` branch
- **Build:** defined in `amplify.yml` — `npm ci` + `npm run build` in `frontend/`
- **Artifacts:** `frontend/dist/` served as static site
- **Environment variables** (set in Amplify console):

  | Variable | Purpose |
  |---|---|
  | `VITE_CACHE_CDN` | CloudFront domain for cache reads |
  | `VITE_CACHE_UPLOAD` | Lambda Function URL for cache writes |
  | `VITE_UPLOAD_TOKEN` | Shared secret for Lambda auth |

---

## Cache flow (detailed)

### First visitor at a sky position

```
Browser
  │
  ├─1─ checkCache(ra, dec, fov)
  │      GET https://d28ngel0iettnn.cloudfront.net/sky/ra083.50_...spack
  │      CloudFront → S3 → 403 (object doesn't exist yet)
  │      → returns null
  │
  ├─2─ fetchTile(DSS_Red, ...)   ← preview band first
  │      GET hips2fits → parse FITS → Uint8Array
  │      compositor.updateBandTexture() → visible immediately
  │      setLoading(false) ← user sees image
  │
  ├─3─ fetchTile(×8 remaining bands) ← parallel, background
  │      each: GET hips2fits → parse → upload to GPU
  │
  └─4─ buildAndUploadSkyPack(allBands, ...)  ← fire and forget
         encodeSkyPack() → deflate optical, JPEG IR → .spack buffer
         POST https://lambda-url/?key=sky/...spack
         Lambda validates → s3.put_object()
         CloudFront caches it at the edge on next GET
```

### All subsequent visitors

```
Browser
  │
  └─1─ checkCache(ra, dec, fov)
         GET https://d28ngel0iettnn.cloudfront.net/sky/ra083.50_...spack
         CloudFront cache hit (or S3 hit) → 200 OK, ~400 KB
         decodeSkyPack() → inflate + JPEG decode (all bands, parallel)
         compositor.updateBandTexture() × n_bands
         → all bands visible at once, no spinner
```

### Cache key

```
sky/ra{RA}_dec{DEC}_fov{FOV}.spack

RA, DEC, FOV are snapped to 0.05° grid before forming the key,
matching the existing browser-cache snapping used for hips2fits URLs.

Example: sky/ra083.80_dec-05.40_fov0.50.spack
```

---

## External data sources

All calls go directly from the browser. No proxy.

| Service | URL | Used for | CORS |
|---|---|---|---|
| CDS hips2fits | `alasky.cds.unistra.fr/hips-image-services/hips2fits` | 512×512 FITS tiles per band | ✓ |
| ESA Gaia TAP | `gea.esac.esa.int/tap-server/tap/sync` | Star positions, magnitudes, parallax distances | ✓ |
| CDS VizieR TAP | `vizier.cds.unistra.fr/TAPVizieR/tap/sync` | Gaia DR3 fallback | ✓ |
| CDS SIMBAD TAP | `simbad.cds.unistra.fr/tap/sync` | Named object positions, types, name resolution | ✓ |

---

## Local development

```bash
# Frontend only (no backend needed)
cd frontend
npm install
npm run dev          # http://localhost:5173

# Caching disabled locally (VITE_* env vars not set)
# → falls back to fetching directly from hips2fits every time
```

---

## File structure

```
astro-spectrum/
├── amplify.yml                  Amplify build config
├── ARCHITECTURE.md              This document
├── .gitignore
│
├── backend/
│   └── lambda/
│       ├── upload_handler.py    Lambda: validate + write .spack to S3
│       ├── requirements.txt     boto3
│       └── DEPLOY.md            Step-by-step AWS setup guide
│
└── frontend/
    ├── public/
    │   └── sw.js                Service worker: local FITS tile cache
    ├── src/
    │   ├── App.jsx              Root: tile fetching, cache check/upload, layout
    │   ├── config/
    │   │   └── bands.js         9 wavelength band definitions + HiPS IDs
    │   ├── components/
    │   │   ├── SkyMap.jsx       Pan/zoom canvas, drag placeholder, search
    │   │   ├── SkyOverlay.jsx   Canvas 2D: grid, stars, objects, parallax
    │   │   ├── ThreeDView.jsx   Three.js 3D parallax scene
    │   │   ├── WavelengthSlider.jsx
    │   │   └── SpectralMapper.jsx
    │   ├── hooks/
    │   │   └── useWebGLCompositor.js  WebGL 2 + GLSL spectral blending
    │   └── services/
    │       ├── fitsService.js       FITS fetch + parse + normalise
    │       ├── skypackService.js    SkyPack encode/decode, CDN read/write
    │       ├── gaiaService.js       Gaia DR3 TAP queries
    │       └── simbadService.js     SIMBAD TAP queries + name resolution
    └── vite.config.js
```
