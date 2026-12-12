import assert from "node:assert/strict";
import { after, test } from "node:test";
import { configureDecisionClient, resetDecisionClient } from "../src/detect/decision.js";
import { classifyScope, isConfident } from "../src/detect/scope.js";

function fakeResponse(payload: unknown): Response {
	return {
		ok: true,
		status: 200,
		json: async () => payload,
		text: async () => "",
	} as unknown as Response;
}

const TEXT = "Un rançongiciel frappe un hôpital de la région, enquête en cours";

async function classifyWith(confidence: unknown) {
	configureDecisionClient({
		keys: ["key-scope-confidence"],
		fetch: async () =>
			fakeResponse({
				answers: { scope: { choice: "REGIONAL", confidence, probabilities: { REGIONAL: 0.95 } } },
			}),
	});
	return classifyScope(TEXT);
}

after(() => resetDecisionClient());

test("scope : true/[0.95]/null ne sont pas une confiance exploitable", async () => {
	for (const bad of [true, [0.95], null, "0.95"] as const) {
		const decision = await classifyWith(bad);
		assert.ok(decision, `confidence=${JSON.stringify(bad)} doit produire une décision`);
		assert.equal(decision.confidence, 0, `confidence=${JSON.stringify(bad)} → 0`);
		assert.equal(isConfident(decision), false);
	}
});

test("scope : Infinity/2/NaN/-1 rejetés, 0.95 retenu", async () => {
	for (const bad of [Infinity, 2, NaN, -1] as const) {
		const decision = await classifyWith(bad);
		assert.ok(decision);
		assert.equal(decision.confidence, 0, `confidence=${String(bad)} → 0`);
		assert.equal(isConfident(decision), false);
	}
	const ok = await classifyWith(0.95);
	assert.ok(ok);
	assert.equal(ok.confidence, 0.95);
	assert.equal(isConfident(ok), true);
});
