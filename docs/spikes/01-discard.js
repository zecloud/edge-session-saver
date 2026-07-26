/**
 * Spike 1 — tabs.discard sur un onglet fraîchement créé.
 *
 * À coller dans la console du service worker (edge://extensions -> "Service worker").
 * Ouvre une fenêtre, y crée N onglets non actifs, tente de les décharger
 * immédiatement, puis mesure l'état réel après stabilisation.
 */
(async () => {
  const N = 12;
  const URLS = Array.from({ length: N }, (_, i) => `https://example.com/?spike=${i}`);

  const win = await chrome.windows.create({ url: 'about:blank', state: 'normal', focused: false });
  const placeholderId = win.tabs[0].id;

  const results = [];
  let peakLoading = 0;

  for (const [i, url] of URLS.entries()) {
    const tab = await chrome.tabs.create({ windowId: win.id, url, active: false, index: i + 1 });
    let discardResult;
    let threw = null;
    try {
      discardResult = await chrome.tabs.discard(tab.id);
    } catch (err) {
      threw = String(err);
    }
    const after = await chrome.tabs.get(tab.id).catch(() => null);
    results.push({
      i,
      tabId: tab.id,
      discardReturnedUndefined: discardResult === undefined,
      threw,
      discardedImmediately: after?.discarded === true,
      statusImmediately: after?.status,
    });

    const loading = (await chrome.tabs.query({ windowId: win.id })).filter(
      (t) => t.status === 'loading',
    ).length;
    peakLoading = Math.max(peakLoading, loading);
  }

  await new Promise((r) => setTimeout(r, 2000));
  const settled = await chrome.tabs.query({ windowId: win.id });

  // Cas particulier : l'onglet actif est-il déchargeable ?
  let activeDiscardResult = 'n/a';
  try {
    activeDiscardResult = String(await chrome.tabs.discard(placeholderId));
  } catch (err) {
    activeDiscardResult = `threw: ${err}`;
  }

  console.table(results);
  console.log({
    total: N,
    discardReturnedUndefined: results.filter((r) => r.discardReturnedUndefined).length,
    discardedImmediately: results.filter((r) => r.discardedImmediately).length,
    discardedAfter2s: settled.filter((t) => t.discarded).length,
    stillLoadingAfter2s: settled.filter((t) => t.status === 'loading').length,
    peakLoading,
    activeTabDiscard: activeDiscardResult,
  });
  console.log('Fenêtre de spike laissée ouverte pour inspection réseau — id:', win.id);
})();
