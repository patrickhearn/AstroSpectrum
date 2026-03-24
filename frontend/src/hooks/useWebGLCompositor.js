/**
 * WebGL 2 compositor for multi-band spectral blending.
 *
 * Holds up to MAX_BANDS grayscale textures (one per wavelength band).
 * A GLSL fragment shader runs the same 50-slice spectral interpolation
 * that was previously done server-side in Python, on the GPU at ~0ms.
 *
 * API returned by the hook:
 *   updateBandTexture(bandId, wavelengthNm, uint8Array, width, height)
 *   setWavelengthRange(wlMin, wlMax)
 *   clearBands()
 */

import { useEffect, useRef, useCallback, useMemo } from 'react'

const MAX_BANDS = 9
const MAX_MAP   = 8   // max piecewise colour-mapping control points
const N_SYNTH = 50

// ── Vertex shader ──────────────────────────────────────────────────────────────
const VERT_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 1.0 - (a_pos.y * 0.5 + 0.5));
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`

// ── Fragment shader ────────────────────────────────────────────────────────────
const FRAG_SRC = `#version 300 es
precision highp float;

uniform sampler2D u_bands[${MAX_BANDS}];
uniform float u_band_wl[${MAX_BANDS}];
uniform int   u_n_bands;
uniform float u_synth_min;
uniform float u_synth_max;
// Piecewise linear colour map: u_map_n sorted (src, vis) pairs
uniform float u_map_src[${MAX_MAP}];
uniform float u_map_vis[${MAX_MAP}];
uniform int   u_map_n;

in vec2 v_uv;
out vec4 fragColor;

vec3 wavelengthToRGB(float wl) {
  float r, g, b;
  if      (wl >= 380.0 && wl < 440.0) { r = -(wl-440.0)/60.0;  g = 0.0; b = 1.0; }
  else if (wl >= 440.0 && wl < 490.0) { r = 0.0; g = (wl-440.0)/50.0; b = 1.0; }
  else if (wl >= 490.0 && wl < 510.0) { r = 0.0; g = 1.0; b = -(wl-510.0)/20.0; }
  else if (wl >= 510.0 && wl < 580.0) { r = (wl-510.0)/70.0; g = 1.0; b = 0.0; }
  else if (wl >= 580.0 && wl < 645.0) { r = 1.0; g = -(wl-645.0)/65.0; b = 0.0; }
  else if (wl >= 645.0 && wl <= 780.0){ r = 1.0; g = 0.0; b = 0.0; }
  else { return vec3(0.0); }

  float factor;
  if      (wl < 420.0) factor = 0.3 + 0.7*(wl-380.0)/40.0;
  else if (wl <= 700.0) factor = 1.0;
  else    factor = 0.3 + 0.7*(780.0-wl)/80.0;

  return pow(clamp(vec3(r,g,b)*factor, 0.0, 1.0), vec3(0.8));
}

float sampleBand(int i, vec2 uv) {
  ${Array.from({length: MAX_BANDS}, (_, i) =>
    `if (i == ${i}) return texture(u_bands[${i}], uv).r;`
  ).join(' ')}
  return 0.0;
}

// Piecewise-linear map: source wavelength → visible wavelength (nm)
float mapToVisible(float wl) {
  if (u_map_n <= 0) return 550.0;
  if (wl <= u_map_src[0]) return u_map_vis[0];
  for (int i = 1; i < ${MAX_MAP}; i++) {
    if (i >= u_map_n) break;
    if (wl <= u_map_src[i]) {
      float span = u_map_src[i] - u_map_src[i-1];
      float t = span > 0.0 ? (wl - u_map_src[i-1]) / span : 0.0;
      return mix(u_map_vis[i-1], u_map_vis[i], t);
    }
  }
  return u_map_vis[u_map_n - 1];
}

