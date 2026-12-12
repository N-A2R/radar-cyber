#!/usr/bin/env node
/**
 * merge-batch-local.mjs — fusion en lot locale de branches PR (skill worktree-pr-batch).
 *
 * Crée UN worktree détaché sur la base (défaut origin/main), squash + committe chaque
 * branche dans l'ordre donné, valide uniquement ce qui a changé après chaque squash,
 * restaure depuis HEAD tout fichier syntaxiquement cassé (JSON invalide, TS/TSX
 * illisible), puis — et seulement alors — un seul push groupé.
 *
 * Sûreté par défaut : --dry-run est le mode par défaut. Aucune écriture distante
 * (pas de push, pas de gh pr merge) tant que --push / --no-dry-run n'est pas explicite.
 * Un push est refusé si une branche est KO/conflit, ou si la base distante a bougé
 * depuis le début du lot (vérification ls-remote juste avant le push).
 *
 * Validation par défaut (configurable) :
 *   1. parsing JSON des .json touchés + parsing TS/TSX via l'API typescript si
 *      disponible (fichiers cassés restaurés depuis HEAD, puis revalidation unique) ;
 *   2. typecheck du package touché : `pnpm -F <nom> typecheck` pour chaque
 *      package.json ancêtre des fichiers touchés ayant un script typecheck ;
 *   3. affected-tests : sonde scripts/affected-tests.{mjs,mts,sh} ou script
 *      package.json "test:affected" / "affected-tests" de la racine, s'ils existent.
 *      Sinon étape marquée SKIPPED (rien d'inventé) — passer --affected-cmd ou
 *      des --cmd sur mesure (+ placeholders ci-dessous) pour brancher la carte
 *      affected-tests livrée par ailleurs.
 *
 * Commandes sur mesure (--cmd répétable, --typecheck-cmd, --affected-cmd) :
 *   gabarits shell exécutés dans le worktree du lot, placeholders remplacés :
 *   {branch} {ref} {base} {files} (espaces, quotés) {packages} (noms, virgule)
 *   {package} (package courant, pour --typecheck-cmd, répété par package touché)
 *   {worktree} {source} (racine du dépôt source)
 *
 * node_modules : le worktree du lot n'a pas d'install pnpm. Un seul
 * `pnpm install --frozen-lockfile` est lancé à sa création (loggé, amorti sur
 * tout le lot) — les liens workspace pointent alors sur la copie du lot.
 * (Un symlink du node_modules racine est refusé par pnpm 12 :
 * ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH.)
 *
 * Usage :
 *   node scripts/merge-batch-local.mjs [--dry-run] <branche>…
 *   node scripts/merge-batch-local.mjs --branches a,b --cmd 'pnpm -F {package} typecheck'
 *   node scripts/merge-batch-local.mjs --file branches.txt --no-default-validate --cmd '…'
 *   node scripts/merge-batch-local.mjs --from-gh [--limit N]   (gh pr list, lecture seule)
 *   node scripts/merge-batch-local.mjs a b --push [--push-ref main] [--keep] [--report out.json]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const T0 = Date.now();
const log = (msg) => {
  const s = ((Date.now() - T0) / 1000).toFixed(1).padStart(6, " ");
  console.log(`[${new Date().toISOString()}] (+${s}s) ${msg}`);
};

function parseArgs(argv) {
  const o = {
    branches: [], dryRun: true, pushRef: null, base: "origin/main", remote: "origin",
    keep: false, worktree: null, cmds: [], typecheckCmd: null, affectedCmd: null,
    noDefaultValidate: false, timeoutMs: 600_000, report: null, limit: 100, fromGh: false,
    file: null, onlyPackages: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`argument sans valeur: ${a}`); return argv[++i]; };
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const val0 = eq > 0 ? a.slice(eq + 1) : null;
    const val = () => val0 ?? next();
    switch (flag) {
      case "--dry-run": o.dryRun = true; break;
      case "--no-dry-run": case "--push": o.dryRun = false; break;
      case "--keep": o.keep = true; break;
      case "--keep-worktree": o.keep = true; break;
      case "--no-default-validate": o.noDefaultValidate = true; break;
      case "--from-gh": o.fromGh = true; break;
      case "--help": case "-h": o.help = true; break;
      case "--branches": o.branches.push(...String(val()).split(",").map((s) => s.trim()).filter(Boolean)); break;
      case "--branch": o.branches.push(String(val())); break;
      case "--file": o.file = String(val()); break;
      case "--base": o.base = String(val()); break;
      case "--remote": o.remote = String(val()); break;
      case "--push-ref": o.pushRef = String(val()); break;
      case "--worktree": o.worktree = String(val()); break;
      case "--cmd": case "--validate-cmd": o.cmds.push(String(val())); break;
      case "--typecheck-cmd": o.typecheckCmd = String(val()); break;
      case "--affected-cmd": o.affectedCmd = String(val()); break;
      case "--packages": o.onlyPackages = String(val()).split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--timeout-ms": o.timeoutMs = Number(val()); break;
      case "--limit": o.limit = Number(val()); break;
      case "--report": o.report = String(val()); break;
      case "--": o.branches.push(...argv.slice(i + 1)); i = argv.length; break;
      default:
        if (a.startsWith("--")) throw new Error(`option inconnue: ${a} (voir --help)`);
        o.branches.push(a);
    }
  }
  o.branches = [...new Set(o.branches)]; // ordre stable, dédupliqué
  return o;
}

const HELP = `merge-batch-local.mjs — squash en lot local, 1 push final (dry-run par défaut)
  branches            positionnelles, ou --branches a,b, ou --file liste.txt, ou --from-gh [--limit N]
  --dry-run           (défaut) aucune écriture distante, rapport par branche
  --push | --no-dry-run  autorise le push unique final (refusé si KO ou base distante bougée)
  --base origin/main  ref de départ du worktree détaché   --push-ref main  ref distante poussée
  --remote origin     distant du push / ls-remote
  --cmd '<shell>'     validation sur mesure, répétable ; gabarits: --typecheck-cmd, --affected-cmd
  --no-default-validate  désactive typecheck+affected par défaut (garde parsing/restauration)
  --packages @radar/api,…  restreint le typecheck par défaut à ces packages
  --keep              garde le worktree du lot à la fin (sinon supprimé ; jamais en cas d'échec --push ?)
  --worktree <path>   chemin du worktree du lot (défaut: tmpdir/merge-batch-XXXX)
  --report <path>     écrit le rapport JSON complet
  --timeout-ms N      timeout par commande de validation (défaut 600000)`;

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 120_000 });
  if (!allowFail && r.status !== 0) {
    throw new Error(`git ${args.join(" ")} a échoué (${r.status}):\n${(r.stderr || r.stdout || "").slice(-2000)}`);
  }
  return r;
}
const out = (r) => (r.stdout || "").trim();

function runShell(cwd, cmd, timeoutMs) {
  const started = Date.now();
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8", timeout: timeoutMs, env: process.env });
  return { status: r.status ?? -1, ms: Date.now() - started, output: `${r.stdout || ""}${r.stderr || ""}`.slice(-6000), error: r.error?.message };
}
const shellQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

function fillTpl(tpl, ctx) {
  return tpl
    .replaceAll("{branch}", shellQuote(ctx.branch))
    .replaceAll("{ref}", shellQuote(ctx.ref))
    .replaceAll("{base}", shellQuote(ctx.base))
    .replaceAll("{worktree}", shellQuote(ctx.worktree))
    .replaceAll("{source}", shellQuote(ctx.source))
    .replaceAll("{files}", ctx.files.map(shellQuote).join(" "))
    .replaceAll("{packages}", ctx.packages.map(shellQuote).join(","))
    .replaceAll("{package}", shellQuote(ctx.package ?? ""));
}

/* ---------- découverte des packages touchés ---------- */
function nearestPackage(worktree, file) {
  let dir = join(worktree, dirname(file));
  const root = resolve(worktree);
  while (resolve(dir).startsWith(root)) {
    const p = join(dir, "package.json");
    if (existsSync(p)) {
      try {
        const j = JSON.parse(readFileSync(p, "utf8"));
        return { dir: dir === worktree ? "." : dir.slice(worktree.length + 1), name: j.name ?? null, hasTypecheck: Boolean(j.scripts?.typecheck), pkg: j };
      } catch { return { dir: ".", name: null, hasTypecheck: false, pkg: null }; }
    }
    if (resolve(dir) === root) break;
    dir = dirname(dir);
  }
  return null;
}

