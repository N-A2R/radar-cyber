/**
 * Lanceur de la suite de tests : crée une base `radar_test_<pid>` si un
 * fichier sélectionné touche la base (voir `exigeBase`), fait pointer
 * `DATABASE_URL` dessus, exécute `tsx --test`, puis la détruit. Un lot
 * sans aucun accès base saute la création et les migrations.
 *
 * Usage :
 *   tsx test/run.ts                      # tous les test/*.test.ts
 *   tsx test/run.ts test/http.test.ts    # un seul fichier
 *   tsx test/run.ts --experimental-test-coverage
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDatabase, dropTestDatabase, type TestDb } from "./helpers/testdb.js";

const TEST_DIR = fileURLToPath(new URL("./", import.meta.url));
const LOCAL_TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

async function testFiles(): Promise<string[]> {
	const entries = await readdir(TEST_DIR);
	return entries.filter((f) => f.endsWith(".test.ts")).sort().map((f) => `test/${f}`);
}

// Création de la base + migrations : ~9 s mesurées sur un fichier pur de
// 10 lignes (avant : 10,1 s via ce runner, 0,7 s en `tsx --test` direct).
// On ne la paie que si un fichier sélectionné touche réellement la base :
// fermeture transitive des imports locaux, tout doute (import local
// irrésoluble, lecture impossible) retombe sur « base requise ». Le scan
// s'arrête au premier fichier qui exige la base, donc la suite complète
// ne paie qu'une poignée de lectures avant de créer la base comme avant.
const URL_SANS_BASE = "postgres://radar_test_no_db@127.0.0.1:1/radar_test_no_db";

function resoudreLocal(spec: string, depuis: string): string | null {
	const base = resolve(dirname(depuis), spec);
	const candidats = [base, `${base.replace(/\.js$/, ".ts")}.ts`, base.replace(/\.js$/, ".ts"), join(base, "index.ts")];
	return candidats.find((c) => existsSync(c)) ?? null;
}

async function exigeBase(files: string[]): Promise<boolean> {
	const marques = ["DATABASE_URL", "RADAR_TEST_ADMIN_URL", "createTestDatabase", "helpers/testdb", "helpers/archive-delete"];
	const visite = new Set<string>();
	const file = files.map((f) => {
		const direct = resolve(process.cwd(), f);
		return existsSync(direct) ? direct : join(TEST_DIR, f.replace(/^test\//, ""));
	});
	const queue = [...file];
	while (queue.length > 0) {
		const courant = queue.pop() as string;
		if (visite.has(courant)) continue;
		visite.add(courant);
		if (/[/\\]src[/\\]db\.ts$/.test(courant)) return true;
		let contenu: string;
		try {
			contenu = await readFile(courant, "utf8");
		} catch {
			return true;
		}
		if (marques.some((m) => contenu.includes(m)) || /["']pg["']/.test(contenu)) return true;
		const specs = contenu.matchAll(/(?:from\s+|import\s+|import\(|require\()\s*["']([^"']+)["']/g);
		for (const [, spec] of specs) {
			if (spec === "pg") return true;
			if (!spec.startsWith(".")) continue;
			const cible = resoudreLocal(spec, courant);
			if (!cible) return true;
			queue.push(cible);
		}
	}
	return false;
}

// Un test peut laisser un handle ouvert : le processus ne sort alors jamais et
// le step de CI reste bloqué indéfiniment. Cette borne tue le GROUPE entier,
// puisqu'un SIGKILL au seul wrapper laissait ses enfants utiliser la base.
const GLOBAL_TIMEOUT_MS = 20 * 60 * 1000;

let enfantActif: ChildProcess | null = null;

function tuerGroupe(): void {
	const enfant = enfantActif;
	if (!enfant || enfant.exitCode !== null || enfant.signalCode !== null) return;
	if (process.platform !== "win32" && enfant.pid !== undefined) {
		try {
			process.kill(-enfant.pid, "SIGKILL");
			return;
		} catch (erreur) {
			if ((erreur as NodeJS.ErrnoException).code !== "ESRCH") throw erreur;
		}
	}
	enfant.kill("SIGKILL");
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const child = spawn(cmd, args, { stdio: "inherit", env, detached: process.platform !== "win32" });
	enfantActif = child;
	const garde = setTimeout(() => {
		console.error(`Suite de tests interrompue après ${GLOBAL_TIMEOUT_MS / 60000} min : un handle est resté ouvert.`);
		tuerGroupe();
	}, GLOBAL_TIMEOUT_MS);
	child.on("error", (err) => { clearTimeout(garde); reject(err); });
	child.on("close", (code, signal) => {
		clearTimeout(garde);
		if (enfantActif === child) enfantActif = null;
		resolve(signal ? 1 : (code ?? 1));
	});
	return promise;
}

const argv = process.argv.slice(2);
const flags = argv.filter((a) => a.startsWith("-"));
const explicitFiles = argv.filter((a) => !a.startsWith("-"));

let db: TestDb | null = null;
let dropping = false;

async function cleanup(): Promise<void> {
	if (!db || dropping) return;
	dropping = true;
	tuerGroupe();
	const target = db;
	db = null;
	await dropTestDatabase(target);
}

process.on("SIGINT", () => {
	void cleanup().finally(() => process.exit(130));
});
process.on("SIGTERM", () => {
	void cleanup().finally(() => process.exit(143));
});

let exitCode = 1;
try {
	const files = explicitFiles.length > 0 ? explicitFiles : await testFiles();
	// Sans base : URL injoignable plutôt que l'environnement hérité, pour
	// qu'un fichier mal détecté échoue vite au lieu d'écrire hors test.
	db = (await exigeBase(files)) ? await createTestDatabase() : null;
	const cmd = existsSync(LOCAL_TSX) ? LOCAL_TSX : "tsx";
	exitCode = await run(
		cmd,
		// Pas de `--test-force-exit` : il masquait les connexions/timers non
		// libérés en rendant un verdict vert avant la sortie. La garde ci-dessus
		// tue désormais la suite et renvoie 1 si un handle reste ouvert.
		["--test", "--test-concurrency=1", "--test-timeout=120000", ...flags, ...files],
		// Le scellement est couvert par son propre test avec fournisseur injecté.
		// `NODE_ENV=test` autorise le poivre d'audit factice : hors test, son
		// absence fait échouer le démarrage (SEC-01).
		{ ...process.env, NODE_ENV: "test", DATABASE_URL: db?.url ?? URL_SANS_BASE, RADAR_REVIEW_INDEX_CACHE: "off", RADAR_EXPORT_SCELLEMENT: "0" }
	);
} catch (err) {
	console.error(err);
	exitCode = 1;
} finally {
	await cleanup();
}
process.exit(exitCode);
