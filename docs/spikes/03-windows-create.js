/**
 * Spike 3 — windows.create : combinaisons state x bounds x type.
 *
 * Vérifie quelles combinaisons sont acceptées et si la géométrie est restituée.
 * À coller dans la console du service worker. Ferme les fenêtres créées à la fin.
 */
(async () => {
  const BOUNDS = { left: 120, top: 80, width: 900, height: 620 };
  const cases = [
    { label: "state 'normal' + bounds", props: { state: 'normal', ...BOUNDS } },
    { label: "state 'maximized' + bounds", props: { state: 'maximized', ...BOUNDS } },
    { label: "state 'minimized' + bounds", props: { state: 'minimized', ...BOUNDS } },
    { label: "state 'fullscreen' + bounds", props: { state: 'fullscreen', ...BOUNDS } },
    { label: "state 'maximized' seul", props: { state: 'maximized' } },
    { label: 'bounds seuls', props: { ...BOUNDS } },
    { label: "type 'popup' + bounds", props: { type: 'popup', ...BOUNDS } },
  ];

  const rows = [];
  const toClose = [];

  for (const c of cases) {
    try {
      const win = await chrome.windows.create({ url: 'about:blank', focused: false, ...c.props });
      toClose.push(win.id);
      const fresh = await chrome.windows.get(win.id);
      rows.push({
        cas: c.label,
        ok: true,
        stateDemande: c.props.state ?? '(défaut)',
        stateObtenu: fresh.state,
        geometrie: `${fresh.left},${fresh.top} ${fresh.width}x${fresh.height}`,
        geometrieFidele:
          c.props.left === undefined ||
          (fresh.left === BOUNDS.left &&
            fresh.top === BOUNDS.top &&
            fresh.width === BOUNDS.width &&
            fresh.height === BOUNDS.height),
      });
    } catch (err) {
      rows.push({ cas: c.label, ok: false, erreur: String(err) });
    }
  }

  // Séquence recommandée : créer en normal + bounds, puis windows.update({state}).
  try {
    const win = await chrome.windows.create({
      url: 'about:blank',
      focused: false,
      state: 'normal',
      ...BOUNDS,
    });
    toClose.push(win.id);
    await chrome.windows.update(win.id, { state: 'maximized' });
    const fresh = await chrome.windows.get(win.id);
    rows.push({
      cas: 'normal+bounds puis update({maximized})',
      ok: true,
      stateObtenu: fresh.state,
    });
  } catch (err) {
    rows.push({ cas: 'normal+bounds puis update', ok: false, erreur: String(err) });
  }

  // Le premier onglet peut-il être créé épinglé via windows.create ?
  try {
    const win = await chrome.windows.create({ url: 'https://example.com', focused: false });
    toClose.push(win.id);
    const first = win.tabs[0];
    await chrome.tabs.update(first.id, { pinned: true });
    const after = await chrome.tabs.get(first.id);
    rows.push({
      cas: 'premier onglet épinglé via tabs.update',
      ok: true,
      pinnedApresCreate: first.pinned,
      pinnedApresUpdate: after.pinned,
    });
  } catch (err) {
    rows.push({ cas: 'premier onglet épinglé', ok: false, erreur: String(err) });
  }

  console.table(rows);
  console.log('Fermeture des fenêtres de spike dans 5 s…');
  setTimeout(() => toClose.forEach((id) => chrome.windows.remove(id).catch(() => {})), 5000);
})();
