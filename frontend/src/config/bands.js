/**
 * Band definitions — client-side replacement for backend/bands_config.py.
 * hipsId maps to CDS HiPS survey identifiers used by the hips2fits service.
 */
export const BANDS = [
  { id: 'galex_fuv', name: 'GALEX FUV',  wavelength_nm: 152,   region: 'Far UV',  hipsId: 'CDS/P/GALEXGR6_7/FUV' },
  { id: 'galex_nuv', name: 'GALEX NUV',  wavelength_nm: 227,   region: 'Near UV', hipsId: 'CDS/P/GALEXGR6_7/NUV' },
  { id: 'dss2_blue', name: 'Optical B',  wavelength_nm: 445,   region: 'Visible', hipsId: 'CDS/P/DSS2/blue'      },
  { id: 'dss2_red',  name: 'Optical R',  wavelength_nm: 658,   region: 'Visible', hipsId: 'CDS/P/DSS2/red'       },
  { id: '2mass_j',   name: 'Near-IR J',  wavelength_nm: 1250,  region: 'Near IR', hipsId: 'CDS/P/2MASS/J'        },
  { id: '2mass_h',   name: 'Near-IR H',  wavelength_nm: 1650,  region: 'Near IR', hipsId: 'CDS/P/2MASS/H'        },
  { id: '2mass_k',   name: 'Near-IR K',  wavelength_nm: 2170,  region: 'Near IR', hipsId: 'CDS/P/2MASS/K'        },
  { id: 'wise_w1',   name: 'Mid-IR W1',  wavelength_nm: 3400,  region: 'Mid IR',  hipsId: 'CDS/P/allWISE/W1'     },
  { id: 'wise_w3',   name: 'Mid-IR W3',  wavelength_nm: 12000, region: 'Mid IR',  hipsId: 'CDS/P/allWISE/W3'     },
].map(b => ({ ...b, available: true }))