/* ---------- fichiers cassés : JSON invalide / TS-illisible ---------- */
let TS = null;
function loadTs(sourceRoot) {
  for (const base of [join(sourceRoot, "apps/api"), sourceRoot]) {
    try { TS = createRequire(join(base, "package.json"))("typescript"); return TS; } catch { /* suivant */ }
  }
  return null;
}
function brokenFiles(worktree, files) {
  const broken = [];
  for (const f of files) {
    const p = join(worktree, f);
    if (!existsSync(p)) continue;
    if (f.endsWith(".json")) {
      try { JSON.parse(readFileSync(p, "utf8")); } catch { broken.push(f); }
      continue;
    }
    if (/\.tsx$/.test(f) || /\.[mc]?ts$/.test(f)) {
      if (!TS) continue; // pas de typescript résoluble : le typecheck tranchera
      const kind = f.endsWith(".tsx") ? TS.ScriptKind.TSX : f.endsWith(".mts") ? TS.ScriptKind.TS : f.endsWith(".cts") ? TS.ScriptKind.CT : TS.ScriptKind.TS;
      const text = readFileSync(p, "utf8");
      const sf = TS.createSourceFile(p, text, TS.ScriptTarget.Latest, true, kind);
      const diags = sf.parseDiagnostics ?? [];
      if (diags.length) broken.push(f);
    }
  }
  return broken;
}
function restoreFromHead(worktree, files) {
  const restored = [];
  for (const f of files) {
    const inHead = git(worktree, ["cat-file", "-e", `HEAD:${f}`], { allowFail: true }).status === 0;
    if (inHead) {
      git(worktree, ["restore", "--source=HEAD", "--staged", "--worktree", "--", f], { allowFail: true });
    } else {
      git(worktree, ["rm", "-f", "--cached", "--ignore-unmatch", "--", f], { allowFail: true });
      try { unlinkSync(join(worktree, f)); } catch { /* déjà absent */ }
    }
    restored.push(f);
    log(`fichier cassé restauré depuis HEAD: ${f}`);
  }
  return restored;
}

