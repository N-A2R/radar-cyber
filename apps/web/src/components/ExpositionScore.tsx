export type BandeExposition = "non-scoree" | "basse" | "moyenne" | "haute";

export function bandeExposition(score: number | null | undefined): BandeExposition {
	if (score == null) return "non-scoree";
	if (score < 0.5) return "basse";
	if (score < 0.9) return "moyenne";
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
