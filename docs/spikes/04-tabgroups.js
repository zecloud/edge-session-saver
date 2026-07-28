/**
 * Spike 4 — chrome.tabGroups sur Edge.
 *
 * Vérifie la disponibilité de l'API, la séquence tabs.group() + tabGroups.update(),
 * les couleurs acceptées et le respect de `collapsed`.
 * À coller dans la console du service worker.
 */
(async () => {
  console.log('userAgent :', navigator.userAgent);
  console.log('chrome.tabGroups défini :', typeof chrome.tabGroups !== 'undefined');
  if (typeof chrome.tabGroups === 'undefined') {
    console.warn("L'API tabGroups est absente : la dégradation propre du code doit s'appliquer.");
    return;
  }

  const win = await chrome.windows.create({ url: 'about:blank', focused: false, state: 'normal' });
  const tabs = [];
  for (let i = 0; i < 3; i++) {
    tabs.push(await chrome.tabs.create({ windowId: win.id, url: `https://example.com/?g=${i}`, active: false }));
  }

  const groupId = await chrome.tabs.group({
    tabIds: tabs.map((t) => t.id),
    createProperties: { windowId: win.id },
  });
  console.log('groupId créé :', groupId);

  const COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
  const colorResults = [];
  for (const color of COLORS) {
    try {
      await chrome.tabGroups.update(groupId, { color });
      colorResults.push({ color, ok: true });
    } catch (err) {
      colorResults.push({ color, ok: false, erreur: String(err) });
    }
  }
  console.table(colorResults);

  await chrome.tabGroups.update(groupId, { title: 'Spike', color: 'blue', collapsed: true });
  const group = await chrome.tabGroups.get(groupId);
  console.log('état final du groupe :', {
    title: group.title,
    color: group.color,
    collapsed: group.collapsed,
    titreRespecte: group.title === 'Spike',
    collapsedRespecte: group.collapsed === true,
  });

  // Les onglets portent-ils bien le groupId ?
  const grouped = await chrome.tabs.query({ windowId: win.id });
  console.table(grouped.map((t) => ({ id: t.id, url: t.url, groupId: t.groupId })));

  console.log('Fermeture de la fenêtre de spike dans 5 s…');
  setTimeout(() => chrome.windows.remove(win.id).catch(() => {}), 5000);
})();
