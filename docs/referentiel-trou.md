# Le trou du référentiel — mesure du 2026-12-12

Script : `apps/api/node_modules/.bin/tsx scripts/mesure-referentiel.mts`.
Source : PostgreSQL `localhost:5433`, base `radar` (instantané du
référentiel d'origine). Rejouer avec `--db=radar` pour mesurer l'état courant.
Lecture seule. **Chaque chiffre ci-dessous est le résultat d'une requête SQL**
exécutée par le script ; aucun n'est écrit en dur.

## Ce que le référentiel couvre

| Indicateur | Valeur |
| --- | --- |
| Organisations en base | 1 673 270 |
| Entreprises | 1 504 261 |
| Entreprises avec secteur renseigné | 1 503 886 (99,98 %) |
| Entreprises avec tranche d'effectif | 149 413 (9,93 %) |
| Salariés couverts (borne basse des tranches SIRENE) | 1 011 286 |

## Couverture par secteur

| Secteur | Entreprises | Part | Salariés (borne basse) |
| --- | ---: | ---: | ---: |
| immobilier | 346 363 | 23,03 % | 14 551 |
| commerce | 175 244 | 11,65 % | 154 891 |
| activites-specialisees | 137 153 | 9,12 % | 75 303 |
| agriculture | 135 696 | 9,02 % | 37 175 |
| construction | 115 581 | 7,68 % | 85 234 |
| restauration-hotellerie | 87 168 | 5,79 % | 64 857 |
| services-entreprises | 73 595 | 4,89 % | 48 319 |
| sante-social | 62 957 | 4,19 % | 141 004 |
| transport-logistique | 61 575 | 4,09 % | 69 853 |
| finance-assurance | 53 593 | 3,56 % | 46 348 |
| services-personnels | 51 634 | 3,43 % | 14 556 |
| industrie | 48 895 | 3,25 % | 93 640 |
| culture-loisirs | 35 072 | 2,33 % | 9 346 |
| numerique | 34 784 | 2,31 % | 22 321 |
| enseignement | 29 594 | 1,97 % | 44 763 |
| energie-eau-dechets | 27 404 | 1,82 % | 20 763 |
| agroalimentaire | 11 209 | 0,75 % | 29 810 |
| autre | 9 482 | 0,63 % | 286 |
| associations | 3 333 | 0,22 % | 2 879 |
| administration | 3 179 | 0,21 % | 35 317 |
| particulier-employeur | 375 | 0,02 % | 0 |

## Couverture par taille d'entreprise

| Tranche d'effectif (borne basse SIRENE) | Entreprises | Part |
| --- | ---: | ---: |
| Non renseigné | 1 354 848 | 90,07 % |
| 1–9 | 124 271 | 8,26 % |
| 10–49 | 21 288 | 1,42 % |
| 50–249 | 3 367 | 0,22 % |
| 250 et + | 410 | 0,03 % |

## Le tableau nominatif du trou

| Secteur | Lignes | Dont ≥ 50 salariés | Verdict |
| --- | ---: | ---: | --- |
| agroalimentaire | 11 209 | 96 | présent |
| industrie | 48 895 | 481 | présent |
| construction | 115 581 | 218 | présent |
| commerce | 175 244 | 383 | présent |

Les quatre secteurs cités dans le chantier « référentiel entreprises complet »
sont ici nommés un par un, avec leur volume réel. À zéro ligne, ils ne peuvent
rattacher aucun incident : le taux de couverture global serait flatteur à tort.

### Croisement secteur × taille

| Secteur | Non renseigné | 1–9 | 10–49 | 50–249 | 250 et + |
| --- | ---: | ---: | ---: | ---: | ---: |
| agroalimentaire | 7 551 | 2 638 | 924 | 84 | 12 |
| industrie | 42 824 | 3 944 | 1 646 | 411 | 70 |
| construction | 96 926 | 15 939 | 2 498 | 213 | 5 |
| commerce | 145 694 | 25 061 | 4 106 | 349 | 34 |

Chaque cellule est un `count(*)` SQL sur le croisement secteur/tranche, y
compris les zéros : un secteur absent n'est pas un secteur couvert.

## Méthode

- Périmètre compté : `org.kind = 'entreprise'` ; le secteur vient de
  `org.sector` et la taille de la borne basse `org.effectif_min` (tranches
  SIRENE 1, 3, 6, 10, 20, 50, 100, 200, 250, 500, 1000, 2000, 5000).
- Un secteur sans aucune ligne est produit par un `LEFT JOIN` depuis une liste
  explicite, pas déduit de l'absence d'une ligne de résultat.
- Le total des salariés additionne des bornes basses : c'est un minorant, pas
  un effectif réel.
