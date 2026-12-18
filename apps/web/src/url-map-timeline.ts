/** Mois affiché par la timeline de la carte : `all` ou `AAAA-MM`. */
const MOIS = /^(all|\d{4}-(0[1-9]|1[0-2]))$/;

/** Lit le mois de la timeline : invalide ou absent retombe sur toute la période. */
export function parseMapMonth(value: string | null | undefined): string {
  return value !== null && value !== undefined && MOIS.test(value) ? value : "all";
}

/** Sérialise le mois de la timeline : `all` (le défaut) ne va pas dans l'URL. */
export function mapMonthParam(month: string): string | null {
  return month === "all" ? null : month;
}
