/**
 * Fetches nearby stars directly from the Gaia TAP service (ESA).
 * Falls back to VizieR TAP (CDS) which mirrors Gaia DR3.
 *
 * Both services support CORS for public sync queries.
 */

const GAIA_TAP    = 'https://gea.esac.esa.int/tap-server/tap/sync'
const VIZIER_TAP  = 'https://vizier.cds.unistra.fr/TAPVizieR/tap/sync'

function adqlGaia(ra, dec, radius) {
  return `SELECT ra,dec,parallax,parallax_over_error,phot_g_mean_mag ` +
    `FROM gaiadr3.gaia_source ` +
    `WHERE CONTAINS(POINT('ICRS',ra,dec),CIRCLE('ICRS',${ra},${dec},${radius}))=1 ` +
    `AND phot_g_mean_mag<=14 AND parallax_over_error>=3 AND parallax>0`
}

function adqlVizier(ra, dec, radius) {
  return `SELECT RAJ2000,DEJ2000,Plx,e_Plx,Gmag ` +
    `FROM "I/355/gaiadr3" ` +
    `WHERE CONTAINS(POINT('ICRS',RAJ2000,DEJ2000),CIRCLE('ICRS',${ra},${dec},${radius}))=1 ` +
    `AND Gmag<=14 AND Plx/e_Plx>=3 AND Plx>0`
}

function parseCsv(text) {
  const lines = text.trim().split('\n').filter(l => !l.startsWith('#') && l.trim())
  if (lines.length < 2) return []
  const headers = lines[0].split(',').map(h => h.trim().toLowerCase())
  return lines.slice(1).map(line => {
    const vals = line.split(',')
    const row = {}
    headers.forEach((h, i) => { row[h] = vals[i]?.trim() })
    return row
  })
}

function rowToStar(row, isVizier = false) {
  const ra  = parseFloat(isVizier ? row['raj2000'] : row['ra'])
  const dec = parseFloat(isVizier ? row['dej2000'] : row['dec'])
  const plx = parseFloat(isVizier ? row['plx'] : row['parallax'])
  const mag = parseFloat(isVizier ? row['gmag']   : row['phot_g_mean_mag'])
  if (!isFinite(ra) || !isFinite(dec) || !isFinite(plx) || plx <= 0) return null
  return { ra, dec, dist_pc: Math.round(1000 / plx), mag: isFinite(mag) ? mag : 12 }
}

async function queryTap(endpoint, adql, isVizier) {
  const body = new URLSearchParams({ REQUEST: 'doQuery', LANG: 'ADQL', FORMAT: 'text/csv', QUERY: adql })
  const res = await fetch(endpoint, { method: 'POST', body })
  if (!res.ok) throw new Error(`TAP HTTP ${res.status}`)
  const text = await res.text()
  return parseCsv(text).map(r => rowToStar(r, isVizier)).filter(Boolean)
}

/**
 * Fetch stars in a cone of radius fov/2 around (ra, dec).
 * Returns [{ra, dec, dist_pc, mag}].
 */
export async function fetchStars(ra, dec, fov) {
  const radius = fov / 2
  try {
    return await queryTap(GAIA_TAP, adqlGaia(ra, dec, radius), false)
  } catch {
    // ESA TAP unreachable → try VizieR mirror
    return await queryTap(VIZIER_TAP, adqlVizier(ra, dec, radius), true)
  }
}
