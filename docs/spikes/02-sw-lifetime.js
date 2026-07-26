/**
 * Spike 2 — durée de vie du service worker MV3.
 *
 * Deux variantes à exécuter séparément, dans la console du service worker.
 * Le résultat est écrit dans chrome.storage.local (clé 'spike:sw-lifetime')
 * car la console est perdue quand le worker est terminé : relis la clé après coup.
 */

// Variante A — boucle SANS appel aux API chrome.* (inactivité réelle).
globalThis.spikeIdle = async () => {
  const startedAt = Date.now();
  await chrome.storage.local.set({ 'spike:sw-lifetime': { variant: 'idle', startedAt, ticks: 0 } });
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    console.log('idle tick', ticks, `${Math.round((Date.now() - startedAt) / 1000)}s`);
  }, 1000);
  setTimeout(() => clearInterval(timer), 15 * 60 * 1000);
};

// Variante B — boucle AVEC un appel chrome.* à chaque tick (l'API prolonge-t-elle la vie ?).
globalThis.spikeBusy = async () => {
  const startedAt = Date.now();
  let ticks = 0;
  const tick = async () => {
    ticks += 1;
    const elapsedMs = Date.now() - startedAt;
    // Chaque écriture est un appel d'API d'extension : c'est ce qui est censé
    // réarmer le compteur d'inactivité (~30 s).
    await chrome.storage.local.set({
      'spike:sw-lifetime': { variant: 'busy', startedAt, ticks, elapsedMs },
    });
    console.log('busy tick', ticks, `${Math.round(elapsedMs / 1000)}s`);
    if (elapsedMs < 15 * 60 * 1000) setTimeout(tick, 5000);
  };
  await tick();
};

// Relecture après suspension présumée.
globalThis.spikeRead = async () => {
  const { 'spike:sw-lifetime': v } = await chrome.storage.local.get('spike:sw-lifetime');
  console.log('dernier état persisté :', v, 'soit', Math.round(v.elapsedMs / 1000), 's de survie');
};

console.log('Spike 2 prêt. Lance spikeIdle() ou spikeBusy(), attends, puis spikeRead().');
