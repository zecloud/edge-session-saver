# edge-session-saver

Extension **Microsoft Edge (Manifest V3)** qui sauvegarde et restaure toutes les
fenêtres et tous les onglets du navigateur.

## Fonctionnalités (MVP)

- Sauvegarder en une session nommée **toutes les fenêtres** ou **la fenêtre courante**.
- Lister, renommer, supprimer les sessions.
- Restaurer une session en **recréant les fenêtres** (ordre des onglets, épinglés,
  groupes, géométrie, état de fenêtre) ou en **fusionnant dans la fenêtre courante**.
- Reprendre une restauration interrompue **sans dupliquer** fenêtres ni onglets.
- Exporter / importer les sessions en JSON depuis une page dédiée.

## Permissions

Seulement trois, et **aucune permission d'hôte** :

| Permission | Pourquoi |
|---|---|
| `tabs` | lire `url`, `pendingUrl`, `title` des onglets |
| `storage` | persister les sessions (`chrome.storage.local`, quota 10 Mo) |
| `tabGroups` | lire et recréer les groupes d'onglets |

L'export n'utilise pas la permission `downloads` (Blob + `<a download>`).
La navigation InPrivate est hors périmètre.

## Installation en développement

```bash
npm install
npm run build      # typecheck + build vers dist/
```

Puis dans Edge : `edge://extensions` → activer « Mode développeur » →
« Charger l'extension non empaquetée » → sélectionner le dossier `dist/`.

`npm run dev` reconstruit en continu ; recharge l'extension depuis
`edge://extensions` après chaque build.

## Scripts

| Commande | Rôle |
|---|---|
| `npm run build` | `tsc --noEmit` puis build Vite vers `dist/` |
| `npm run typecheck` | vérification de types seule |
| `npm run lint` | ESLint |
| `npm test` | tests unitaires Vitest |
| `npm run test:watch` | Vitest en mode watch |
| `npm run test:e2e` | build puis tests E2E Playwright (Chromium headful) |

### Tests E2E

`npm run test:e2e` lance Chromium avec l'extension chargée sur un **profil
persistant** (`launchPersistentContext`). Le scénario principal ferme le
navigateur puis le **relance sur le même profil** : c'est la seule façon de
vérifier qu'une session survit à un redémarrage réel.

Prérequis : `npx playwright install chromium`. Le navigateur doit être headful
(le chargement d'extension l'exige) ; sur un runner sans écran, préfixer par
`xvfb-run -a`.

Limite connue : `chrome.tabs.discard` fait tomber la connexion CDP de Playwright
et ferme le navigateur. Le déchargement est donc neutralisé pendant les E2E
(`neutralizeDiscard()` dans `e2e/helpers.ts`) ; il reste couvert par les tests
unitaires et par le spike 01.

## Architecture

```
src/
  manifest.json          MV3
  types.ts               modèle de données partagé
  background/index.ts    service worker : routeur de messages (stateless)
  core/
    urls.ts              allow-list de protocoles restaurables
    capture.ts           état du navigateur -> SessionRecord
    storage.ts           session:<id> = vérité, sessions:index = cache
    restore.ts           moteur de restauration + machine d'état persistée
    serialization.ts     export/import JSON validé
    messages.ts          contrat de messagerie typé
    errors.ts            AppError + logger
  popup/                 UI principale
  transfer/              page d'export/import (onglet dédié)
  ui/format.ts           helpers d'affichage purs
tests/                   Vitest + mock chrome.* (tests/fake-chrome.ts)
e2e/                     Playwright, profil persistant + extension chargée
docs/spikes/             protocoles de mesure sur Edge réel
```

### Décisions structurantes

- **Le service worker est stateless.** MV3 le termine après ~30 s d'inactivité et
  peut couper une opération longue : aucun état n'est gardé en mémoire entre deux
  messages, tout transite par `chrome.storage.local`.
- **`session:<id>` est la source de vérité, `sessions:index` un cache
  reconstructible.** `chrome.storage.local` n'offrant ni transaction ni
  compare-and-swap, la cohérence repose sur un ordre d'écriture strict (session
  puis index) et une réconciliation, jamais sur un « rollback ».
- **Déchargement best-effort, pas « chargement paresseux ».** `tabs.create({url})`
  déclenche la navigation immédiatement ; les onglets sont donc créés inactifs puis
  `tabs.discard()` est appelé et son résultat *vérifié* (il peut résoudre
  `undefined` sans échouer, et l'onglet actif n'est jamais déchargeable).
- **Création d'onglets strictement séquentielle**, épinglés puis non épinglés :
  des créations concurrentes décalent mutuellement les index.
- **Jamais `state: 'maximized'` avec des bounds** : la fenêtre est créée en
  `normal` + bounds, puis `windows.update({ state })` est appliqué en dernier.
- **Checkpoints avant et après chaque effet de bord**, afin qu'une reprise après
  suspension du worker ne recrée pas ce qui existe déjà. Il n'y a pas de reprise
  automatique au MVP (pas d'`alarms`) : elle est proposée à l'utilisateur.
- **Aucun fallback automatique** vers la fenêtre courante en cas d'échec : la
  fenêtre en échec est signalée, l'utilisateur décide.

## Spikes

Cinq inconnues d'API doivent être mesurées sur une installation Edge réelle avant
de figer les constantes de `src/types.ts` — voir `docs/spikes/README.md`.
