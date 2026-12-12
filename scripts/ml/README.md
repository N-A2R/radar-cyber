# Pipeline ML (`scripts/ml`)

Prépare des jeux d'entraînement / évaluation reproductibles pour le détecteur
radar-cyber : échantillonnage seedé, rééquilibrage des classes géographiques
Nouvelle-Aquitaine (NA) / hors-NA, découpage par groupe (train / eval) et
contre-épreuve anti-fuite avant tout entraînement.

## Fichiers

- `lib/dataset.ts` : module pur (aucune base, aucun aléa non seedé).
  `geographie(departement)`, `empreinte(seed, valeur)`, `equilibrer(...)`,
  `dedupliquerParGroupe(...)`, `splitDe(groupe, seed, partEval)` et
  `verifierAntiFuite(lignes)`.
- `lib/io.ts` : écriture reproductible des exports NDJSON (`ecrireNdjson` avec
  empreinte SHA-256, `ecrireManifeste` JSON, `jourISO`).
- `export-cti-equilibre.mts` : export CTI rééquilibré 30 % NA / 70 % hors-NA,
  dédupliqué et découpé par groupe → `out/ml/cti-equilibre.ndjson` +
  `cti-equilibre.manifeste.json`.
- `export-exposition-na.mts` : signaux d'exposition cyber des organisations de
  Nouvelle-Aquitaine, agrégés par organisation → `out/ml/exposition-na-<jour>.ndjson`
  + `exposition-na-<jour>.manifeste.json`.
- `verifie-anti-fuite.mts` : contre-épreuve des exports NDJSON (voir plus bas).

## Commandes

Les scripts s'exécutent avec le `tsx` du projet. La base locale est atteinte via
`DATABASE_URL` ; le vérificateur anti-fuite ne lit que des fichiers et n'a pas
besoin de la base, mais l'environnement du dépôt se lance toujours avec la même
variable :

```sh
export DATABASE_URL='postgres://radar@127.0.0.1:5433/radar'

# Produire les exports (lecture seule sur la base)
apps/api/node_modules/.bin/tsx scripts/ml/export-cti-equilibre.mts --seed radar-ml-v2 --part-na 0.3 --part-eval 0.2 --out-dir out/ml
apps/api/node_modules/.bin/tsx scripts/ml/export-exposition-na.mts --out-dir out/ml --min-effectif 50

# Contre-épreuve sur tous les exports de out/ml
apps/api/node_modules/.bin/tsx scripts/ml/verifie-anti-fuite.mts

# Sur des fichiers précis (un fichier NDJSON ou un répertoire de *.ndjson)
apps/api/node_modules/.bin/tsx scripts/ml/verifie-anti-fuite.mts out/ml/entites-train.ndjson out/ml/entites-eval.ndjson

# Avec une autre part NA visée, et échec si le ratio sort de la tolérance
apps/api/node_modules/.bin/tsx scripts/ml/verifie-anti-fuite.mts --part-na 0.3 --strict out/ml
```

## Format d'entrée des exports

Un fichier NDJSON, une ligne JSON par exemple, champs lus par la
contre-épreuve :

| Champ        | Statut     | Valeurs                       |
| ------------ | ---------- | ----------------------------- |
| `groupe`     | repli      | chaîne non vide (entité : domaine, SIREN…) |
| `domaine_racine` | repli  | utilisé si `groupe` manque, sous la forme `domaine:<racine>` |
| `org_id`     | repli      | utilisé si `groupe` et `domaine_racine` manquent, sous la forme `org:<id>` |
| `geographie` | optionnel  | `"NA"` ou `"HORS_NA"`           |
| `split`      | optionnel  | `"train"` ou `"eval"`           |

La clé de groupe est `groupe` s'il est présent, sinon `domaine_racine`
(préfixé `domaine:`), sinon `org_id` (préfixé `org:`) : les exports
d'exposition n'ont pas de `groupe` mais un domaine racine et une organisation.
Les autres champs sont ignorés. Une ligne vide est ignorée ; une ligne JSON
invalide, une ligne sans aucun des trois champs de groupe, une `geographie` ou
un `split` hors des valeurs ci-dessus sont comptés comme lignes malformées
(code 1).

## Sortie du vérificateur

Résumé en français sur stdout : fichiers lus avec lignes / lignes avec split /
lignes avec géographie, total, groupes distincts, part NA mesurée comparée à la
cible ± 0,02, puis la liste des fuites (tronquée à 20 exemples par catégorie).
La part NA n'est mesurée que sur les lignes portant à la fois `geographie` et
`split` (le jeu ML équilibré) : les lignes d'exposition, sans split, ne
faussent pas la mesure.
Le manifeste d'un export (`ecrireManifeste`) est un JSON indenté : seed,
comptes, empreintes SHA-256 et part NA atteinte.

Codes de sortie :

| Code | Signification                                                        |
| ---- | -------------------------------------------------------------------- |
| `0`  | aucune fuite (ratio hors tolérance toléré si `--strict` absent)       |
| `1`  | fuite de groupe (classe, split, doublon) ou ligne malformée          |
| `2`  | ratio hors tolérance avec `--strict`, ou erreur d'usage (aucun fichier, argument invalide) |

## Garanties

- **Seed** : tout ordre (équilibrage, déduplication, split) dérive de
  `SHA-256(seed, clé)`. Même seed + mêmes entrées ⇒ même export, octet pour octet.
- **Ratio 30/70** : `equilibrer` garde la classe minoritaire entière et
  sous-échantillonne la majoritaire pour viser `partNA` = 0,30 ; la part
  réellement atteinte est écrite dans le manifeste.
- **Un groupe = une classe = un split** : `dedupliquerParGroupe` garde une seule
  ligne par groupe et `splitDe` découpe par groupe, jamais deux splits pour un
  même groupe. Le vérificateur le contrôle par fichier (`verifierAntiFuite`) et
  transversalement sur l'ensemble des fichiers pour la classe et le split.
  Les doublons de groupe ne sont signalés qu'à l'intérieur d'un même fichier :
  deux exports différents (CTI équilibré et exposition) partagent
  légitimement des domaines ou des organisations.

## Limites connues

- La classe géographique n'est connue que pour un département français
  (`isNaDepartment`) : une ligne sans département exploitable n'a pas de
  géographie et ne compte pas dans le ratio.
- Le ratio est mesuré sur les lignes portant `geographie` et `split` ; s'il en
  manque, il n'est pas mesurable et seul un message le signale.
- Un groupe répété dans le même fichier, la même classe et le même split ne
  fausse pas l'anti-fuite mais gonfle le poids de l'entité : il est signalé
  comme doublon. Entre deux fichiers, la répétition n'est pas signalée.
- La contre-épreuve vérifie la cohérence des exports, pas leur provenance : un
  export mal construit en amont (groupe faux, géographie erronée) peut passer.