/* ---------- validations ---------- */
function affectedProbe(worktree, sourceRoot) {
  const marker = join(sourceRoot, "apps/api/node_modules/.bin/tsx");
  for (const [file, runner] of [["scripts/affected-tests.mjs", "node"], ["scripts/affected-tests.mts", "tsx"], ["scripts/affected-tests.sh", "bash"]]) {
    if (existsSync(join(worktree, file))) {
      if (runner === "tsx" && existsSync(marker)) return `${shellQuote(marker)} ${file} {files}`;
      return `${runner === "tsx" ? "node" : runner} ${file} {files}`;
    }
  }
  try {
    const rootPkg = JSON.parse(readFileSync(join(worktree, "package.json"), "utf8"));
    for (const name of ["test:affected", "affected-tests"]) {
      if (rootPkg.scripts?.[name]) return `pnpm run ${name} -- {files}`;
    }
  } catch { /* pas de package.json racine lisible */ }
  return null;
}

function validateStep(step, worktree, sourceRoot, opts, ctxBase) {
  const files = step.files;
  const pkgs = [...new Map(files.map((f) => {
    const p = nearestPackage(worktree, f);
    return p?.name ? [p.name, p] : [null, null];
  }).filter(([, p]) => p)).values()];
  step.packages = pkgs.map((p) => p.name);
  const validations = [];
  const run = (label, tpl, extra = {}) => {
    const cmd = fillTpl(tpl, { ...ctxBase, files, packages: pkgs.map((p) => p.name), ...extra });
    log(`validation [${label}] branche=${step.branch} :: ${cmd}`);
    const r = runShell(worktree, cmd, opts.timeoutMs);
    validations.push({ label, cmd, status: r.status === 0 ? "OK" : "KO", exit: r.status, ms: r.ms, tail: r.output.slice(-1500) });
    log(`validation [${label}] branche=${step.branch} -> ${r.status === 0 ? "OK" : "KO"} (${(r.ms / 1000).toFixed(1)}s)`);
    return r.status === 0;
  };

  let ok = true;
  if (!opts.noDefaultValidate) {
    // typecheck du/des package(s) touché(s) seulement
    for (const p of pkgs) {
      if (opts.onlyPackages && !opts.onlyPackages.includes(p.name)) continue;
      if (!p.hasTypecheck) { validations.push({ label: `typecheck:${p.name}`, cmd: null, status: "SKIPPED", detail: "pas de script typecheck" }); continue; }
      const tpl = opts.typecheckCmd ?? "pnpm -F {package} typecheck";
      if (!run(`typecheck:${p.name}`, tpl, { package: p.name })) ok = false;
    }
    if (!pkgs.length) validations.push({ label: "typecheck", cmd: null, status: "SKIPPED", detail: "aucun package.json ancêtre des fichiers touchés" });
    // affected-tests (sondé si non configuré explicitement)
    const affTpl = opts.affectedCmd ?? affectedProbe(worktree, sourceRoot);
    if (affTpl) { if (!run("affected-tests", affTpl)) ok = false; }
    else validations.push({ label: "affected-tests", cmd: null, status: "SKIPPED", detail: "aucun scripts/affected-tests.* ni script test:affected — passer --affected-cmd" });
  }
  for (const [i, cmd] of opts.cmds.entries()) {
    if (!run(`cmd#${i + 1}`, cmd)) ok = false;
  }
  step.validations = validations;
  return ok;
}

