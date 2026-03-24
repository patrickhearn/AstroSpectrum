/**
 * ThreeDView — Three.js 3D parallax scene.
 *
 * Layers:
 *   1. Background PlaneGeometry textured from the WebGL compositor canvas,
 *      optionally displaced by the spectral-centroid depth map.
 *   2. Gaia star point cloud with per-star depth from parallax distances.
 *
 * Orbit input:
 *   - Mouse / touch drag  →  restricted to ±25° azimuth / ±15° elevation
 *   - Webcam opt-in       →  MediaPipe FaceDetector maps face position to orbit
 *
 * NOTE: This component is NEVER unmounted — App hides it with display:none.
 * That keeps the single Three.js WebGL context alive across 2D/3D toggles.
 * Browsers cap WebGL contexts (~8-16); creating one per toggle exhausts them.
 */

import { useEffect, useRef, useState, useCallback } from 'react'
import * as THREE from 'three'

const CAMERA_RADIUS = 5
const PLANE_SIZE    = 8
const MAX_AZ        = 0.52   // ±30°
const MAX_EL        = 0.35   // ±20°
// Default depth mapping parameters
const DEFAULT_DEPTH = { nearPc: 20, farPc: 3000, scale: 5.0, gamma: 1.0 }

/**
 * Map a star distance to a scene Z value.
 *   nearPc  — distance that maps to +scale (closest to camera)
 *   farPc   — distance that maps to 0 (on the background plane)
 *   scale   — maximum Z displacement (scene units)
 *   gamma   — power curve: <1 spreads near stars out, >1 compresses them
 */
function distToZ(dist_pc, { nearPc, farPc, scale, gamma }) {
  if (!dist_pc || dist_pc <= 0) return 0
  const t = (Math.log10(dist_pc) - Math.log10(nearPc)) /
            (Math.log10(farPc)   - Math.log10(nearPc))
  return scale * (1 - Math.pow(Math.max(0, Math.min(1, t)), gamma))
}

function makeStarSprite() {
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const ctx = c.getContext('2d')
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32)
  g.addColorStop(0,    'rgba(255,255,255,1)')
  g.addColorStop(0.25, 'rgba(220,230,255,0.8)')
  g.addColorStop(0.5,  'rgba(180,200,255,0.3)')
  g.addColorStop(1,    'rgba(0,0,0,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 64, 64)
  return new THREE.CanvasTexture(c)
}

