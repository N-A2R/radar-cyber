/**
 * Presentation helpers for GraphView: visual constants and pure
 * formatting/style functions. Extracted verbatim from GraphView.tsx —
 * no rendering, interaction or API behaviour lives here.
 */
import type { CSSProperties } from 'react';
import { tokenVar } from '@astryxdesign/core/theme';
import { observedTime } from './graphModel';

// ── Visual constants ─────────────────────────────────────────────

export const KIND_ORDER = ['org', 'event', 'source', 'family', 'dept', 'group', 'asset', 'ip'];

/** Types de nœuds : jetons du pont Astryx, une seule palette pour le thème gothic. */
export const KIND_VAR: Record<string, string> = {
  org: '--data-steel',
  event: '--family-phishing',
  source: '--data-green',
  family: '--family-vuln',
  dept: '--family-malware',
  group: '--family-ransomware',
  asset: '--data-green',
  ip: '--data-teal',
};

export const KIND_LABEL: Record<string, string> = {
  org: 'organisation',
  event: 'événement',
  source: 'source',
  family: 'famille',
  dept: 'département',
  group: 'groupe',
  asset: 'actif',
  ip: 'adresse IP',
};

export const FAMILY_VAR: Record<string, string> = {
  ransomware: '--family-ransomware',
  vuln: '--family-vuln',
  phishing: '--family-phishing',
  malware: '--family-malware',
  cert: '--family-cert',
  cert_fr: '--family-cert-fr',
  typosquat: '--family-typosquat',
  reputation: '--family-reputation',
  cti: '--family-cti',
  presse: '--family-presse',
  presse_locale: '--family-presse-locale',
};

/** Repli déterministe : uniquement des jetons, jamais une couleur littérale. */
export const FALLBACK_VARS = [
  '--data-steel', '--family-phishing', '--data-green', '--family-malware',
  '--family-ransomware', '--family-cert-fr', '--family-cert',
];

export const PERIODS: { label: string; days: number | null }[] = [
  { label: 'Tout', days: null },
  { label: '7 jours', days: 7 },
  { label: '30 jours', days: 30 },
  { label: '90 jours', days: 90 },
];

export const BOX_LABEL: CSSProperties = { margin: '10px 0 4px', fontSize: 11, color: 'var(--muted)' };
export const CHIP_WRAP: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 4 };
export const MUTED: CSSProperties = { color: 'var(--faint)', fontSize: 11 };
export const COUNT: CSSProperties = { color: 'var(--faint)', fontSize: 10 };

// ── Helpers ──────────────────────────────────────────────────────

/**
 * Le canvas ne comprend pas `var(...)` : on résout les jetons (y compris les
 * alias qui pointent vers d'autres jetons) depuis la feuille active.
 */
export function resolveColor(name: string): string {
  const reference = tokenVar(name);
  if (typeof window === 'undefined') return reference;
  const styles = window.getComputedStyle(document.documentElement);
  let value = reference;
  for (let depth = 0; depth < 4 && value.includes('var('); depth += 1) {
    value = value.replace(/var\((--[\w-]+)\)/g, (_, token: string) => styles.getPropertyValue(token).trim());
  }
  return value || reference;
}

export function fallbackColor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return resolveColor(FALLBACK_VARS[Math.abs(hash) % FALLBACK_VARS.length]);
}

export function formatDate(value: string | null | undefined): string {
  const time = observedTime(value);
  if (time === null) return '—';
  return new Date(time).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
}

export function severityColor(severity: number): string {
  if (severity >= 4) return 'var(--sev-5)';
  if (severity === 3) return 'var(--sev-3)';
  return 'var(--sev-2)';
}

export function dotStyle(color: string): CSSProperties {
  return { width: 8, height: 8, borderRadius: '50%', background: color, flex: '0 0 auto' };
}

export function chipStyle(active: boolean, color: string): CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    padding: '2px 8px',
    fontSize: 11,
    lineHeight: '18px',
    borderRadius: 999,
    cursor: 'pointer',
    border: `1px solid ${active ? color : 'var(--border)'}`,
    background: active ? 'var(--surface-2)' : 'transparent',
    color: active ? 'var(--text)' : 'var(--muted)',
  };
}

export type DetailRow = { label: string; value: string; color?: string };