function installDeps(worktree, opts) {
  if (existsSync(join(worktree, "node_modules"))) { log("node_modules déjà présent dans le worktree du lot: install sautée"); return true; }
  log("pnpm install --frozen-lockfile (une fois pour tout le lot)…");
  const r = runShell(worktree, "pnpm install --frozen-lockfile", opts.timeoutMs);
  log(`pnpm install -> ${r.status === 0 ? "OK" : "KO"} (${(r.ms / 1000).toFixed(1)}s)`);
  if (r.status !== 0) log(`sortie install (tail):\n${r.output.slice(-1500)}`);
  return r.status === 0;
}

function remoteSha(worktree, remote, ref) {
  const r = git(worktree, ["ls-remote", remote, `refs/heads/${ref}`], { allowFail: true });
  const sha = out(r).split(/\s+/)[0];
  return /^[0-9a-f]{40}$/.test(sha || "") ? sha : null; // null = distant non joignable/configuré
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || (!opts.branches.length && !opts.file && !opts.fromGh)) {
    console.log(HELP); process.exit(opts.help ? 0 : 2);
  }
  if (opts.file) {
    for (const line of readFileSync(opts.file, "utf8").split("\n")) {
      const b = line.split("#")[0].trim();
      if (b) opts.branches.push(b);
    }
    opts.branches = [...new Set(opts.branches)];
  }
  const sourceRoot = out(git(process.cwd(), ["rev-parse", "--show-toplevel"]));
  if (opts.fromGh) {
    const r = git(sourceRoot, ["pr", "list", "--state", "open", "--limit", String(opts.limit), "--json", "headRefName"], { allowFail: true });
    // gh n'est pas un binaire git : passer par spawn direct si `git pr` a échoué
    let list = null;
    if (r.status === 0) { try { list = JSON.parse(out(r)); } catch { list = null; } }
    if (!list) {
      const g = spawnSync("gh", ["pr", "list", "--state", "open", "--limit", String(opts.limit), "--json", "headRefName"], { cwd: sourceRoot, encoding: "utf8" });
      if (g.status !== 0) throw new Error(`gh pr list a échoué: ${(g.stderr || "").slice(-1000)}`);
      list = JSON.parse(g.stdout);
    }
    for (const pr of list) if (pr.headRefName && !opts.branches.includes(pr.headRefName)) opts.branches.push(pr.headRefName);
  }
  if (!opts.branches.length) { console.error("aucune branche fournie"); console.log(HELP); process.exit(2); }

  const baseRef = opts.base;
  const baseShaAtStartTracked = git(sourceRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`], { allowFail: true });
  if (baseShaAtStartTracked.status !== 0) throw new Error(`base introuvable: ${baseRef}`);
  const baseSha = out(baseShaAtStartTracked);
  const pushRefShort = opts.pushRef ?? (baseRef.includes("/") ? baseRef.split("/").pop() : baseRef);
  const remoteBefore = remoteSha(sourceRoot, opts.remote, pushRefShort);
  log(`lot: ${opts.branches.length} branche(s) sur base ${baseRef} (${baseSha.slice(0, 12)}), mode=${opts.dryRun ? "DRY-RUN (aucune écriture distante)" : "PUSH AUTORISÉ"}`);
  log(`distant ${opts.remote}/${pushRefShort} avant lot: ${remoteBefore ? remoteBefore.slice(0, 12) : "non joignable (ls-remote KO)"}`);

  // résolution des refs de branches (origin/<b> préférée)
  const steps = opts.branches.map((branch) => {
    const originRef = `origin/${branch}`;
    const okOrigin = git(sourceRoot, ["rev-parse", "--verify", "--quiet", `${originRef}^{commit}`], { allowFail: true }).status === 0;
    const ref = okOrigin ? originRef : branch;
    const okLocal = okOrigin || git(sourceRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true }).status === 0;
    return { branch, ref, resolvable: okLocal, status: okLocal ? "PENDING" : "KO", detail: okLocal ? "" : `ref introuvable: ni ${originRef} ni ${branch}`, files: [], packages: [], restored: [], validations: [], ms: 0, commits: [] };
  });

  const worktree = opts.worktree ? resolve(opts.worktree) : mkdtempSync(join(tmpdir(), "merge-batch-"));
  if (existsSync(join(worktree, ".git")) && resolve(worktree) !== resolve(worktree)) { /* jamais pris */ }
  let committed = 0;
  let pushed = false;
  let worktreeCreated = false;
  try {
    mkdirSync(dirname(worktree), { recursive: true });
    git(sourceRoot, ["worktree", "add", "--detach", worktree, baseSha]);
    worktreeCreated = true;
    log(`worktree détaché créé: ${worktree} @ ${baseSha.slice(0, 12)}`);
    // Sans deps installées, les validations peuvent n'être que SKIPPED (ok=true)
    // et le lot serait committé/poussé à blanc : abandonner avant tout commit/push.
    if (!installDeps(worktree, opts)) throw new Error("pnpm install --frozen-lockfile en échec — lot abandonné avant validation/commit/push");
    loadTs(sourceRoot);
    if (!TS) log("typescript non résoluble depuis la source: parsing TS/TSX sauté (typecheck tranche)");

    for (const step of steps) {
      const t0 = Date.now();
      if (!step.resolvable) { step.ms = Date.now() - t0; log(`branche ${step.branch}: KO (${step.detail})`); continue; }
      log(`— branche ${step.branch} (ref ${step.ref}) —`);
      const ctxBase = { branch: step.branch, ref: step.ref, base: baseRef, worktree, source: sourceRoot };

      // fichiers que la branche apporterait (pour le rapport / conflits)
      const diffFiles = out(git(worktree, ["diff", "--name-only", `${baseSha}...${step.ref}`], { allowFail: true })).split("\n").filter(Boolean);
      step.files = diffFiles;

      const merge = git(worktree, ["merge", "--squash", step.ref], { allowFail: true });
      const unmerged = out(git(worktree, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true })).split("\n").filter(Boolean);
      if (merge.status !== 0 || unmerged.length) {
        step.status = "KO"; step.detail = `conflit squash${unmerged.length ? `: ${unmerged.join(", ")}` : ""}`;
        step.conflicts = unmerged;
        log(`branche ${step.branch}: KO conflit — ${(merge.stderr || merge.stdout || "").slice(-400).trim()}`);
        git(worktree, ["merge", "--abort"], { allowFail: true });
        if (unmerged.length) { git(worktree, ["reset", "--hard", "HEAD"], { allowFail: true }); git(worktree, ["clean", "-fd", "-e", "node_modules"], { allowFail: true }); }
        step.ms = Date.now() - t0; continue;
      }
      const staged = out(git(worktree, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
      step.files = staged.length ? staged : diffFiles;
      if (!staged.length) { step.status = "EMPTY"; step.detail = "aucun changement après squash (déjà dans la base ?)"; step.ms = Date.now() - t0; log(`branche ${step.branch}: EMPTY`); continue; }

      // 1) restauration des fichiers cassés (JSON/TS) depuis HEAD, avant validation
      let broken = brokenFiles(worktree, staged);
      if (broken.length) step.restored.push(...restoreFromHead(worktree, broken));

      // 2) validation ciblée ; si échec et fichiers cassés détectés -> restore + 1 revalidation
      let ok = validateStep(step, worktree, sourceRoot, opts, ctxBase);
      if (!ok) {
        const nowStaged = out(git(worktree, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
        const broken2 = brokenFiles(worktree, nowStaged).filter((f) => !step.restored.includes(f));
        if (broken2.length) {
          step.restored.push(...restoreFromHead(worktree, broken2));
          ok = validateStep(step, worktree, sourceRoot, opts, ctxBase);
          step.validations.push({ label: "revalidation-apres-restauration", cmd: null, status: ok ? "OK" : "KO" });
        }
      }
      const finalStaged = out(git(worktree, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
      if (!ok) {
        step.status = "KO"; step.detail = "validation en échec (voir validations[].tail) — changements du squash abandonnés, branche non commitée";
        git(worktree, ["reset", "--hard", "HEAD"], { allowFail: true });
        git(worktree, ["clean", "-fd", "-e", "node_modules"], { allowFail: true });
      } else if (!finalStaged.length) {
        step.status = step.restored.length ? "OK" : "EMPTY";
        step.detail = step.restored.length ? `tous les changements restaurés depuis HEAD (${step.restored.join(", ")})` : "vide après restauration";
        git(worktree, ["reset", "--hard", "HEAD"], { allowFail: true });
      } else {
        const msg = `merge-batch: squash ${step.branch}${step.restored.length ? ` (restaurés: ${step.restored.join(", ")})` : ""}`;
        git(worktree, ["commit", "-m", msg]);
        const sha = out(git(worktree, ["rev-parse", "HEAD"]));
        step.commits.push(sha); committed++;
        step.status = "OK";
        step.detail = `commité ${sha.slice(0, 12)} (${finalStaged.length} fichier(s))`;
      }
      step.ms = Date.now() - t0;
      log(`branche ${step.branch}: ${step.status} — ${step.detail} (${(step.ms / 1000).toFixed(1)}s)`);
    }

    const remoteAfterBatch = remoteSha(worktree, opts.remote, pushRefShort);
    const anyKO = steps.some((s) => s.status === "KO");
    const headSha = out(git(worktree, ["rev-parse", "HEAD"]));
    log(`lot terminé: ${committed} commit(s) local(aux), HEAD=${headSha.slice(0, 12)}, KO=${anyKO}`);
    log(`distant ${opts.remote}/${pushRefShort} après lot (avant push): ${remoteAfterBatch ? remoteAfterBatch.slice(0, 12) : "non joignable"} — comparaison avant/après: ${remoteBefore && remoteAfterBatch ? (remoteBefore === remoteAfterBatch ? "identique" : "DIFFÉRENT !") : "impossible (ls-remote indisponible des deux côtés)"}`);

    if (!opts.dryRun) {
      if (anyKO) throw new Error("push refusé: au moins une branche KO/conflit");
      if (!committed) throw new Error("push refusé: aucun commit à pousser");
      if (committed && headSha === baseSha) throw new Error("push refusé: HEAD == base");
      if (remoteBefore && remoteAfterBatch && remoteBefore !== remoteAfterBatch) throw new Error("push refusé: la base distante a bougé pendant le lot");
      if (!remoteBefore) log("attention: ls-remote indisponible — fraîcheur distante non prouvée, push quand même (mode --push explicite)");
      else if (remoteBefore !== baseSha && pushRefShort === (baseRef.split("/").pop())) log("attention: base locale != tête distante au départ (fetch périmé ?) — push HEAD:" + pushRefShort + " en fast-forward forcé par le refus ci-dessus si elle a bougé ensuite");
      log(`push unique: HEAD -> ${opts.remote}/${pushRefShort}`);
      const pushStarted = Date.now();
      const push = git(worktree, ["push", opts.remote, `HEAD:refs/heads/${pushRefShort}`], { allowFail: true });
      if (push.status !== 0) throw new Error(`push échoué: ${(push.stderr || push.stdout || "").slice(-1500)}`);
      pushed = true;
      log(`push terminé en ${((Date.now() - pushStarted) / 1000).toFixed(1)}s`);
    } else {
      log("DRY-RUN: aucun push effectué (le code ne pousse jamais en dry-run ; comparer ls-remote avant/après quand le distant est joignable)");
    }

    const summary = {
      mode: opts.dryRun ? "dry-run" : "push",
      pushed,
      base: baseRef, baseSha,
      remote: opts.remote, pushRef: pushRefShort,
      remoteShaBefore: remoteBefore, remoteShaAfterBatch: remoteAfterBatch,
      remoteShaAfterPush: opts.dryRun ? remoteAfterBatch : remoteSha(worktree, opts.remote, pushRefShort),
      worktree, kept: opts.keep,
      totalMs: Date.now() - T0,
      batchVsQueue: `${steps.filter((s) => s.status === "OK" || s.status === "EMPTY").length}/${steps.length} branches validées en ${((Date.now() - T0) / 1000).toFixed(1)}s localement, 0 CI GitHub rejouée par PR, ${opts.dryRun ? "0 push" : "1 push"}`,
      steps: steps.map((s) => ({ branch: s.branch, status: s.status, detail: s.detail, ms: s.ms, files: s.files, packages: s.packages, restored: s.restored, conflicts: s.conflicts ?? [], commits: s.commits, validations: s.validations })),
    };
    if (opts.report) { writeFileSync(opts.report, JSON.stringify(summary, null, 2)); log(`rapport JSON: ${opts.report}`); }
    console.log("\n=== RAPPORT MERGE-BATCH-LOCAL ===");
    console.log(`mode=${summary.mode} poussé=${pushed} base=${baseSha.slice(0, 12)} distantAvant=${remoteBefore?.slice(0, 12) ?? "non-joignable"} distantAprèsLot=${remoteAfterBatch?.slice(0, 12) ?? "non-joignable"}`);
    for (const s of steps) {
      console.log(`${s.status.padEnd(6)} ${s.branch} (${(s.ms / 1000).toFixed(1)}s) fichiers=${s.files.join(",") || "-"} restaurés=${s.restored.join(",") || "-"} validations=${s.validations.map((v) => `${v.label}:${v.status}`).join(",") || "aucune"} :: ${s.detail}`);
    }
    console.log(`total ${((Date.now() - T0) / 1000).toFixed(1)}s — ${summary.batchVsQueue}`);
    if (!opts.dryRun && pushed) console.log(`push unique effectué: ${opts.remote}/${pushRefShort} -> ${(summary.remoteShaAfterPush ?? "").slice(0, 12)}`);
    process.exitCode = anyKO ? 1 : 0;
  } finally {
    if (!opts.keep && worktreeCreated && existsSync(join(worktree, ".git"))) {
      const r = git(sourceRoot, ["worktree", "remove", "--force", worktree], { allowFail: true });
      if (r.status !== 0) log(`nettoyage worktree échoué (commande: git worktree remove --force ${worktree}): ${(r.stderr || "").slice(-300)}`);
      else log(`worktree du lot supprimé: ${worktree}`);
    } else if (opts.keep) {
      log(`worktree du lot conservé (--keep): ${worktree} — suppression: git worktree remove --force ${worktree} (depuis ${sourceRoot})`);
    } else if (!worktreeCreated) {
      log(`worktree du lot non créé par ce script — conservé tel quel: ${worktree}`);
    }
  }
}

main().catch((e) => { console.error(`ERREUR merge-batch-local: ${e.message}`); process.exit(2); });
