# Spikes API — protocole de mesure sur Edge réel

Ces cinq spikes lèvent les inconnues techniques identifiées en revue. Ils **doivent
être exécutés manuellement sur une installation Edge réelle** : aucun mock ne peut
les valider. Chaque spike se lance depuis la console du service worker
(`edge://extensions` → Edge Session Saver → « Service worker »), en collant le
snippet correspondant.

Reporte les résultats dans le tableau de chaque section, puis ajuste les constantes
de `src/types.ts` (`MAX_UNDISCARDED_TABS`, `HEARTBEAT_STALE_MS`) et le
`minimum_chrome_version` du manifest si les mesures le justifient.

---

## Spike 1 — `tabs.discard` sur un onglet fraîchement créé

**Question** : la stratégie « créer puis décharger immédiatement » évite-t-elle
réellement le chargement, et à quel taux échoue-t-elle ?

**Snippet** : `01-discard.js`

| Métrique | Valeur observée |
|---|---|
| `discard()` renvoie `undefined` sans rejeter | |
| Onglets réellement `discarded: true` après 2 s | |
| Onglets encore en `status: 'loading'` au pic | |
| Requêtes réseau déclenchées | |
| Comportement sur l'onglet actif | |

**Décision attendue** : valider ou ajuster `MAX_UNDISCARDED_TABS` (actuellement 5) et
confirmer l'utilité du placeholder `about:blank` actif.

### Mesures partielles déjà obtenues (Chromium 1234 headful, via la suite E2E)

Ces observations proviennent du harnais Playwright et **ne remplacent pas** la mesure
sur Edge, mais elles lèvent déjà deux incertitudes :

| Observation | Résultat |
|---|---|
| `tabs.discard()` sur un onglet créé `active: false` | réussit, `discarded: true`, `status: 'unloaded'` |
| Identifiant de l'onglet après déchargement | **change** (l'onglet déchargé reçoit un nouvel `id`) |
| Conséquence pour le code | le mapping `savedTabId → runtimeTabId` doit être reconstruit par position après les déchargements — c'est ce que fait déjà `buildTabIdMap()` dans `src/core/restore.ts`. Les ids journalisés dans `createdTabIds` sont donc potentiellement périmés et ne doivent jamais servir à piloter une action |
| Effet sur Playwright | décharger un onglet fait tomber la connexion CDP et ferme le navigateur → `neutralizeDiscard()` dans `e2e/helpers.ts` |

Restent à mesurer sur Edge : le taux d'échec réel, le pic d'onglets en `status: 'loading'`
et les requêtes réseau déclenchées.

---

## Spike 2 — Durée de vie du service worker MV3

**Question** : au bout de combien de temps une opération longue est-elle coupée ?

**Snippet** : `02-sw-lifetime.js`

| Métrique | Valeur observée |
|---|---|
| Suspension après inactivité pure | |
| Suspension malgré des appels `chrome.*` répétés | |
| Durée maximale d'une opération continue | |

**Décision attendue** : granularité des checkpoints de `RestoreOperation` et valeur de
`HEARTBEAT_STALE_MS` (actuellement 60 s).

---

## Spike 3 — `windows.create` : `state` × bounds × `type`

**Question** : quelles combinaisons sont valides, et la géométrie est-elle restituée ?

**Snippet** : `03-windows-create.js`

| Combinaison | Résultat |
|---|---|
| `state: 'normal'` + bounds | |
| `state: 'maximized'` + bounds | |
| `state: 'maximized'` seul | |
| `type: 'popup'` + bounds | |
| `windows.update({state})` après création | |
| Premier onglet créable épinglé ? | |

**Décision attendue** : confirmer la séquence « créer en `normal` + bounds → épingler →
`windows.update({state})` » implémentée dans `src/core/restore.ts`.

---

## Spike 4 — `chrome.tabGroups` sur Edge

**Question** : l'API est-elle disponible et complète sur la version ciblée ?

**Snippet** : `04-tabgroups.js`

| Métrique | Valeur observée |
|---|---|
| Version d'Edge testée | |
| `chrome.tabGroups` défini | |
| `tabs.group()` puis `tabGroups.update()` | |
| Couleurs acceptées | |
| `collapsed` respecté | |

**Décision attendue** : figer `minimum_chrome_version` (actuellement `114`).

---

## Spike 5 — Blob et `<input type=file>` : popup vs page d'extension

**Question** : le popup éphémère peut-il exporter/importer de façon fiable ?

**Procédure manuelle** : ouvrir le popup, déclencher un export, **fermer immédiatement
le popup** (clic hors popup) ; répéter depuis `transfer.html` ouvert en onglet.

| Contexte | Export abouti | Import abouti |
|---|---|---|
| Popup, fermé immédiatement | | |
| Popup, laissé ouvert | | |
| Page `transfer.html` en onglet | | |

**Décision attendue** : confirmer le choix d'une page dédiée (déjà implémenté dans
`src/transfer/`).
