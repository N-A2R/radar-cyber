# Le trou du référentiel, en liste de courses

> Chantier 13. Re-mesuré le **15 novembre 2026** sur la base courante
> (41 801 organisations, dont 7 436 importées SIRENE hors numérique le 14).
> Reproductible :
> `tsx scripts/manques-referentiel.mts --json=bench/results/manques-referentiel-2026-11-15.json`
> et `tsx scripts/mesure-manques.mts`.

## Deux cohortes, deux natures de trou

### 1. La cohorte vivante — ce qui manque aujourd'hui

Les entités nommées par les faits reçus (revendications ransomware) et
absentes du référentiel, au 15 novembre :

| | |
|---|---|
| Entités nommées mais absentes | **500** |
| En France — vrais manques, mesurables | **199** |
| Sans aucun indice de zone | 301 |
| Déclarées hors zone par la source | 0 |

Par voie de chargement (zone et voie par entité — c'est le critère du
chantier) : `sirene` **6** (entités légales), `annuaire-administratif` **9**
(collectivités), `manuel` **485** (associations, fédérations, domaines bruts).
Par corroboration : 285 entités citées par 2 sources distinctes, 215 par une
seule.

La liste complète, entité par entité, est dans
`bench/results/manques-referentiel-2026-11-15.json`.

### 2. La cohorte Exa 302 — refermée ailleurs, quasi toutes étrangères

Les 302 entités qualifiées par Exa en novembre (12 chargées, 290 absentes)
sont massivement **étrangères ou hors région** : États américains, provinces
canadiennes, comtés anglais, Italie, Turquie, Japon… Elles referment un trou
de *revendications internationales*, pas le trou *régional*. Le trou régional
— les petites structures — a été traité ailleurs : l'import SIRENE hors
numérique du 14 novembre (7 436 entreprises, couverture 35,7 % → 64,3 %,
voir `docs/mesure-couverture.md`).

## Test d'identité automatique — refus documenté

Trois entités France portant un domaine exploitable ont été cherchées dans le
répertoire Sirene (`recherche-entreprises.api.gouv.fr`, gratuit) avec une
règle stricte : **candidat unique et nom égal, sinon rien**. Résultat — trois
refus, chacun documenté pour l'arbitrage humain :

| Entité (revendication) | Ce que l'API rend | Verdict |
| --- | --- | --- |
| `epr-groupe.fr` | 7 résultats flous, aucun « EPR GROUPE » | introuvable |
| `groupe-sobotram.fr` | **deux** sociétés : SINFINIM (SOBOTRAM), 725420053, Dracy-le-Fort (71) — et SOBOTRAM TRANSPORTS ET LOGISTIQUE, 450810072, Crissey (39) | homonymie, arbitrage humain |
| `dgm-industrie.fr` | **deux** sociétés : DGM INDUSTRIE, 437632227, Jossigny (77) — et DGM INDUSTRIES, 798012373, Champtocé-sur-Loire (49, en région) | homonymie, arbitrage humain |

`Transtec SAS` reste dans les désaccords Exa (l'arbitrage du 13 novembre penche
pour un acteur colombien, `transtec.com.co`) : arbitrage humain, comme les
quatorze autres.

**Aucun SIREN n'a été inventé, aucun rattachement forcé.** Une entité dont
l'identité n'est pas établie reste sur la liste de courses — c'est la
doctrine du projet appliquée au référentiel.

## Ce que ça change pour la mesure de couverture

La mesure du 15 novembre publie **27/42 (64,3 %)** — contre 5/15 (33,3 %) au
moment où ce document a été ouvert. Le gain est venu du référentiel
(7 436 entreprises SIRENE, alias d'enseignes), pas de cette liste : les
cohortes ci-dessus continuent de décrire **ce qui reste à chercher**, entité
par entité, avec sa zone et sa voie.

## Re-mesuré le 12 décembre 2026 sur la base `radar`

> `tsx scripts/manques-referentiel.mts --json=bench/results/manques-referentiel-2026-12-12.json`
> sur **1 673 270 organisations** (import SIRENE complet), et non plus 41 801.

| | |
|---|---|
| Entités nommées mais absentes (liste plafonnée à 500) | 500 |
| En France | **120** (contre 199 le 15 novembre) |
| Sans indice de zone | 380 |
| Reconnues par domaine exact, donc exclues | 65 |

La baisse 199 → 120 vient de deux progrès mesurés, pas d'un relâchement de la règle :

1. l'import SIRENE complet (1,67 M organisations) a résolu la plupart des
   entités par leur nom ;
2. la mesure reconnaît maintenant l'**égalité de domaine exact** avec une
   organisation du référentiel : c'est la règle la plus forte du moteur de
   rattachement (0,95, promotion automatique). 65 entités nommées par un
   domaine déjà présent ne sont plus comptées comme manques. Aucune règle
   floue n'a été ajoutée : le nom principal reste exigé jeton par jeton.

Ce qui reste n'est pas chargeable sans source d'identité : l'API
`recherche-entreprises.api.gouv.fr` est injoignable depuis ce poste, et une
entité dont l'identité n'est pas établie reste sur la liste de courses.
**Aucun SIREN n'est inventé.** Les SIREN déjà prouvés par les vagues
précédentes ont été rattachés aux organisations existantes (62 organisations,
voir la PR de contre-épreuves du référentiel).

## Reprise du 12 décembre 2026 sur la cohorte française

> `tsx scripts/lot-reprise-na.mts --source=bench/results/manques-referentiel-2026-12-12.json --prefix=na-lot-reprise-20261212 --lot=N` (12 lots de 10)
> L'API `recherche-entreprises.api.gouv.fr` était de nouveau joignable pendant la reprise ; le site de chaque entité est lu quand elle porte un domaine.

| Verdict | Nombre |
|---|---|
| `present` — identité du registre recoupée, chargée en base | 14 |
| `absent` — aucune identité légale française au registre | 71 |
| `cannot_verify` — homonymie ou site inaccessible, arbitrage humain | 35 |

Revue des 14 `present` : **2 rejetés** après contre-épreuve (le club universitaire
PSUC n'est pas l'université citée ; MARTIN n'est pas Martin Mechanical) et
**4 chargements notés « à revoir »** (ch-cannes, mpm.fr deux fois, rmn.fr :
égalité de racine de domaine seule, site illisible). Les corrections et
arbitrages motivés sont consignés dans les lots JSON concernés.

Les 71 `absent` incluent des homonymes étrangers que la règle de zone classe en
France : le registre n'y trouve aucune identité française. Les 35 restants
exigent un humain. **Aucun SIREN n'est inventé.**
## L'hôte de `website` compte comme le domaine (12 décembre 2026)

> `tsx scripts/manques-referentiel.mts --json=bench/results/manques-referentiel-2026-12-12-website.json`

Le moteur de rattachement traite `website` comme `domain` : égalité exacte du
domaine racine, un cran moins prioritaire. La mesure ne regardait pourtant que
`org.domain`. Elle charge désormais aussi les hôtes de `org.website`
(schéma, `www` et chemin retirés) et applique la même égalité stricte :

| | mesure précédente | cette mesure |
|---|---:|---:|
| Reconnues par domaine exact (exclues) | 65 | **75** |
| En France | 120 | **108** |
| Sans indice de zone | 380 | **392** |

Les 12 entités sorties de la liste française ont laissé entrer 12 entités sans
indice de zone, d'où le total inchangé de 500. Aucune règle floue n'a été
ajoutée : l'hôte doit être égal, jamais une racine approchée. **Aucun SIREN
n'est inventé par cette mesure**, qui ne fait que lire.
