# Radar Cyber : étude de marché (12 décembre 2026)

Sources vérifiées au 2026-12-12. Chaque chiffre cite sa source ; les estimations et inférences sont étiquetées.

## 1. Marché et concurrents

| Concurrent | Positionnement | Prix public |
|---|---|---|
| CrowdSec (FR) | Détection comportementale, CTI IP, blocklists | Gratuit en communauté ; réputation IP dès 49 $/mois ; Platinum dès 1 900 $/mois ; Live Exploit Tracker dès 2 000 $/mois ([crowdsec.net/pricing](https://www.crowdsec.net/pricing)) |
| MISP / CIRCL | Partage d'IOC open-source | Gratuit, hébergement à charge ([misp-project.org](https://www.misp-project.org/)) |
| Filigran / OpenCTI (FR) | TIP CTI d'entreprise | Édition entreprise sur devis ([filigran.io](https://filigran.io/services/opencti-enterprise-edition)) |
| Shodan (US) | Exposition Internet / honeypots | API 69 $/mois, 359 $/mois ou 1 099 $/mois selon le plan ([account.shodan.io/billing](https://account.shodan.io/billing)) |
| Maltego (DE) | OSINT relationnel | 0 / 3 000 / 7 500 €/an ([maltego.com/pricing](https://www.maltego.com/pricing)) |
| HarfangLab (FR) | EDR/XDR | Sur devis ([harfanglab.io](https://harfanglab.io/fr/offres/)) |
| Cybermalveillance / AlerteCyber | Dispositif public gratuit | Gratuit ([cybermalveillance.gouv.fr](https://www.cybermalveillance.gouv.fr/tous-nos-contenus/actualites/dispositif-alertecyber)) |
| MSSP / GRC FR | SOC managé, conformité | Sur devis, non chiffré ici |

Espaces non couverts identifiés : CTI FR/EU actionnable à prix bas pour PME/ETI/collectivités, et preuve RGPD opposable intégrée à l'alerte.

## 2. Clients

- **Collectivités** : ANSSI compte 218 incidents en 2024, ~18/mois, 25 rançongiciels ([ANSSI, 27/02/2025](https://www.banquedesterritoires.fr/etat-de-la-menace-2024-18-collectivites-ciblees-par-une-cyberattaque-chaque-mois)).
- **Entités NIS2/DORA** : ~15 000 entités visées en France, 18 secteurs ([consulting-numerique.com](https://consulting-numerique.com/nis2-entreprises-concernees)) ; DORA applicable depuis 17/01/2025 ([ESMA](https://www.esma.europa.eu/digital-operational-resilience-act-dora)). Transposition FR encore en cours ([Sénat](https://www.senat.fr/rap/l24-393/l24-39314.html)).
- **PME/ETI** : Sophos France 2025, 185 victimes de 100 à 5 000 salariés, coût moyen de rétablissement 1,22 M$, rançon médiane payée 232 k$, 42 % citent le manque d'expertise ([Sophos](https://assets.sophos.com/X24WTUEQ/at/chcf4nq4f5vw3www2ps758bs/sophos-state-of-ransomware-in-france-2025-fr.pdf)). Échantillon de victimes, pas la population.
- **Assureurs cyber** : LUCY/AMRAE documente la croissance des couvertures ETI/PME ([AMRAE 2025](https://www.amrae.fr/lucy-lumiere-sur-la-cyberassurance-edition-2025)) ; le besoin de scoring d'exposition avant souscription est inféré, non chiffré.
- **MSSP / CERT sectoriels** : canal de revente ; Sophos recommande le MDR externe faute de spécialistes.

Classement douleur × budget (inférence de l'auteur, non sourcée) : 1 NIS2/DORA+finance, 2 MSSP, 3 collectivités via groupements/CERT, 4 assureurs, 5 PME directe, 6 DPO isolé.

## 3. Différenciation réelle (vs code actuel)

[Mesuré, README au 2026-11-24] 141 sources productives sur 3 038 déclarées ; 250 événements rattachés à 83 organisations sur 1 671 918 organisations géocodées ; 11 798 512 lignes de certificat d'ignorance.

| Capacité | Radar Cyber | Concurrent |
|---|---|---|
| Collecte CTI passive gratuite | CERT-FR MISP, KEV, EPSS, NVD, RansomLook, CT logs | FIRST publie EPSS gratuitement ([first.org/epss](https://www.first.org/epss/data)) |
| Scan actif | Absent (CT logs passifs) | CybelAngel : scan quotidien continu ([cybelangel.com/pricing](https://cybelangel.com/pricing)) |
| Prix public | Coût d'infra seul | Recorded Future : sur devis ([recordedfuture.com/pricing](https://www.recordedfuture.com/pricing)) |
| Référentiel organisations FR | 1,67 M organisations NA géocodées (SIRENE/SIRET) | EASM génériques mondiaux, pas de référentiel collectivités FR (inféré) |
| TLP:CLEAR par défaut | Prédicat central, RED en quarantaine | MISP : TLP porté par la communauté ([circl.lu](https://www.circl.lu/services/misp-malware-information-sharing-platform)) |
| Certificat d'ignorance | Route dédiée, inconnu explicite | Aucun équivalent vu chez RF/CybelAngel dans leurs pages |
| RGPD / droit de réponse | Rectification, registre, violations, audit | Non vérifié chez les concurrents |

**3 angles prouvables** : (1) souveraineté régionale (référentiel NA, droit de réponse, hébergement FR) ; (2) honnêteté épistémique (certificat d'ignorance, couverture mesurée publiée) ; (3) coût (sources gratuites contre licences sur devis).

**3 manques bloquants à la vente** : SSO OIDC/SAML (aujourd'hui email+mot de passe scrypt, session 7 j) ; remédiation/ITSM fermée (export TheHive/MISP seulement) ; détection/scan actif d'exposition. Et le rattachement, argument n°1, n'est encore que potentiel (250 événements rattachés sur un total d'événements non précisé dans ce document ; taux à publier avant vente, cf. §4).

## 4. Recommandation

Vendre « observatoire régional RGPD » aux collectivités et ESN régionales, via groupements/CERT pour éviter le cycle de marché public unitaire, et en marque blanche aux MSSP. Prix d'entrée par organisation surveillée, pas une plateforme lourde. Avant toute vente : publier le taux de rattachement, livrer OIDC (ProConnect), un connecteur ITSM bidirectionnel et un plan de remédiation dans le PDF par organisation.

## 5. Incertitudes explicites

- Aucun chiffre sourcé lu pour les primes cyber FR ni les budgets CTI des PME : non chiffré ici.
- Prix OpenCTI, HarfangLab, MSSP et AnubisNetworks : sur devis ou non vérifiés, toute fourchette serait estimée.
- Coûts Sophos en dollars, échantillon de victimes seulement.
- Métriques du repo datées du 2026-11-24, à réactualiser.
