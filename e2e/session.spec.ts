import { createServer, type Server } from 'node:http';
import { test, expect } from '@playwright/test';
import {
  callWorker,
  neutralizeDiscard,
  launchWithExtension,
  newProfileDir,
  removeProfileDir,
  snapshotBrowser,
  waitFor,
  type Harness,
} from './helpers';
import type { RestoreReport, SessionRecord, SessionsIndexEntry } from '../src/types';
import type { ExportEnvelope } from '../src/types';

/**
 * Les URL de test doivent passer l'allow-list de protocoles (`http`/`https`),
 * sans dépendre du réseau : on sert des pages triviales en local.
 */
let server: Server;
let origin: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>page ${req.url}</title><h1>${req.url}</h1>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address === 'string' || address === null) throw new Error('adresse serveur invalide');
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Recrée un état navigateur déterministe : 2 fenêtres, 5 onglets restaurables. */
async function buildBrowserState(harness: Harness): Promise<void> {
  await harness.client.evaluate(async (base: string) => {
    const current = await chrome.windows.getCurrent();

    // Fenêtre 1 : 3 onglets dont 1 épinglé, groupés par deux.
    const w1 = await chrome.windows.create({ url: `${base}/a`, focused: false });
    const first = w1.tabs![0]!;
    await chrome.tabs.update(first.id!, { pinned: true });
    const t2 = await chrome.tabs.create({ windowId: w1.id!, url: `${base}/b`, active: false });
    const t3 = await chrome.tabs.create({ windowId: w1.id!, url: `${base}/c`, active: false });
    const groupId = await chrome.tabs.group({
      tabIds: [t2.id!, t3.id!],
      createProperties: { windowId: w1.id! },
    });
    await chrome.tabGroups.update(groupId, { title: 'Travail', color: 'blue' });

    // Fenêtre 2 : 2 onglets simples.
    const w2 = await chrome.windows.create({ url: `${base}/d`, focused: false });
    await chrome.tabs.create({ windowId: w2.id!, url: `${base}/e`, active: false });

    // La fenêtre du client (popup.html) n'est pas restaurable : on la laisse,
    // elle sera comptée dans skippedTabCount.
    void current;
  }, origin);

  // Laisser les onglets se stabiliser avant capture.
  await waitFor(async () => {
    const windows = await snapshotBrowser(harness);
    return windows.filter((w) => w.tabs.some((t) => t.url.startsWith(origin))).length === 2;
  });
}