void main() {
  if (u_n_bands == 0 || u_synth_min >= u_synth_max || u_map_n == 0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec3 rgb = vec3(0.0);
  float synth_range = u_synth_max - u_synth_min;

  for (int k = 0; k < ${N_SYNTH}; k++) {
    float t = float(k) / float(${N_SYNTH} - 1);
    float wl_s = u_synth_min + t * synth_range;

    // Interpolate pixel value between adjacent real bands
    float brightness = sampleBand(0, v_uv);
    for (int i = 1; i < ${MAX_BANDS}; i++) {
      if (i >= u_n_bands) break;
      if (wl_s <= u_band_wl[i]) {
        float span = u_band_wl[i] - u_band_wl[i-1];
        float lerp = span > 0.0 ? (wl_s - u_band_wl[i-1]) / span : 0.0;
        brightness = mix(sampleBand(i-1, v_uv), sampleBand(i, v_uv), lerp);
        break;
      }
      if (i == u_n_bands - 1) brightness = sampleBand(i, v_uv);
    }

    rgb += brightness * wavelengthToRGB(mapToVisible(wl_s));
  }

  fragColor = vec4(pow(clamp(rgb / float(${N_SYNTH}), 0.0, 1.0), vec3(0.45)), 1.0);
}`

function compileShader(gl, type, src) {
  const s = gl.createShader(type)
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const err = gl.getShaderInfoLog(s)
    gl.deleteShader(s)
    throw new Error(`Shader compile error: ${err}`)
  }
  return s
}

export function useWebGLCompositor(canvasRef) {
  const glRef   = useRef(null)
  const progRef = useRef(null)
  const uRef    = useRef({})  // uniform locations
  // Slot data: array of {bandId, wl, texture} sorted by wl when pushed
  const slotsRef = useRef([])
  // Piecewise colour map: [{src, vis}] sorted by src
  const colorMapRef = useRef([{ src: 380, vis: 380 }, { src: 700, vis: 700 }])

  // ── Init GL ──────────────────────────────────────────────────────────────
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true })
    if (!gl) { console.error('WebGL 2 not supported'); return }
    glRef.current = gl

    try {
      const prog = gl.createProgram()
      gl.attachShader(prog, compileShader(gl, gl.VERTEX_SHADER, VERT_SRC))
      gl.attachShader(prog, compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC))
      gl.linkProgram(prog)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS))
        throw new Error(gl.getProgramInfoLog(prog))
      progRef.current = prog
      gl.useProgram(prog)

      // Full-screen quad
      const vbo = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW)
      const posLoc = gl.getAttribLocation(prog, 'a_pos')
      gl.enableVertexAttribArray(posLoc)
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)

      // Uniform locations
      const u = {
        synth_min: gl.getUniformLocation(prog, 'u_synth_min'),
        synth_max: gl.getUniformLocation(prog, 'u_synth_max'),
        n_bands:   gl.getUniformLocation(prog, 'u_n_bands'),
        band_wl:   Array.from({length: MAX_BANDS}, (_, i) => gl.getUniformLocation(prog, `u_band_wl[${i}]`)),
        bands:     Array.from({length: MAX_BANDS}, (_, i) => gl.getUniformLocation(prog, `u_bands[${i}]`)),
        map_src:   Array.from({length: MAX_MAP},   (_, i) => gl.getUniformLocation(prog, `u_map_src[${i}]`)),
        map_vis:   Array.from({length: MAX_MAP},   (_, i) => gl.getUniformLocation(prog, `u_map_vis[${i}]`)),
        map_n:     gl.getUniformLocation(prog, 'u_map_n'),
      }
      uRef.current = u

      // Bind each sampler to its texture unit
      for (let i = 0; i < MAX_BANDS; i++) gl.uniform1i(u.bands[i], i)

      // Allocate MAX_BANDS textures
      slotsRef.current = Array.from({length: MAX_BANDS}, (_, i) => {
        gl.activeTexture(gl.TEXTURE0 + i)
        const tex = gl.createTexture()
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]))
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        return { bandId: null, wl: null, texture: tex, unit: i }
      })

      gl.uniform1i(u.n_bands, 0)
      _draw(gl, prog, u, colorMapRef.current, [])
      console.log('WebGL compositor ready')
    } catch (err) {
      console.error('WebGL init failed:', err)
    }
  }, [canvasRef])

  // ── Upload a grayscale band image ─────────────────────────────────────────
  const updateBandTexture = useCallback((bandId, wavelengthNm, uint8Array, width, height) => {
    const gl = glRef.current
    if (!gl) return

    const slots = slotsRef.current

    // Reuse existing slot for this band, or grab first empty slot
    let slot = slots.find(s => s.bandId === bandId)
              ?? slots.find(s => s.bandId === null)
    if (!slot) { console.warn('No free texture slot'); return }

    slot.bandId = bandId
    slot.wl = wavelengthNm

    gl.activeTexture(gl.TEXTURE0 + slot.unit)
    gl.bindTexture(gl.TEXTURE_2D, slot.texture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, uint8Array)

    const loaded = _sortedLoaded(slots)
    _applyBandUniforms(gl, uRef.current, loaded)
    _draw(gl, progRef.current, uRef.current, colorMapRef.current, loaded)
  }, [])

  // ── Set piecewise colour map (instant, no fetch) ─────────────────────────
  const setColorMap = useCallback((points) => {
    // Ensure sorted by src
    const sorted = [...points].sort((a, b) => a.src - b.src)
    colorMapRef.current = sorted
    const gl = glRef.current
    if (!gl) return
    _draw(gl, progRef.current, uRef.current, sorted, _sortedLoaded(slotsRef.current))
  }, [])

  // ── Convenience: set a simple linear 2-point map (backward compat) ────────
  const setWavelengthRange = useCallback((wlMin, wlMax) => {
    setColorMap([{ src: wlMin, vis: 380 }, { src: wlMax, vis: 700 }])
  }, [setColorMap])

  // ── Clear all bands (new sky region) ─────────────────────────────────────
  const clearBands = useCallback(() => {
    slotsRef.current.forEach(s => { s.bandId = null; s.wl = null })
    const gl = glRef.current
    if (!gl) return
    gl.useProgram(progRef.current)
    gl.uniform1i(uRef.current.n_bands, 0)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }, [])

  return useMemo(
    () => ({ updateBandTexture, setWavelengthRange, setColorMap, clearBands }),
    [updateBandTexture, setWavelengthRange, setColorMap, clearBands]
  )
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function _sortedLoaded(slots) {
  return slots.filter(s => s.bandId !== null).sort((a, b) => a.wl - b.wl)
}

function _applyBandUniforms(gl, u, sortedLoaded) {
  gl.uniform1i(u.n_bands, sortedLoaded.length)
  sortedLoaded.forEach((s, i) => {
    gl.uniform1f(u.band_wl[i], s.wl)
    gl.uniform1i(u.bands[i], s.unit)
  })
}

function _draw(gl, prog, u, colorMap, sortedLoaded) {
  gl.useProgram(prog)

  // Upload piecewise map uniforms
  const n = Math.min(colorMap.length, 8)
  gl.uniform1i(u.map_n, n)
  for (let i = 0; i < n; i++) {
    gl.uniform1f(u.map_src[i], colorMap[i].src)
    gl.uniform1f(u.map_vis[i], colorMap[i].vis)
  }

  // Clamp synth range to intersection of map source range and real data extent
  const mapMin = colorMap[0]?.src ?? 380
  const mapMax = colorMap[n - 1]?.src ?? 700
  if (sortedLoaded.length > 0) {
    const dataMin = sortedLoaded[0].wl
    const dataMax = sortedLoaded[sortedLoaded.length - 1].wl
    gl.uniform1f(u.synth_min, Math.max(mapMin, dataMin))
    gl.uniform1f(u.synth_max, Math.min(mapMax, dataMax))
  } else {
    gl.uniform1f(u.synth_min, mapMin)
    gl.uniform1f(u.synth_max, mapMin)  // synth_min >= synth_max → black
  }

  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
}
