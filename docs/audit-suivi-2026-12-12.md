# Audit — suivi des 5 bugs du 2026-12-11 (état lu le 2026-12-12)

Source lue : dépôt parent `/home/jolt/radar-cyber-main`, arbre de travail + index
(`git status`, `git diff HEAD`), pas seulement `HEAD`. Aucun commit de correction
n'est présent dans l'historique lu (`git log --oneline -5` : tête `041a5516`) :
« en cours » = correction présente dans l'arbre/index, non commitée au moment de la lecture.

| # | Bug (audit 2026-12-11) | Statut au 2026-12-12 | Preuve lue (fichier:symbole/lignes) | Vérification restante (parent) |
|---|---|---|---|---|
| 1 | `auth.ts` TOCTOU register l.26-55 : count→requireAuth→count→insert non atomiques, deux registers concurrents créent deux admins | **En cours (indexé)** | `apps/api/src/routes/auth.ts:41` `withTransaction(...)` + `:42` `pg_advisory_xact_lock(hashtext('auth-register-bootstrap'))`, puis count `:43`, rôle forcé `:54`, insert via le client de transaction `:56` ; le pré-handler `:26-31` ne sert que de refus rapide (commentaire `:37-40`). Test ajouté et indexé : `apps/api/test/auth-register-race.test.ts:28` « deux inscriptions simultanées sur base vide : un seul admin ». | Lancer ce test cible seul, puis décider du commit (fichier indexé, non commité). |
| 2 | `server.ts` relance manuelle (`lanceurCollecte`) concurrente du cycle planifié : même source, curseur écrasé ; `guarded` l.310-311 (ancienne numérotation) ne couvrait pas la relance | **En cours (non indexé)** | `apps/api/src/server.ts:146` `guarded(name, fn)` refuse si `fermetureEnCours` (`:147`) ou clé déjà en vol (`:148`, `inFlight` `:144`) ; `:176` `lanceurCollecte` calcule la même clé `collecte:<id>` que le cycle (`:179-185`, acquise l.254), refuse et log si occupée (`:186-189`), puis `void guarded(cle, tache)` (`:197`). Fichier modifié non indexé (`git status` : ` M apps/api/src/server.ts`). | Test ciblé relance-durant-cycle (refus `false`, pas de second passage) ; indexer/committer. |
| 3 | `stream.ts` hijack l.100-153 : erreur DB après `reply.hijack()` laissait la réponse ouverte et le compteur de clients incrémenté | **En cours (indexé)** | `apps/api/src/routes/stream.ts:139` `reply.hijack()` désormais précédé de `auditerFluxSse` sous try/catch avec `cleanup()` (`:133-138`) ; `cleanup` idempotent (`:106-116`) décrémente `clients`/`parCle` et termine `raw` ; le bloc post-hijack est sous try/catch→`cleanup()` (`:140`, `:192-194`), y compris la requête DB de rattrapage (`:146`, `:156`). Test indexé : `apps/api/test/stream-db-error.test.ts:23` « erreur DB après hijack : réponse terminée et compteur libéré ». | Lancer ce test cible seul ; vérifier le compteur après erreur DB simulée. |
| 4 | `quarantine.collector.ts` l.27-98 : un élément empoisonné (date invalide, URL vide…) avortait tout le lot | **En cours (indexé)** | `apps/api/src/collectors/quarantine.collector.ts:11` `toIsoOrNull` (retourne `null`, ne lève jamais, commentaire `:9-10`) ; source A : URL vide ignorée `:51-52`, date présente mais invalide → élément ignoré `:56-59`, puis insert `ON CONFLICT DO NOTHING` `:72-78` et comptage `:79` ; même pattern source B `:106-107`. Fichier indexé (`git status` : `M ` en première colonne). | Test ciblé avec lot mixte valide/invalide (les valides insérés, curseur avancé). |
| 5 | Shutdown : `server.ts` l.600-615 + `db.ts:106-107` — pas de borne sur `closePools()`, ticks pouvant redémarrer pendant l'arrêt | **En cours (non indexé pour server.ts)** | `apps/api/src/server.ts:641` `DELAI_FERMETURE_POOLS_MS` (défaut 10 000, env `RADAR_SHUTDOWN_TIMEOUT_MS`) ; `:649` `arreterProprement(code)` idempotent (`promesseArret`, `:650`), pose `fermetureEnCours` (`:652`), coupe les intervalles (`:653-654`), arrête le live (`:656`), `app.close()` (`:662`), puis `Promise.race([closePools(), borne])` (`:672`) avant `process.exit(code)` (`:678`) ; câblé sur SIGINT/SIGTERM (`:683-688`) et `uncaughtException`/`unhandledRejection` (`:691-700`). `apps/api/src/db.ts:120-121` `closePools()` ferme les deux pools en `Promise.allSettled` (l'audit citait 106-107 : décalage de 14 lignes dû à des listeners `pool.on("error")` ajoutés depuis par un autre chantier, sans rapport avec l'arrêt). | Envoyer SIGTERM à un process de test et observer la sortie bornée + pools fermés ; indexer/committer `server.ts`. |

## Non vérifié (explicitement)

- Aucun test n'a été exécuté pour ce suivi : les statuts ci-dessus reposent sur la
  **lecture du code présent et de `git diff`**, pas sur une exécution verte observée.
- Le comportement réel sous concurrence (bug 1 : verrou advisory effectif en base ;
  bug 2 : refus observable via l'API) n'a pas été exercé.
- Les autres fichiers modifiés de l'arbre parent (web, `serve.mjs`, etc.) sont hors
  périmètre de cet audit et n'ont pas été examinés.
- `db.ts` a changé pendant la rédaction (listeners `pool.on("error")`, non commités) :
  toutes les ancres du tableau ont été re-vérifiées après ce changement ; seule la
  ligne `closePools` avait bougé (106-107 → 120-121) et est corrigée ci-dessus.
- `HEAD` (`041a5516`) : seul `auth.ts` a été vérifié fautif dans `HEAD`
  (`git show HEAD:…`, count→insert non atomiques l.26-55) ; pour les 4 autres
  fichiers, seul le diff arbre/index vs `HEAD` a été lu. Rien n'est « corrigé »
  au sens commité tant que le parent n'a pas indexé+commité `server.ts` et validé
  les tests ciblés.
