import { FAMILY_HEX as FAMILY_COLORS, familyHexFallback as familyColorFallback } from './arcs.js'
import type { MapEvent, MapOrg } from './Map3D'

/** En deçà, chaque point est dessiné ; au-delà, agrégation par cellule. */
export const MAX_POINTS = 5000
/** Taille cible d'une cellule à l'écran, en pixels. */
const CELL_PX = 16
const MIN_CELL_DEG = 0.0002
/** Rayon (px) d'un point selon sa sévérité (1-5). */
const SEVERITY_RADII: Record<number, number> = { 1: 4, 2: 6, 3: 8, 4: 11, 5: 14 }

/** Taille de cellule (en degrés) pour que la cellule fasse ~`CELL_PX` px à l'équateur. */
export function cellSizeDeg(zoom: number): number {
  const degPerPx = 360 / (256 * Math.pow(2, zoom))
  return Math.max(degPerPx * CELL_PX, MIN_CELL_DEG)
}

function severityRadius(severity: number | undefined): number {
  const raw = typeof severity === 'number' && Number.isFinite(severity) ? severity : 3
  const s = Math.min(5, Math.max(1, Math.round(raw)))
  return SEVERITY_RADII[s]
}

function countRadius(count: number): number {
  if (count <= 2) return 12
  if (count <= 5) return 15
  if (count <= 20) return 20
  if (count <= 100) return 26
  return 34
}

export type OrgCollection = { type: 'FeatureCollection'; features: { type: 'Feature'; geometry: { type: 'Point'; coordinates: [number, number] }; properties: Record<string, unknown> }[] }

export function orgCollection(orgs: MapOrg[]): OrgCollection {
  return {
    type: 'FeatureCollection',
    features: orgs.flatMap((o) => {
      if (o.lat == null || o.lon == null || !Number.isFinite(o.lat) || !Number.isFinite(o.lon)) return []
      return [{
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [o.lon, o.lat] as [number, number] },
        properties: { id: o.id, name: o.name, kind: o.kind, city: o.city },
      }]
    }),
  }
}

type CellAccum = {
  lon: number
  lat: number
  count: number
  families: Map<string, number>
  severity: number
  sample: MapEvent | null
}

function pointFeature(e: MapEvent, stroke: string): Record<string, unknown> {
  return {
    type: 'Feature' as const,
    id: e.id,
    geometry: { type: 'Point' as const, coordinates: [e.lon, e.lat] },
    properties: {
      id: e.id,
      kind: 'point',
      family: e.family,
      color: FAMILY_COLORS[e.family] ?? familyColorFallback(),
      radius: severityRadius(e.severity),
      severity: e.severity ?? 3,
      title: e.title,
      sourceId: e.sourceId ?? null,
      sourceUrl: e.sourceUrl ?? null,
      observedAt: e.observedAt ?? null,
      summary: e.summary ?? null,
      stroke,
    },
  }
}

function cellFeature(key: string, cell: CellAccum, stroke: string): Record<string, unknown> {
  const families = [...cell.families.entries()].sort((a, b) => b[1] - a[1])
  const dominant = families[0]?.[0] ?? 'cti'
  return {
    type: 'Feature' as const,
    id: `cell:${key}`,
    geometry: { type: 'Point' as const, coordinates: [cell.lon / cell.count, cell.lat / cell.count] },
    properties: {
      id: `cell:${key}`,
      kind: 'cell',
      family: dominant,
      color: FAMILY_COLORS[dominant] ?? familyColorFallback(),
      radius: countRadius(cell.count),
      severity: cell.severity,
      count: cell.count,
      families: families.slice(0, 4),
      stroke,
    },
  }
}

/**
 * Construit les entités de la couche `events` : points individuels, ou — au-delà
 * de `MAX_POINTS` — cellules géo agrégées (compteur + famille dominante). Les
 * points isolés dans leur cellule restent des points individuels.
 */
export function buildEventFeatures(events: MapEvent[], cellDeg: number, aggregate: boolean, stroke: string): Record<string, unknown>[] {
  if (!aggregate) {
    return events.flatMap((e) => {
      if (e.lat == null || e.lon == null || !Number.isFinite(e.lat) || !Number.isFinite(e.lon)) return []
      return [pointFeature(e, stroke)]
    })
  }

  const cells = new Map<string, CellAccum>()
  for (const e of events) {
    if (e.lat == null || e.lon == null || !Number.isFinite(e.lat) || !Number.isFinite(e.lon)) continue
    const key = `${Math.floor(e.lon / cellDeg)}:${Math.floor(e.lat / cellDeg)}`
    let cell = cells.get(key)
    if (!cell) {
      cell = { lon: 0, lat: 0, count: 0, families: new Map(), severity: 1, sample: null }
      cells.set(key, cell)
    }
    cell.lon += e.lon
    cell.lat += e.lat
    cell.count += 1
    cell.families.set(e.family, (cell.families.get(e.family) ?? 0) + 1)
    cell.severity = Math.max(cell.severity, e.severity ?? 3)
    if (!cell.sample) cell.sample = e
  }

  return [...cells.entries()].flatMap(([key, cell]) => {
    if (cell.count === 1 && cell.sample) return [pointFeature(cell.sample, stroke)]
    return [cellFeature(key, cell, stroke)]
  })
}
