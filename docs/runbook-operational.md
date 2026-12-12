# Runbook — rendre opérationnel et produire

De zéro (checkout propre) à « premier événement visible + alerte livrée ».
Chaque commande de projet est suivie de son fichier source ; aucune commande
n'est inventée. Les contradictions entre documentation et code sont signalées
en §8, pas tranchées silencieusement.

Prérequis mesurés dans les sources : Node et pnpm sont attendus par
`scripts/verify-all.sh` (pnpm via Corepack, aucun repli `npx`) ; la version
épinglée est `pnpm@12.15.0` (`package.json`, champ `packageManager`). Pour
l'installation système Debian/Ubuntu, `docs/deploiement.md` exige Node ≥ 20.19.
`tsx` n'est **pas** disponible à la racine : passer par les scripts `pnpm`
ci-dessous (note du `README.md`, § Démarrage).

## 1. Installer les dépendances

```bash
pnpm install --frozen-lockfile
```

Source : `README.md` § Démarrage ; `docs/deploiement.md` § Ce que fait
l'installateur (étape Build).

## 2. Démarrer la base (PostgreSQL embarqué)

Terminal 1, laissé ouvert pendant toute la procédure :

```bash
pnpm db:up        # PostgreSQL embarqué, port 5432 par défaut
```

Source : script `db:up` de `package.json` → `db/dev-pg.mts`. Le port se
configure par `PGPORT` (défaut 5432) et le répertoire de données par `PGDATA`
(`db/dev-pg.mts:15-16`). Au démarrage, `db/dev-pg.mts:42` affiche la chaîne :

```
DATABASE_URL=postgres://radar:radar@localhost:5432/radar
```

Exportez-la dans les terminaux suivants (remplacez le port si `PGPORT` diffère) :

```bash
export DATABASE_URL='postgres://radar:radar@localhost:5432/radar'
```

Ne confondez pas avec Compose, qui expose le PostgreSQL sur **5433** côté hôte
(`README.md` § Démarrage ; `docker-compose.yml`). Ici, c'est le chemin local
`db:up` : **5432**.

## 3. Variables d'environnement obligatoires

À exporter avant `setup`, `migrate` et l'API. Détail complet en §7.

```bash
export DATABASE_URL='postgres://radar:radar@localhost:5432/radar'   # db.ts, migrate.mts
export RADAR_ADMIN_PASSWORD='votre-mot-de-passe'                    # scripts/bootstrap.mts
export RADAR_AUDIT_PEPPER='une-longue-chaîne-aléatoire'              # apps/api/src/security/access-log.ts
export RADAR_COLLECT=1                                              # apps/api/src/server.ts
```

- `DATABASE_URL` : **aucun repli** dans l'API (`apps/api/src/db.ts:4-8`,
  erreur « DATABASE_URL is required (no implicit local fallback) ») ni dans
  `scripts/migrate.mts:32-34`. Exception documentée en §8.1 pour `pnpm setup`.
- `RADAR_ADMIN_PASSWORD` : sans elle, l'étape « compte » du socle échoue avec
  « définissez RADAR_ADMIN_PASSWORD puis relancez »
  (`scripts/bootstrap.mts:284-289`). `RADAR_ADMIN_EMAIL` est optionnel
  (défaut `admin@radar.local`, `scripts/bootstrap.mts:288`).
- `RADAR_AUDIT_PEPPER` : exigée hors tests par le journal d'accès
  (`apps/api/src/security/access-log.ts:22-24`).

## 4. Socle (schéma + migrations + catalogues) puis migrations

```bash
pnpm setup                # socle complet, idempotent
pnpm migrate              # rejoue/complète les migrations manquantes
pnpm setup:check          # diagnostic sans écriture
```

Sources : scripts `setup`, `migrate`, `setup:check` de `package.json`
(`setup` = `scripts/bootstrap.mts --with-sample` ; `migrate` =
`scripts/migrate.mts`). `pnpm setup` applique schéma, migrations, catalogues
de sources, règles de détection, référentiel NA et échantillon de revue
(`README.md` § Démarrage). Le bootstrap appelle lui-même le runner de
migration (`scripts/bootstrap.mts:117`) : le `pnpm migrate` qui suit est donc
un contrôle de rattrapage, pas une étape qui change l'état si `setup` a réussi
(voir §8.4). Idempotence mesurée dans `README.md` : « 8/8 étapes en 4,3 s
depuis une base vide, entièrement hors réseau ». `pnpm setup:check` ne doit
rien écrire (`README.md` § Démarrage).

