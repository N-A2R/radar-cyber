/**
 * Reader for the published organisation risk measurement.
 *
 * The measurement script writes one JSON file; both the API and the report
 * read that file, so the ROC curve, AUC and the model used to score an
 * organisation always come from the same verified run.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { RISK_FEATURE_COUNT } from "./organisation-risk.js";
import type { RiskSignals } from "./organisation-risk.js";

export const RISK_NA_DEPARTMENTS = [
	"16", "17", "19", "23", "24", "33", "40", "47", "64", "79", "86", "87",
] as const;
export const RISK_REFERENCE_DATE = "2026-11-22";

const finiteNumber = z
	.number()
	.refine((value) => Number.isFinite(value), "must be a finite number");
const rate = finiteNumber.min(0).max(1);
const count = z.number().int().nonnegative();

export const PublishedRiskReportSchema = z.object({
	generatedAt: z.string().min(1),
	command: z.string().min(1),
	referenceDate: z.literal(RISK_REFERENCE_DATE),
	definitions: z.record(z.string(), z.string()),
	snapshot: z.record(z.string(), finiteNumber),
	population: z.object({
		totalOrganisations: count,
		incidentOrganisations: count,
	}),
	cohort: z.object({
		total: count,
		positives: count,
		negatives: count,
		folds: z.number().int().positive(),
	}),
	model: z.object({
		weights: z.array(finiteNumber).length(RISK_FEATURE_COUNT),
		intercept: finiteNumber,
		priorLogOdds: finiteNumber,
		meanExponent: finiteNumber,
		referenceExcess: finiteNumber,
	}),
	evaluation: z.object({
		auc: rate,
		rocArea: rate,
		rocPoints: z
			.array(
				z.object({
					threshold: rate.nullable(),
					truePositiveRate: rate,
					falsePositiveRate: rate,
				}),
			)
			.min(1),
		scoreBuckets: z
			.array(
				z
					.object({
						from: finiteNumber.nonnegative(),
						to: finiteNumber.nonnegative(),
						organisations: count,
					})
					.refine((bucket) => bucket.from <= bucket.to, "from must not exceed to"),
			)
			.min(1),
	}),
});

export type PublishedRiskReport = z.infer<typeof PublishedRiskReportSchema>;

export type RiskSignalRow = {
	ambient_events: number | string;
	ambient_sources: number | string;
	max_severity: number | string;
	days_ago: number | string | null;
	has_public_domain: number | string;
	is_services: number | string;
	is_commerce: number | string;
	is_construction: number | string;
	is_sante: number | string;
	is_industrie: number | string;
};

const REPORT_URL = new URL("../../../../bench/results/organisation-risk.json", import.meta.url);

let cachedReport: PublishedRiskReport | null = null;

export function loadRiskReport(): PublishedRiskReport {
	if (cachedReport !== null) return cachedReport;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(REPORT_URL, "utf8")) as unknown;
	} catch (error) {
		throw new Error(
			`invalid published risk report JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const result = PublishedRiskReportSchema.safeParse(parsed);
	if (!result.success) {
		const details = result.error.issues
			.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
			.join("; ");
		throw new Error(`invalid published risk report: ${details}`);
	}
	cachedReport = result.data;
	return cachedReport;
}

function numericField(
	field: string,
	value: number | string,
	options: { integer?: boolean } = {},
): number {
	let numeric: number;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed === "") throw new TypeError(`risk signal ${field}: empty string is not a number`);
		numeric = Number(trimmed);
	} else {
		numeric = value;
	}
	if (!Number.isFinite(numeric)) {
		throw new TypeError(`risk signal ${field}: expected a finite number, got ${String(value)}`);
	}
	if (options.integer && !Number.isInteger(numeric)) {
		throw new TypeError(`risk signal ${field}: expected an integer, got ${numeric}`);
	}
	if (numeric < 0) throw new RangeError(`risk signal ${field}: expected >= 0, got ${numeric}`);
	return numeric;
}

function flagField(field: string, value: number | string): 0 | 1 {
	const numeric = numericField(field, value, { integer: true });
	if (numeric !== 0 && numeric !== 1) {
		throw new RangeError(`risk signal ${field}: expected 0 or 1, got ${numeric}`);
	}
	return numeric;
}

/** Numeric-only public aggregates; no organisation or victim text is read. */
export function riskSignalsFromRow(row: RiskSignalRow): RiskSignals {
	const daysAgo = row.days_ago;
	return {
		ambientEvents: numericField("ambient_events", row.ambient_events, { integer: true }),
		ambientSources: numericField("ambient_sources", row.ambient_sources, { integer: true }),
		maxSeverity: numericField("max_severity", row.max_severity, { integer: true }),
		lastObservedDaysAgo:
			daysAgo === null ||
			daysAgo === undefined ||
			(typeof daysAgo === "string" && daysAgo.trim() === "")
				? null
				: numericField("days_ago", daysAgo),
		hasPublicDomain: flagField("has_public_domain", row.has_public_domain),
		isServices: flagField("is_services", row.is_services),
		isCommerce: flagField("is_commerce", row.is_commerce),
		isConstruction: flagField("is_construction", row.is_construction),
		isSante: flagField("is_sante", row.is_sante),
		isIndustrie: flagField("is_industrie", row.is_industrie),
	};
}
