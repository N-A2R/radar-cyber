import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const SCRIPT = fileURLToPath(new URL("./merge-batch-local.mjs", import.meta.url));

function git(cwd, args, env = process.env) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env });
  assert.equal(r.status, 0, `git ${args.join(" ")}:\n${r.stderr || r.stdout}`);
  return r;
}

function write(cwd, rel, content) {
  mkdirSync(join(cwd, rel, ".."), { recursive: true });
  writeFileSync(join(cwd, rel), content);
}

// Fixture: base `main` + branche `feature` ajoutant feature.txt.
// opts.deps=false -> pas de node_modules committé (installDeps tentera pnpm et échouera sans lockfile).
// opts.affectedSh=true -> scripts/affected-tests.sh présent dès la base.
function fixture({ deps = true, affectedSh = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "merge-batch-fixture-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "t@example.invalid"]);
  git(repo, ["config", "user.name", "t"]);
  // Sans deps committées: une dépendance déclarée sans lockfile fait échouer
  // `pnpm install --frozen-lockfile` (un package.json vide, lui, installerait OK).
  write(repo, "package.json", deps ? "{}\n" : '{"dependencies":{"left-pad":"1.3.0"}}\n');
  if (deps) write(repo, "node_modules/.keep", "");
  if (affectedSh) {
    write(repo, "scripts/affected-tests.sh", '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@" > "$MERGE_BATCH_MARKER"\n');
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "base"]);
  git(repo, ["checkout", "-b", "feature"]);
  write(repo, "feature.txt", "feature\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "feature"]);
  git(repo, ["checkout", "main"]);
  return { root, repo };
}

function runBatch(repo, args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, "--base", "main", "--timeout-ms", "60000", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 120_000,
  });
}

test("affectedProbe .sh: exécuté via bash, pas node", () => {
  const { root, repo } = fixture({ affectedSh: true });
  const marker = join(root, "marker.txt");
  const report = join(root, "report.json");
  const r = runBatch(repo, ["feature", "--report", report], { MERGE_BATCH_MARKER: marker });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const summary = JSON.parse(readFileSync(report, "utf8"));
  const aff = summary.steps[0].validations.find((v) => v.label === "affected-tests");
  assert.match(aff.cmd, /^bash scripts\/affected-tests\.sh /);
  assert.equal(summary.steps[0].status, "OK");
  assert.match(readFileSync(marker, "utf8"), /feature\.txt/);
});

test("finally: un worktree pré-existant n'est pas supprimé, un worktree créé l'est", () => {
  const { root, repo } = fixture();
  // Cas pré-existant: worktree créé à la main, passé via --worktree.
  // `git worktree add` du script échoue dessus -> finally ne doit pas le détruire.
  const pre = join(root, "pre-existing");
  git(repo, ["worktree", "add", "--detach", pre, "main"]);
  writeFileSync(join(pre, "sentinel.txt"), "keep me\n");
  const r1 = runBatch(repo, ["feature", "--worktree", pre]);
  assert.notEqual(r1.status, 0, `${r1.stdout}\n${r1.stderr}`);
  assert.ok(existsSync(join(pre, ".git")), "worktree pré-existant supprimé à tort");
  assert.equal(readFileSync(join(pre, "sentinel.txt"), "utf8"), "keep me\n");

  // Cas créé par le script: supprimé en fin de lot.
  const created = join(root, "created-by-script");
  const report = join(root, "report.json");
  const r2 = runBatch(repo, ["feature", "--worktree", created, "--report", report]);
  assert.equal(r2.status, 0, `${r2.stdout}\n${r2.stderr}`);
  assert.equal(existsSync(join(created, ".git")), false, "worktree créé par le script non nettoyé");
});

test("installDeps en échec: lot abandonné avant commit (aucun rapport de commit)", () => {
  // Pas de node_modules committé et pas de pnpm-lock.yaml: `pnpm install --frozen-lockfile` échoue.
  // Avant correctif, le lot continuait, validations SKIPPED seules -> ok=true -> commit local.
  const { root, repo } = fixture({ deps: false });
  const report = join(root, "report.json");
  const r = runBatch(repo, ["feature", "--report", report]);
  assert.notEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(`${r.stdout}\n${r.stderr}`, /lot abandonné avant validation\/commit\/push/);
  assert.equal(existsSync(report), false, "rapport écrit: le lot a continué jusqu'au commit");
});