Attention : l'échantillon installé par `setup` (`--with-sample` →
`scripts/load-claims-sample.mts`, `scripts/bootstrap.mts:253`) alimente la
**quarantaine** (`INSERT INTO quarantine_raw`, `scripts/load-claims-sample.mts:67-69`),
pas la table `event`. Un compteur d'événements à 0 après
`setup` est normal ; le premier événement exigera un cycle de collecte (§6).

## 5. Démarrer API + web, collecte active

Terminal 2 :

```bash
RADAR_COLLECT=1 pnpm dev:api
```

Source : script `dev:api` de `package.json` → `pnpm -F @radar/api dev` →
`tsx watch src/server.ts` (`apps/api/package.json`). `RADAR_COLLECT=1` est la
valeur visée en déploiement (`README.md` § Démarrage ; `docs/deploiement.md`
option `--no-collect`). Sémantique réelle du code : la collecte n'est active
que si `RADAR_COLLECT` vaut `1` ou toute valeur hors `0`, `false`, `no` et
vide, au test `!["0","false","no",""].includes(process.env.RADAR_COLLECT ?? "")`
(`apps/api/src/server.ts:375`) — non définie, elle vaut `""` et la collecte
est donc désactivée ; l'explicite `=1` est requis pour collecter.

Terminal 3 :

```bash
pnpm dev:web        # Vite : http://localhost:5173
```

Source : script `dev:web` de `package.json` → `pnpm -F @radar/web dev` →
`vite` (`apps/web/package.json`). Contrôle santé immédiat :

```bash
curl -fsS http://127.0.0.1:8080/api/health
```

Forme présente dans `docs/deploiement.md` § Vérifier après installation et
réutilisée par `scripts/verify-all.sh` (`wait_up "$API_URL/api/health"`).
L'API écoute sur `PORT` (défaut 8080, `apps/api/src/server.ts:51`) — pas
`RADAR_API_PORT`, voir §8.2. Le proxy `/api` du dev Vite cible
`RADAR_API_ORIGIN` (défaut `http://localhost:8080`,
`apps/web/vite.config.ts:27`).

## 6. Premier événement visible, puis alerte livrée

La collecte est asynchrone : « un premier passage au démarrage, puis un tick
régulier par tâche » (`apps/api/src/server.ts:378`), cadencé par
`RADAR_TICK_MS` (défaut 60 000 ms, `apps/api/src/server.ts:53`). Un événement
peut donc apparaître dès les premières secondes, ou seulement au cycle
suivant selon la source : ne concluez pas à une panne avant plusieurs cycles.

Vérifier les sources **productives** (et non seulement activées). Définitions
mesurées du `README.md` § État mesuré : « productives » = au moins un
événement rattaché. Requêtes du `README.md`, ici via `psql` :

```bash
psql "$DATABASE_URL" -At -c "SELECT count(*) FROM source WHERE enabled;"
psql "$DATABASE_URL" -At -c "SELECT count(DISTINCT source_id) FROM event;"
psql "$DATABASE_URL" -At -c "SELECT count(*) FROM event;"
```

Effet attendu : la 3ᵉ requête finit par afficher un nombre ≥ 1, et la 2ᵉ ≥ 1.
« Une source peut répondre en 200 et ne rien produire » (`README.md`) : ne
jugez jamais le système sur le seul compteur `enabled`.

Premier événement visible, par l'API (`README.md` § API) :

```bash
curl -fsS 'http://127.0.0.1:8080/api/events?limit=1'
```

Alternative temps réel : `GET /api/stream` (SSE, « pousse chaque nouvel
événement », `README.md` § API).

### Alerte livrée

