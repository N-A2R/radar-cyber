/**
 * Régression : la deadline du client de décision doit borner aussi la
 * lecture du corps (`res.json()`), pas seulement les headers du transport.
 * Aucun appel réseau : le transport est injecté, le temps est mocké.
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
	askDecision,
	configureDecisionClient,
	decisionApiKey,
	resetDecisionClient,
} from "../src/detect/decision.js";

function hangingBodyResponse(): Response {
	// Le corps ne se résout jamais, même si le signal d'abort est émis.
	const { promise } = Promise.withResolvers<never>();
	return {
		ok: true,
		status: 200,
		json: () => promise,
		text: async () => "",
	} as unknown as Response;
}

function okResponse(payload: unknown): Response {
	return {
		ok: true,
		status: 200,
		json: async () => payload,
		text: async () => "",
	} as unknown as Response;
}

test("deadline : un corps qui ne se résout jamais passe à la clé suivante", { timeout: 15_000 }, async () => {
	// La deadline (4 s) de decision.ts passe en temps mocké : aucun attente réelle.
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const keys = ["key-hanging-body", "key-healthy-abcdef"];
		const seen: string[] = [];
		configureDecisionClient({
			keys,
			fetch: async (_url, init) => {
				const auth = String((init?.headers as Record<string, string>).Authorization).replace("Bearer ", "");
				seen.push(auth);
				return auth === keys[0]
					? hangingBodyResponse()
					: okResponse({ answers: { scope: { choice: "REGIONAL", confidence: 0.95 } } });
			},
		});

		const pending = askDecision({ message: "test" }, {});
		mock.timers.tick(4_000);
		const payload = await pending;

		assert.deepEqual(
			payload,
			{ answers: { scope: { choice: "REGIONAL", confidence: 0.95 } } },
			"la clé saine répond après l'abandon de la première",
		);
		assert.deepEqual(seen, keys, "les deux clés sont essayées dans l'ordre");
		assert.equal(decisionApiKey(), keys[1], "seule la clé ayant répondu devient preferred");
	} finally {
		mock.timers.reset();
		resetDecisionClient();
	}
});