// Accept compositorCanvasRef (a React ref object) so we read .current at
// effect time — avoids stale-closure issues if the canvas mounts after us.
export default function ThreeDView({ compositorCanvasRef, stars, centroidMap, view, visible }) {
  const canvasRef  = useRef(null)
  const threeRef   = useRef({})
  const orbitRef   = useRef({ az: 0, el: 0 })
  const dragRef    = useRef(null)
  const webcamRef  = useRef(null)
  const [webcamOn,   setWebcamOn]   = useState(false)
  const [webcamErr,  setWebcamErr]  = useState(null)
  const [depthParams, setDepthParams] = useState(DEFAULT_DEPTH)

  // ── Init Three.js once on mount ──────────────────────────────────────────
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    // Clear any stale state from Strict Mode's first-pass cleanup
    threeRef.current = {}

    // Use the canvas's declared pixel dimensions, not CSS layout dimensions
    // (clientWidth is 0 before first layout pass)
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
    renderer.setSize(512, 512, false)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))

    const scene  = new THREE.Scene()
    scene.background = new THREE.Color(0x050508)

    const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 200)
    camera.position.set(0, 0, CAMERA_RADIUS)
    camera.lookAt(0, 0, 0)
    scene.add(new THREE.AmbientLight(0xffffff, 1))

    // Background plane — reads compositor canvas via ref so it's always current
    const bgTex  = new THREE.CanvasTexture(document.createElement('canvas'))
    bgTex.colorSpace = THREE.SRGBColorSpace
    const bgGeo  = new THREE.PlaneGeometry(PLANE_SIZE, PLANE_SIZE, 128, 128)
    const bgMat  = new THREE.MeshStandardMaterial({ map: bgTex, displacementScale: 0 })
    const bgMesh = new THREE.Mesh(bgGeo, bgMat)
    scene.add(bgMesh)

    const sprite   = makeStarSprite()
    const starMat  = new THREE.PointsMaterial({
      size: 0.18, map: sprite, alphaTest: 0.01,
      transparent: true, depthWrite: false, vertexColors: true, sizeAttenuation: true,
    })
    const starGeo    = new THREE.BufferGeometry()
    const starPoints = new THREE.Points(starGeo, starMat)
    scene.add(starPoints)

    threeRef.current = { renderer, scene, camera, bgMesh, bgTex, starPoints }

    let animId
    const loop = () => {
      animId = requestAnimationFrame(loop)
      // Pull fresh pixels from the compositor canvas every frame
      const src = compositorCanvasRef?.current
      if (src && src !== bgTex.image) {
        bgTex.image    = src
        bgTex.needsUpdate = true
      } else if (src) {
        bgTex.needsUpdate = true
      }
      renderer.render(scene, camera)
    }
    loop()

    return () => {
      cancelAnimationFrame(animId)
      renderer.dispose()
      bgTex.dispose()
      sprite.dispose()
      threeRef.current = {}
    }
  }, [])  // run once — compositorCanvasRef is a stable ref object

  // ── Stars ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    const { starPoints } = threeRef.current
    if (!starPoints || !stars?.length) return

    const decRad = view.dec * Math.PI / 180
    const scale  = PLANE_SIZE / view.fov
    const pos    = new Float32Array(stars.length * 3)
    const col    = new Float32Array(stars.length * 3)

    stars.forEach((star, i) => {
      pos[i*3]   = (star.ra  - view.ra)  * Math.cos(decRad) * -1 * scale
      pos[i*3+1] = (star.dec - view.dec) * scale
      pos[i*3+2] = distToZ(star.dist_pc, depthParams)
      const b = Math.min(1, Math.max(0.08, Math.pow(2.512, -(star.mag - 6) / 2)))
      col[i*3] = b * 0.88; col[i*3+1] = b * 0.92; col[i*3+2] = b
    })

    starPoints.geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    starPoints.geometry.setAttribute('color',    new THREE.BufferAttribute(col, 3))
    starPoints.geometry.computeBoundingSphere()
  }, [stars, view, depthParams])

  // ── Keep plane Z in sync with scale slider ────────────────────────────────
  // Push the nebula plane behind the star field (stars occupy Z = 0…scale)
  useEffect(() => {
    const { bgMesh } = threeRef.current
    if (!bgMesh) return
    bgMesh.position.z = -depthParams.scale * 0.35
  }, [depthParams.scale])

  // ── Orbit ─────────────────────────────────────────────────────────────────
  const applyOrbit = useCallback(() => {
    const { camera } = threeRef.current
    if (!camera) return
    const { az, el } = orbitRef.current
    camera.position.set(
      CAMERA_RADIUS * Math.sin(az) * Math.cos(el),
      CAMERA_RADIUS * Math.sin(el),
      CAMERA_RADIUS * Math.cos(az) * Math.cos(el),
    )
    camera.lookAt(0, 0, 0)
  }, [])

  const onMouseDown = useCallback((e) => {
    e.preventDefault()
    dragRef.current = { x0: e.clientX, y0: e.clientY, az0: orbitRef.current.az, el0: orbitRef.current.el }
  }, [])

  const onMouseMove = useCallback((e) => {
    if (!dragRef.current || webcamOn) return
    const { x0, y0, az0, el0 } = dragRef.current
    orbitRef.current.az = Math.max(-MAX_AZ, Math.min(MAX_AZ, az0 + (e.clientX - x0) / 250))
    orbitRef.current.el = Math.max(-MAX_EL, Math.min(MAX_EL, el0 - (e.clientY - y0) / 250))
    applyOrbit()
  }, [webcamOn, applyOrbit])

  const onMouseUp = useCallback(() => { dragRef.current = null }, [])

  const onTouchStart = useCallback((e) => {
    const t = e.touches[0]
    dragRef.current = { x0: t.clientX, y0: t.clientY, az0: orbitRef.current.az, el0: orbitRef.current.el }
  }, [])
  const onTouchMove = useCallback((e) => {
    if (!dragRef.current || webcamOn) return
    e.preventDefault()
    const t = e.touches[0]
    orbitRef.current.az = Math.max(-MAX_AZ, Math.min(MAX_AZ, dragRef.current.az0 + (t.clientX - dragRef.current.x0) / 250))
    orbitRef.current.el = Math.max(-MAX_EL, Math.min(MAX_EL, dragRef.current.el0 - (t.clientY - dragRef.current.y0) / 250))
    applyOrbit()
  }, [webcamOn, applyOrbit])

  // ── Webcam ────────────────────────────────────────────────────────────────
  const toggleWebcam = useCallback(async () => {
    if (webcamOn) {
      const { rafId, stream, video, detector } = webcamRef.current || {}
      if (rafId)    cancelAnimationFrame(rafId)
      if (stream)   stream.getTracks().forEach(t => t.stop())
      if (video)    video.remove()
      if (detector) detector.close?.()
      webcamRef.current = null
      orbitRef.current  = { az: 0, el: 0 }
      applyOrbit()
      setWebcamOn(false)
      return
    }
    setWebcamErr(null)
    try {
      // Lazy import — only loaded when user opts in (Vite code-splits this chunk)
      const { FaceDetector, FilesetResolver } = await import('@mediapipe/tasks-vision')
      const vision = await FilesetResolver.forVisionTasks(
        // WASM assets are large; load from CDN rather than bundling
        'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm'
      )
      const detector = await FaceDetector.createFromOptions(vision, {
        baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite' },
        runningMode: 'VIDEO', minDetectionConfidence: 0.5,
      })
      const stream = await navigator.mediaDevices.getUserMedia({ video: true })
      const video  = document.createElement('video')
      video.srcObject = stream; video.autoplay = true
      video.style.cssText = 'position:fixed;opacity:0;pointer-events:none;width:1px;height:1px'
      document.body.appendChild(video)
      await new Promise(r => { video.onloadeddata = r })
      webcamRef.current = { stream, video, detector, rafId: null }
      let lastTime = -1
      const loop = () => {
        webcamRef.current.rafId = requestAnimationFrame(loop)
        if (video.currentTime === lastTime) return
        lastTime = video.currentTime
        const res = detector.detectForVideo(video, performance.now())
        if (res.detections.length > 0) {
          const box = res.detections[0].boundingBox
          orbitRef.current.az = ((box.originX + box.width  / 2) / video.videoWidth  - 0.5) * -2 * MAX_AZ
          orbitRef.current.el = ((box.originY + box.height / 2) / video.videoHeight - 0.5) * -2 * MAX_EL
          applyOrbit()
        }
      }
      loop()
      setWebcamOn(true)
    } catch (err) {
      setWebcamErr(err.message)
    }
  }, [webcamOn, applyOrbit])

  // ── Render ────────────────────────────────────────────────────────────────
  // Never return null — always stay in the DOM to preserve the WebGL context.
  return (
    <div style={{ width: '100%', maxWidth: 600, margin: '0 auto', display: visible ? 'block' : 'none' }}>
      <div
        style={{
          position: 'relative', aspectRatio: '1',
          background: '#050508', borderRadius: 8,
          overflow: 'hidden', border: '1px solid #1e1e2e',
          cursor: dragRef.current ? 'grabbing' : 'grab', touchAction: 'none',
        }}
        onMouseDown={onMouseDown} onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}    onMouseLeave={onMouseUp}
        onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onMouseUp}
      >
        <canvas ref={canvasRef} width={512} height={512}
          style={{ width: '100%', height: '100%', display: 'block' }} />

        <div style={{
          position: 'absolute', top: 8, right: 8, pointerEvents: 'none',
          background: 'rgba(0,0,0,0.6)', borderRadius: 4, padding: '3px 8px',
          fontSize: 11, color: '#666',
        }}>Drag to orbit · ±30°</div>

        <button onClick={toggleWebcam} style={{
          position: 'absolute', bottom: 8, left: 8, padding: '4px 10px', fontSize: 11,
          background: webcamOn ? '#0d200d' : '#0d0d1a',
          border: `1px solid ${webcamOn ? '#4caf50' : '#2a2a4a'}`,
          borderRadius: 4, color: webcamOn ? '#4caf50' : '#666', cursor: 'pointer',
        }}>
          {webcamOn ? '⏹ Webcam on' : '⬤ Webcam parallax'}
        </button>

        {webcamErr && (
          <div style={{
            position: 'absolute', bottom: 36, left: 8, color: '#ff6b6b', fontSize: 11,
            background: 'rgba(0,0,0,0.75)', padding: '3px 8px', borderRadius: 4,
          }}>{webcamErr}</div>
        )}

        {stars?.length > 0 && (
          <div style={{
            position: 'absolute', bottom: 8, right: 8, pointerEvents: 'none',
            background: 'rgba(0,0,0,0.6)', borderRadius: 4, padding: '3px 8px', fontSize: 11, color: '#556',
          }}>
            {stars.length} stars · {stars.filter(s => s.dist_pc).length} with depth
          </div>
        )}
      </div>

      {/* Depth controls */}
      <div style={{ marginTop: 10, display: 'grid', gridTemplateColumns: '90px 1fr 48px', gap: '6px 10px', alignItems: 'center', fontSize: 11, color: '#556' }}>
        <label>Near clip</label>
        <input type="range" min={1} max={3} step={0.01}
          value={Math.log10(depthParams.nearPc)}
          onChange={e => setDepthParams(p => ({ ...p, nearPc: Math.round(Math.pow(10, +e.target.value)) }))}
          style={{ accentColor: '#a0c4ff' }} />
        <span style={{ textAlign: 'right' }}>{depthParams.nearPc} pc</span>

        <label>Far clip</label>
        <input type="range" min={2} max={4.5} step={0.01}
          value={Math.log10(depthParams.farPc)}
          onChange={e => setDepthParams(p => ({ ...p, farPc: Math.round(Math.pow(10, +e.target.value)) }))}
          style={{ accentColor: '#a0c4ff' }} />
        <span style={{ textAlign: 'right' }}>{depthParams.farPc} pc</span>

        <label>Scale</label>
        <input type="range" min={0.1} max={10} step={0.1}
          value={depthParams.scale}
          onChange={e => setDepthParams(p => ({ ...p, scale: +e.target.value }))}
          style={{ accentColor: '#a0c4ff' }} />
        <span style={{ textAlign: 'right' }}>{depthParams.scale.toFixed(1)}</span>

        <label>Gamma</label>
        <input type="range" min={0.2} max={3} step={0.05}
          value={depthParams.gamma}
          onChange={e => setDepthParams(p => ({ ...p, gamma: +e.target.value }))}
          style={{ accentColor: '#a0c4ff' }} />
        <span style={{ textAlign: 'right' }}>{depthParams.gamma.toFixed(2)}</span>
      </div>
    </div>
  )
}