Aucune diffusion externe sans **canal complet** (`docs/architecture.md`
§ Incidents connus ; `apps/api/src/notify/alert-delivery.ts:117-125`).
Configurez exactement un canal, par variables d'environnement de l'API
(terminal 2, redémarrage de l'API requis) :

| Canal | Variables requises |
|---|---|
| Webhook signé | `RADAR_ALERT_WEBHOOK_URL` **et** `RADAR_ALERT_WEBHOOK_SECRET` |
| Telegram | `RADAR_ALERT_TELEGRAM_BOT_TOKEN` **et** `RADAR_ALERT_TELEGRAM_CHAT_ID` |
| SMTP | `RADAR_ALERT_EMAIL_HOST`, `RADAR_ALERT_EMAIL_FROM`, `RADAR_ALERT_EMAIL_TO` |

Source : `apps/api/src/notify/alert-delivery.ts:85-109` (lecture de la
configuration) et `:102-105` (canal incomplet = pas de diffusion). Un webhook
sans secret est refusé (`alert-delivery.ts:120`). `RADAR_WEB_BASE_URL`
(optionnel) préfixe les liens dans les messages (`alert-delivery.ts:90`).

La diffusion tourne sur un tick dédié (`RADAR_ALERT_DELIVERY_TICK_MS`,
défaut 120 000 ms, `apps/api/src/server.ts:59`). Une alerte n'existe que si la
détection en a créé une à partir des événements collectés : configurer le
canal ne fabrique pas d'alerte. Preuve de livraison, colonnes écrites par
`alert-delivery.ts:54-56,335-342` :

```bash
psql "$DATABASE_URL" -At -c \
  "SELECT id, webhook_delivered_at, telegram_delivered_at, email_delivered_at FROM alert ORDER BY id DESC LIMIT 5;"
```

« Alerte livrée » = au moins une colonne `*_delivered_at` non nulle pour le
canal configuré (et, pour SMTP, l'envoi effectif côté serveur mail). Le flux
RSS public reste disponible sans canal (`docs/architecture.md`).

## 7. Variables réellement lues (chemin de démarrage)

Relevées par grep `process.env` dans le code de démarrage ; les variables des
scripts de mesure/test sont exclues (hors chemin de lancement).

Obligatoires :

| Variable | Lecteur |
|---|---|
| `DATABASE_URL` | `apps/api/src/db.ts:4-8` (erreur si absente), `scripts/migrate.mts:32-34` |
| `RADAR_ADMIN_PASSWORD` | `scripts/bootstrap.mts:284-289` (étape compte du socle) |
| `RADAR_AUDIT_PEPPER` | `apps/api/src/security/access-log.ts:22-24` (hors tests) |

Déploiement seulement : `RADAR_MIGRATE_DATABASE_URL` est exigée par
`ExecStartPre` de l'unité, qui la passe comme `DATABASE_URL` à
`scripts/migrate.mts` (`scripts/systemd/radar-api.service:28`). Le script
lui-même ne lit que `DATABASE_URL` (`scripts/migrate.mts:32`).

Optionnelles du chemin nominal :

| Variable | Défaut | Lecteur |
|---|---|---|
| `RADAR_COLLECT` | désactivée si non définie, `0`, `false`, `no` ou vide ; active sinon (ex. `1`) | `apps/api/src/server.ts:375` |
| `PORT` | 8080 | `apps/api/src/server.ts:51` |
| `HOST` | `127.0.0.1` | `apps/api/src/server.ts:621` |
| `RADAR_TICK_MS` | 60000 | `apps/api/src/server.ts:53` |
| `RADAR_ALERT_DELIVERY_TICK_MS` | 120000 | `apps/api/src/server.ts:59` |
| `RADAR_PG_API_MAX`, `RADAR_PG_API_TIMEOUT_MS` | 8 / 15000 | `apps/api/src/db.ts:30-31` |
| `RADAR_PG_INGEST_MAX`, `RADAR_PG_INGEST_TIMEOUT_MS` | 6 / 180000 | `apps/api/src/db.ts:39-41` |
| `RADAR_CORS_ORIGINS` | liste vide | `apps/api/src/server.ts:87` |
| `RADAR_TRUST_PROXY` | non défini | `apps/api/src/server.ts:68` |
| `RADAR_RATE_LIMIT_MAX`, `RADAR_RATE_LIMIT_WINDOW_MS` | 300 / 60000 | `apps/api/src/server.ts:103-104` |
| `RADAR_WEB_DIST` | `apps/web/dist` | `apps/api/src/server.ts:129` |
| `PGPORT`, `PGDATA` | 5432 / `./pgdata` | `db/dev-pg.mts:15-16` |
| `RADAR_ADMIN_EMAIL` | `admin@radar.local` | `scripts/bootstrap.mts:288` |
| `RADAR_API_ORIGIN`, `RADAR_ALLOWED_HOSTS` | `http://localhost:8080` / `localhost` | `apps/web/vite.config.ts:23-27` |
| `VITE_DATA_MODE` | mode réel | `apps/web/src/App.tsx:50`, `apps/web/src/components/HealthView.tsx:83`, `apps/web/src/map/Map3D.tsx:186` (`import.meta.env`, mode démo `mock`) |
| `WEB_PORT`, `WEB_HOST`, `WEB_DIST`, `API_PROXY_TARGET` | 4173 / `0.0.0.0` / dist / proxy | `apps/web/serve.mjs:233-234,284-285` (chemin statique prod, §9) |
| `NODE_ENV` | — | `apps/api/src/db.ts:18` (`test` uniquement) |

Canal d'alerte (cf. §6) : `RADAR_ALERT_WEBHOOK_URL`,
`RADAR_ALERT_WEBHOOK_SECRET`, `RADAR_ALERT_TELEGRAM_BOT_TOKEN`,
`RADAR_ALERT_TELEGRAM_CHAT_ID`, `RADAR_WEB_BASE_URL`,
`RADAR_ALERT_EMAIL_HOST`, `RADAR_ALERT_EMAIL_PORT` (défaut 25),
`RADAR_ALERT_EMAIL_FROM`, `RADAR_ALERT_EMAIL_TO`, `RADAR_ALERT_EMAIL_USER`,
`RADAR_ALERT_EMAIL_PASSWORD`, `RADAR_ALERT_EMAIL_SECURE`,
`RADAR_ALERT_EMAIL_TIMEOUT_MS` — `apps/api/src/notify/alert-delivery.ts:86-109`.

Côté sources externes, des clés par fournisseur sont lues dans les
collecteurs concernés (ex. `VT_API_KEY`, `ABUSECH_AUTH_KEY`, `NVD_API_KEY`,
`LEAKIX_API_KEY`, `INCEPTION_API_KEY` — voir `.env.example` pour le relevé
complet du dépôt). Elles ne sont requises que pour les sources qui les
consomment ; le socle minimal ci-dessus ne les exige pas.

`scripts/verify-all.sh:24-29` charge `.env` s'il existe (`set -a; source .env`)
avant les tests : y placer les variables y a le même effet que les exporter,
pour `verify` seulement. Ni `bootstrap.mts` ni l'API ne lisent `.env`
d'eux-mêmes dans les fichiers relevés ci-dessus.

## 8. Contradictions relevées (ne pas recopier aveuglément)

### 8.1 `DATABASE_URL` et `pnpm setup` : repli réel dans le bootstrap

`README.md` affirme « `DATABASE_URL` est obligatoire pour `pnpm setup`… ».
Or `scripts/bootstrap.mts:37` lit
`process.env.DATABASE_URL ?? "postgres://radar:radar@localhost:5432/radar"` :
`setup` **silently retombe** sur le port 5432 local si la variable est absente.
L'API (`db.ts:8`) et `migrate.mts:34` refusent, eux, tout repli. Conséquence
pratique : un `setup` « réussi » sans `DATABASE_URL` exportée a pu écrire dans
une autre base que celle visée ; exportez toujours la variable (§3), et
vérifiez la cible affichée.

### 8.2 Port API : `PORT`, pas `RADAR_API_PORT`, dans le code de l'API

`README.md` § Démarrage attribue le port 8080 à `RADAR_API_PORT`. Le serveur
lit `PORT` (`apps/api/src/server.ts:51`). `RADAR_API_PORT` n'est lue que par
les gabarits de déploiement (`docker-compose.yml:181`,
`scripts/systemd/install.sh:15`). En lancement direct, c'est `PORT` qui compte.

### 8.3 Port web : trois noms selon le chemin

- Dev Vite (`pnpm dev:web`) : 5173 (défaut Vite, `README.md` § Démarrage).
- Statique prod `apps/web/serve.mjs` : `WEB_PORT`, défaut 4173
  (`apps/web/serve.mjs:284`).
- Gabarits systemd/Compose : `RADAR_WEB_PORT`
  (`scripts/systemd/install.sh:16`, `docker-compose.yml:215`).

Contradiction directe : `README.md:65-66` écrit « web 5173 en
développement/systemd », alors que `scripts/systemd/install.sh:16` rend
`${RADAR_WEB_PORT:-4173}` et que `docs/deploiement.md` § Unités utilisateur
annonce « `@WEB_PORT@` (**4173** par défaut) » ; la table d'options du même
document qualifie pourtant encore 5173 de « défaut historique du script ».
Valeur mesurée dans le script : **4173**. Passez `--web-port 4173`
explicitement en déploiement.

### 8.4 `pnpm setup` migre déjà

Le `README.md` § Contrôles présente `pnpm migrate` comme l'applicateur du lot
de migrations, mais `setup` appelle déjà `scripts/migrate.mts`
(`scripts/bootstrap.mts:117`). Après un `setup` vert, `pnpm migrate` est un
rattrapage sans effet attendu — utile en contrôle, pas une étape porteuse.

### 8.5 `RADAR_COLLECT` non définie = collecte désactivée

La documentation cadrée présente `RADAR_COLLECT=1` comme la valeur de
production à poser (`README.md`, `docs/deploiement.md`). Le code le confirme :
la collecte n'est active que si `RADAR_COLLECT` vaut `1` ou toute valeur hors
`0`/`false`/`no`/vide (`apps/api/src/server.ts:375`). Un environnement qui
« oublie » la variable la voit évaluée à `""` (`?? ""`) et ne collecte donc
pas ; `RADAR_COLLECT=0` désactive aussi les collecteurs — c'est ce que force
`scripts/verify-all.sh` pour son API temporaire (§10).

## 9. Variante déploiement (machine neuve, systemd)

Chemin complet documenté : `docs/deploiement.md` § Une commande —
`sudo bash scripts/deploy/install.sh --source "$PWD" --admin-password …`
sur un dépôt déjà présent (`--dry-run` pour le plan sans mutation,
`--check` pour vérifier une installation). L'installateur pose
`RADAR_COLLECT=1` par défaut (`--no-collect` pour `0`), rend les unités, démarre
`radar-api`/`radar-web` et sonde la santé (`docs/deploiement.md` § Ce que fait
l'installateur). Le contrôle de collecte y est :

```bash
grep RADAR_COLLECT /etc/radar-cyber/radar.env     # installation système
```

Source : `README.md` § Démarrage. Attention, piège documenté dans
`docs/deploiement.md` § Unités utilisateur : `EnvironmentFile` systemd est lu
**après** `Environment` — un `RADAR_COLLECT` présent dans `api-security.env`
écrase la valeur rendue par l'installateur.

## 10. Arrêt propre et vérification complète

Arrêt : `Ctrl-C` sur les terminaux `dev:api` / `dev:web` (SIGINT/SIGTERM
traités, `apps/api/src/server.ts` ; `app.close()` puis `closePools()`).
L'attente est bornée par une échéance unique couvrant `app.close()` puis
`closePools()` : `RADAR_SHUTDOWN_TIMEOUT_MS` (millisecondes), défaut
10 000 ms (10 s). Seul un entier > 0 est accepté ; valeur absente, `0`,
négative, non entière ou non numérique retombe sur ce défaut
(`apps/api/src/server.ts`).
Puis `Ctrl-C` sur
`db:up` (terminal 1). En systemd : les commandes des unités sont celles de
`docs/deploiement.md` § Vérifier après installation
(`systemctl status radar-api radar-web`, `journalctl -u radar-api …`).

Vérification complète, depuis la racine du dépôt :

```bash
pnpm verify        # = bash scripts/verify-all.sh
```

Sources : script `verify` de `package.json` → `scripts/verify-all.sh`.
Comportement relevé dans ce script : charge `.env` s'il existe ; réutilise une
API déjà joignable sur `API_URL` (défaut `http://127.0.0.1:8080`), sinon en
démarre une temporaire avec `RADAR_COLLECT=0` sur `VERIFY_API_PORT`
(défaut 18080), puis sert le web buildé sur `VERIFY_WEB_PORT` (défaut 15173)
et termine par `scripts/healthcheck.sh`. Enchaîne contrat hors base,
diagnostic du socle, typechecks, tests API/web/SDK/Python/migrations, build
et healthcheck (en-tête de `scripts/verify-all.sh`). Surcharges possibles,
citées par l'en-tête du script :

```bash
API_URL=http://127.0.0.1:8080 WEB_URL=http://127.0.0.1:5173 bash scripts/verify-all.sh
```
