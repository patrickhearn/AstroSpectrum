/**
 * Queries the Simbad TAP service (CDS) directly from the browser.
 * CDS TAP supports CORS for public sync queries.
 */

const SIMBAD_TAP = 'https://simbad.cds.unistra.fr/tap/sync'

async function tapQuery(adql) {
  const body = new URLSearchParams({ REQUEST: 'doQuery', LANG: 'ADQL', FORMAT: 'text/csv', QUERY: adql })
  const res = await fetch(SIMBAD_TAP, { method: 'POST', body })
  if (!res.ok) throw new Error(`Simbad TAP HTTP ${res.status}`)
  return res.text()
}

function parseCsv(text) {
  const lines = text.trim().split('\n').filter(l => !l.startsWith('#') && l.trim())
  if (lines.length < 2) return []
  const headers = lines[0].split(',').map(h => h.trim().toLowerCase())
  return lines.slice(1).map(line => {
    // Handle quoted fields (object names can contain commas)
    const vals = []
    let cur = '', inQ = false
    for (const ch of line) {
      if (ch === '"') { inQ = !inQ }
      else if (ch === ',' && !inQ) { vals.push(cur); cur = '' }
      else cur += ch
    }
    vals.push(cur)
    const row = {}
    headers.forEach((h, i) => { row[h] = vals[i]?.trim().replace(/^"|"$/g, '') })
    return row
  })
}

// Non-stellar otype prefixes we want to show as labels
const OBJECT_OTYPES = new Set([
  'G', 'GiG', 'GiC', 'GiP', 'GiR', 'ClG',  // galaxies, galaxy clusters
  'SNR', 'ISM', 'Cld', 'HII', 'MoC', 'SFR', // nebulae, ISM
  'GNe', 'RNe', 'ENe', 'PN',                 // nebulae
  'Cl*', 'GlC', 'OpC',                        // clusters
  'QSO', 'AGN', 'Sy1', 'Sy2',                // AGN
])

function isInteresting(otype) {
  if (!otype) return false
  const t = otype.trim()
  return OBJECT_OTYPES.has(t) || [...OBJECT_OTYPES].some(p => t.startsWith(p))
}

/**
 * Fetch non-stellar objects in a cone of radius fov/2.
 * Returns [{name, ra, dec, otype}].
 */
export async function fetchObjects(ra, dec, fov) {
  const radius = fov / 2
  const adql = `SELECT main_id,ra,dec,otype FROM basic ` +
    `WHERE CONTAINS(POINT('ICRS',ra,dec),CIRCLE('ICRS',${ra},${dec},${radius}))=1 ` +
    `AND otype NOT LIKE '%*%' ORDER BY ra`
  try {
    const text = await tapQuery(adql)
    return parseCsv(text)
      .filter(r => isInteresting(r['otype']))
      .map(r => ({
        name: r['main_id'],
        ra:   parseFloat(r['ra']),
        dec:  parseFloat(r['dec']),
        otype: r['otype'],
      }))
      .filter(o => isFinite(o.ra) && isFinite(o.dec))
  } catch (err) {
    console.warn('fetchObjects failed:', err)
    return []
  }
}

/**
 * Resolve an object name to RA/Dec.
 * Returns {ra, dec, name} or throws if not found.
 */
export async function resolveName(name) {
  // Escape single quotes for ADQL string literal
  const safe = name.replace(/'/g, "''")
  const adql = `SELECT main_id,ra,dec FROM basic WHERE id='${safe}'`
  const text = await tapQuery(adql)
  const rows = parseCsv(text)
  if (!rows.length) throw new Error(`"${name}" not found in Simbad`)
  const r = rows[0]
  const ra  = parseFloat(r['ra'])
  const dec = parseFloat(r['dec'])
  if (!isFinite(ra) || !isFinite(dec)) throw new Error(`No coordinates for "${name}"`)
  return { ra, dec, name: r['main_id'] || name }
}
