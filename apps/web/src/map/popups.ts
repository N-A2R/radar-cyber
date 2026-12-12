import { FAMILY_HEX, familyHexFallback } from './arcs.js'
import { FAMILY_LABELS, ORG_KIND_LABELS } from './libelles'

const POPUP_STYLE_ID = 'radar-map-popup-style'
const POPUP_STYLE = `
.radar-popup .maplibregl-popup-content {
  background: var(--surface-3);
  color: var(--text);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-4);
  box-shadow: var(--shadow-popup);
  padding: var(--space-2) var(--space-3) var(--space-3);
  font: inherit;
  font-size: var(--text-xs);
  line-height: var(--line-snug);
  max-width: 320px;
}
.radar-popup .maplibregl-popup-tip {
  border-top-color: var(--surface-3);
  border-bottom-color: var(--surface-3);
  border-left-color: var(--surface-3);
  border-right-color: var(--surface-3);
}
.radar-popup .maplibregl-popup-close-button {
  color: var(--muted);
  font-size: var(--text-md);
  line-height: 1;
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-2);
}
.radar-popup .maplibregl-popup-close-button:hover { color: var(--text); background: var(--surface-2); }
.radar-popup-body { display: flex; flex-direction: column; gap: var(--space-2); }
.radar-popup-head { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.radar-popup-chip {
  color: var(--accent-ink);
  font-size: var(--text-micro);
  font-weight: var(--font-weight-semibold);
  letter-spacing: 0.01em;
  padding: 1px var(--space-2);
  border-radius: var(--radius-full);
  text-transform: lowercase;
}
.radar-popup-sev { color: var(--muted); font-size: var(--text-micro); font-variant-numeric: tabular-nums; }
.radar-popup-title { font-size: var(--text-sm); font-weight: var(--font-weight-semibold); line-height: var(--line-snug); }
.radar-popup-meta { display: flex; flex-direction: column; gap: 1px; color: var(--muted); font-size: var(--text-micro); }
.radar-popup-summary { margin: 0; color: var(--muted); font-size: var(--text-xs); }
.radar-popup-link { color: var(--accent); font-size: var(--text-xs); text-decoration: none; }
.radar-popup-link:hover { text-decoration: underline; }
.radar-popup-fams { display: flex; flex-direction: column; gap: var(--space-1); }
.radar-popup-fam { display: flex; align-items: center; gap: var(--space-2); color: var(--muted); font-size: var(--text-micro); }
.radar-popup-fam .dot { width: 8px; height: 8px; border-radius: var(--radius-full); flex: none; }
.radar-popup-hint { color: var(--faint); font-size: var(--text-micro); }
`

export function ensurePopupStyles(): void {
  if (document.getElementById(POPUP_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = POPUP_STYLE_ID
  style.textContent = POPUP_STYLE
  document.head.appendChild(style)
}

export function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag)
  node.className = className
  if (text != null) node.textContent = text
  return node
}

function formatDate(value: unknown): string {
  if (typeof value !== 'string' || value === '') return 'inconnue'
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? 'inconnue' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' })
}

function familyChip(family: unknown): HTMLElement {
  const key = typeof family === 'string' ? family : ''
  const chip = el('span', 'radar-popup-chip', FAMILY_LABELS[key] ?? key)
  chip.style.background = FAMILY_HEX[key] ?? familyHexFallback()
  return chip
}

export function eventPopupContent(p: FeatureProperties): HTMLElement {
  const root = el('div', 'radar-popup-body')
  const head = el('div', 'radar-popup-head')
  head.appendChild(familyChip(p.family))
  head.appendChild(el('span', 'radar-popup-sev', `Sévérité ${p.severity ?? '—'}/5`))
  root.appendChild(head)
  root.appendChild(el('div', 'radar-popup-title', String(p.title ?? 'Événement')))
  const meta = el('div', 'radar-popup-meta')
  meta.appendChild(el('span', '', `Source : ${p.sourceId ?? 'inconnue'}`))
  meta.appendChild(el('span', '', `Date : ${formatDate(p.observedAt)}`))
  root.appendChild(meta)
  if (typeof p.summary === 'string' && p.summary !== '') {
    root.appendChild(el('p', 'radar-popup-summary', p.summary))
  }
  if (typeof p.sourceUrl === 'string' && p.sourceUrl !== '') {
    const link = document.createElement('a')
    link.className = 'radar-popup-link'
    link.href = p.sourceUrl
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = 'Ouvrir la source ↗'
    root.appendChild(link)
  }
  return root
}

export function cellPopupContent(p: FeatureProperties): HTMLElement {
  const root = el('div', 'radar-popup-body')
  const head = el('div', 'radar-popup-head')
  head.appendChild(familyChip(p.family))
  head.appendChild(el('span', 'radar-popup-sev', `Sévérité max ${p.severity ?? '—'}/5`))
  root.appendChild(head)
  root.appendChild(el('div', 'radar-popup-title', `${p.count ?? 0} événements agrégés`))
  const fams = Array.isArray(p.families) ? p.families : []
  if (fams.length > 0) {
    const list = el('div', 'radar-popup-fams')
    for (const entry of fams) {
      if (!Array.isArray(entry)) continue
      const key = String(entry[0])
      const row = el('span', 'radar-popup-fam')
      const dot = el('span', 'dot')
      dot.style.background = FAMILY_HEX[key] ?? familyHexFallback()
      row.appendChild(dot)
      row.appendChild(el('span', '', `${FAMILY_LABELS[key] ?? key} · ${entry[1]}`))
      list.appendChild(row)
    }
    root.appendChild(list)
  }
  root.appendChild(el('div', 'radar-popup-hint', 'Zoomez pour détailler'))
  return root
}

export interface FeatureProperties {
  kind?: string;
  id?: string | number;
  family?: string;
  severity?: number;
  title?: string;
  sourceId?: string;
  observedAt?: string | null;
  summary?: string | null;
  sourceUrl?: string | null;
  count?: number;
  families?: Array<[string, number]>;
  name?: string;
  city?: string | null;
}

// Les fonctions de popup acceptent FeatureProperties (champs optionnels,
// accessibles en toute sécurité avec ?? et typeof).

export function orgPopupContent(p: FeatureProperties): HTMLElement {
  const root = el('div', 'radar-popup-body')
  root.appendChild(el('div', 'radar-popup-title', String(p.name ?? 'Organisation')))
  const meta = el('div', 'radar-popup-meta')
  const kind = typeof p.kind === 'string' ? ORG_KIND_LABELS[p.kind] ?? p.kind : '—'
  meta.appendChild(el('span', '', `Type : ${kind}`))
  if (p.city) meta.appendChild(el('span', '', `Ville : ${p.city}`))
  root.appendChild(meta)
  return root
}
