/**
 * Displays the rendered sky image returned by the API.
 */

import React from 'react'

export default function SkyViewer({ imageUrl, loading, error, wlMin, wlMax }) {
  function formatWl(nm) {
    if (nm >= 1000) return `${(nm / 1000).toFixed(2)} μm`
    return `${nm} nm`
  }

  return (
    <div style={{
      position: 'relative',
      width: '100%',
      maxWidth: 600,
      margin: '0 auto',
      aspectRatio: '1',
      background: '#050508',
      borderRadius: 8,
      overflow: 'hidden',
      border: '1px solid #1e1e2e',
    }}>
      {imageUrl && (
        <img
          src={imageUrl}
          alt="Orion Nebula"
          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
        />
      )}

      {loading && (
        <div style={{
          position: 'absolute', inset: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(5,5,8,0.6)',
        }}>
          <div style={{
            width: 40, height: 40,
            border: '3px solid #1e1e2e',
            borderTop: '3px solid #a0c4ff',
            borderRadius: '50%',
            animation: 'spin 0.8s linear infinite',
          }} />
        </div>
      )}

      {error && (
        <div style={{
          position: 'absolute', inset: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: '#ff6b6b', fontSize: 14, padding: 24, textAlign: 'center',
        }}>
          {error}
        </div>
      )}

      {/* wavelength range badge */}
      {wlMin && wlMax && (
        <div style={{
          position: 'absolute', bottom: 10, right: 10,
          background: 'rgba(0,0,0,0.7)',
          color: '#a0c4ff',
          fontSize: 11,
          padding: '4px 8px',
          borderRadius: 4,
          fontFamily: 'monospace',
        }}>
          {formatWl(wlMin)} – {formatWl(wlMax)} → visible
        </div>
      )}

      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
      `}</style>
    </div>
  )
}