test('sauvegarde, redémarrage sur le même profil, puis restauration fidèle', async () => {
  const profile = newProfileDir();
  let saved: { id: string; stats: Record<string, number> };

  // --- Lancement 1 : construire l'état et le sauvegarder ---------------------
  {
    const harness = await launchWithExtension(profile);
    await buildBrowserState(harness);

    const { session } = await callWorker<{ session: SessionRecord }>(harness, {
      type: 'session/saveAll',
      name: 'Session E2E',
    });

    expect(session.stats.tabCount).toBe(
      session.stats.restorableTabCount + session.stats.skippedTabCount,
    );
    expect(session.stats.restorableTabCount).toBe(5);
    saved = { id: session.id, stats: session.stats };

    await harness.context.close();
  }

  // --- Lancement 2 : MÊME profil, l'extension redémarre à froid --------------
  {
    const harness = await launchWithExtension(profile);
    await neutralizeDiscard(harness);

    const { entries } = await callWorker<{ entries: SessionsIndexEntry[] }>(harness, { type: 'session/list' });
    expect(entries.map((e) => e.id)).toContain(saved.id);
    expect(entries.find((e) => e.id === saved.id).name).toBe('Session E2E');

    const before = await snapshotBrowser(harness);
    const result = await callWorker<{ report: RestoreReport } | { confirmationRequired: true }>(
      harness,
      {
        type: 'restore/start',
        sessionId: saved.id,
        mode: 'new-windows',
        confirmed: false,
      },
    );
    expect('confirmationRequired' in result).toBe(false);
    expect((result as { report: RestoreReport }).report.failedWindows).toBe(0);

    // Deux fenêtres supplémentaires contenant les URL du serveur local.
    await waitFor(async () => {
      const windows = await snapshotBrowser(harness);
      const restored = windows.filter((w) => w.tabs.some((t) => t.url.startsWith(origin)));
      return restored.length >= before.length + 2 - 2 && windows.length >= before.length + 2;
    });

    const after = await snapshotBrowser(harness);
    const newWindows = after.filter((w) => !before.some((b) => b.id === w.id));
    expect(newWindows).toHaveLength(2);

    const urls = newWindows.flatMap((w) => w.tabs.map((t) => t.url)).sort();
    expect(urls).toEqual(
      [`${origin}/a`, `${origin}/b`, `${origin}/c`, `${origin}/d`, `${origin}/e`].sort(),
    );

    // Ordre + épinglage + groupe de la fenêtre à 3 onglets.
    const w3 = newWindows.find((w) => w.tabs.length === 3)!;
    expect(w3.tabs.map((t) => t.url)).toEqual([`${origin}/a`, `${origin}/b`, `${origin}/c`]);
    expect(w3.tabs[0]!.pinned).toBe(true);
    expect(w3.tabs[1]!.pinned).toBe(false);
    expect(w3.groups).toHaveLength(1);
    expect(w3.groups[0]!.title).toBe('Travail');
    expect(w3.groups[0]!.color).toBe('blue');
    expect(w3.tabs[1]!.groupId).toBe(w3.groups[0]!.id);
    expect(w3.tabs[2]!.groupId).toBe(w3.groups[0]!.id);
    expect(w3.tabs[0]!.groupId).toBe(-1);

    await harness.context.close();
  }

  removeProfileDir(profile);
});

test('« Restaurer ici » n’ouvre aucune nouvelle fenêtre', async () => {
  const profile = newProfileDir();
  const harness = await launchWithExtension(profile);
  await neutralizeDiscard(harness);

  await buildBrowserState(harness);
  const { session } = await callWorker<{ session: SessionRecord }>(harness, {
    type: 'session/saveAll',
    name: 'Fusion',
  });

  const before = await snapshotBrowser(harness);
  await callWorker(harness, {
    type: 'restore/start',
    sessionId: session.id,
    mode: 'current-window',
    confirmed: false,
  });

  await waitFor(async () => {
    const windows = await snapshotBrowser(harness);
    const total = windows.reduce((n, w) => n + w.tabs.length, 0);
    const totalBefore = before.reduce((n, w) => n + w.tabs.length, 0);
    return total >= totalBefore + 5;
  });

  const after = await snapshotBrowser(harness);
  expect(after).toHaveLength(before.length);

  await harness.context.close();
  removeProfileDir(profile);
});

test('export puis import dans un profil vierge conserve les sessions', async () => {
  const sourceProfile = newProfileDir();
  const targetProfile = newProfileDir();

  const source = await launchWithExtension(sourceProfile);
  await buildBrowserState(source);
  const { session: original } = await callWorker<{ session: SessionRecord }>(source, {
    type: 'session/saveAll',
    name: 'À transférer',
  });
  const { envelope } = await callWorker<{ envelope: ExportEnvelope }>(source, { type: 'transfer/export' });
  await source.context.close();

  const target = await launchWithExtension(targetProfile);
  const imported = await callWorker<{ imported: number; skipped: number; overwritten: number }>(
    target,
    {
      type: 'transfer/import',
      envelope,
      strategy: 'keep-both',
    },
  );
  expect(imported.imported).toBe(1);

  const { session: roundTripped } = await callWorker<{ session: SessionRecord }>(target, {
    type: 'session/get',
    sessionId: original.id,
  });
  expect(roundTripped).toEqual(original);

  await target.context.close();
  removeProfileDir(sourceProfile);
  removeProfileDir(targetProfile);
});
