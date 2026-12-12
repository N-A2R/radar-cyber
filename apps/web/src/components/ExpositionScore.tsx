export type BandeExposition = "non-scoree" | "basse" | "moyenne" | "haute";

// Bornes prises sur la distribution réelle des orgs scorées au 2026-12-12
// (min 0.9172, médiane 0.9299, max 1.0) : elles séparent des rangs dans cette
// population, elles ne sont pas une probabilité de compromission.
export function bandeExposition(score: number | null | undefined): BandeExposition {
	if (score == null) return "non-scoree";
	if (score < 0.93) return "basse";
	if (score < 0.97) return "moyenne";
	return "haute";
}

export function libelleExposition(score: number | null | undefined): string {
	return score == null ? "non scorée" : `${Math.round(score * 100)}/100`;
}

export default function ExpositionScore({ score }: { score?: number | null }) {
	return (
		<span
			className="exposition-score"
			data-band={bandeExposition(score)}
			title="score d'exposition cyber mesuré (0–100) ; non scorée si absent"
		>
			{libelleExposition(score)}
		</span>
	);
}
