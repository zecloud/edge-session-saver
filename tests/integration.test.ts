/**
 * Tests d'intégration bout-en-bout : ils traversent RÉELLEMENT le routeur du
 * service worker (`src/background/index.ts`) via `chrome.runtime.sendMessage`,
 * en passant par le helper typé `sendRequest` qu'utilise l'UI.
 *
 * C'est ce qui prouve que le câblage complet fonctionne — les autres suites ne
 * testent que les modules isolément.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeChrome, type FakeChrome } from './fake-chrome';
import { sendRequest } from '@/core/messages';
import { configureRestoreTiming } from '@/core/restore';
import { sessionsAreEquivalent } from '@/core/serialization';
import { MAX_UNDISCARDED_TABS, SESSION_KEY_PREFIX, type SessionRecord } from '@/types';

/**
 * Le service worker s'enregistre au moment de l'import. Comme `chrome` doit
 * exister avant, on installe le faux global puis on (ré)importe le module avec un
 * registre de modules réinitialisé.
 */
async function bootWorker(fake: FakeChrome): Promise<void> {
  vi.resetModules();
  // `resetModules` recrée aussi le module `errors`, donc son logger repasse à
  // l'état actif : on le refait taire sur cette nouvelle instance.
  const errors = await import('@/core/errors');
  errors.setLoggingEnabled(false);
  await import('@/background/index');
  expect(fake.messageListeners.length).toBeGreaterThan(0);
}

describe('intégration : popup <-> service worker', () => {
  let fake: FakeChrome;

  beforeEach(async () => {
    configureRestoreTiming({ sleep: async () => undefined, retryDelaysMs: [0, 0] });
    fake = installFakeChrome();
    await bootWorker(fake);
  });

  it('sauvegarde toutes les fenêtres, les liste, puis les restaure à l’identique', async () => {
    fake.seedWindow({ state: 'normal' }, [
      { url: 'https://a.example/1', pinned: true, active: false },
      { url: 'https://a.example/2', active: true },
      { url: 'edge://settings', active: false },
    ]);
    fake.seedWindow({ state: 'normal' }, [
      { url: 'https://b.example/1', active: true },
      { url: 'https://b.example/2', active: false },
    ]);

    const { session } = await sendRequest({ type: 'session/saveAll', name: 'Ma session' });
    expect(session.stats.windowCount).toBe(2);
    expect(session.stats.tabCount).toBe(5);
    expect(session.stats.restorableTabCount).toBe(4);
    expect(session.stats.skippedTabCount).toBe(1);

    const { entries } = await sendRequest({ type: 'session/list' });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.name).toBe('Ma session');

    // On repart d'un navigateur vide, comme après un redémarrage, en conservant
    // le stockage de l'extension.
    const savedStorage = fake.storageData;
    fake = installFakeChrome();
    fake.storageData = savedStorage;
    await bootWorker(fake);
    fake.seedWindow({}, [{ url: 'https://start.example', active: true }]);
    const windowsBefore = fake.windows.length;

    const result = await sendRequest({
      type: 'restore/start',
      sessionId: session.id,
      mode: 'new-windows',
      confirmed: false,
    });
    expect('report' in result).toBe(true);
    if (!('report' in result)) throw new Error('rapport attendu');

    expect(result.report.restoredWindows).toBe(2);
    expect(result.report.restoredTabs).toBe(4);
    expect(result.report.skippedTabs).toBe(1);
    expect(result.report.failedWindows).toBe(0);
    expect(result.report.failedTabs).toBe(0);

    expect(fake.windows.length).toBe(windowsBefore + 2);

    const restored = fake.windows.slice(windowsBefore);
    const urlsByWindow = restored.map((w) =>
      fake.tabs
        .filter((t) => t.windowId === w.id)
        .sort((a, b) => a.index - b.index)
        .map((t) => t.url),
    );

    // Ordre exact, épinglé en tête, et aucun placeholder about:blank résiduel.
    expect(urlsByWindow[0]).toEqual(['https://a.example/1', 'https://a.example/2']);
    expect(urlsByWindow[1]).toEqual(['https://b.example/1', 'https://b.example/2']);
    expect(fake.tabs.some((t) => t.url === 'about:blank' && t.windowId !== 1)).toBe(false);

    const firstRestoredWindow = restored[0]!;
    const pinned = fake.tabs.filter((t) => t.windowId === firstRestoredWindow.id && t.pinned);
    expect(pinned.map((t) => t.url)).toEqual(['https://a.example/1']);

    // Aucune URL non restaurable n'a été ouverte.
    expect(fake.tabs.some((t) => t.url === 'edge://settings')).toBe(false);
  });

  it('exporte puis réimporte dans un profil vierge sans perte (round-trip)', async () => {
    fake.seedWindow({}, [{ url: 'https://a.example/1', active: true }]);
    const { session } = await sendRequest({ type: 'session/saveAll', name: 'À exporter' });

    const { envelope } = await sendRequest({ type: 'transfer/export' });
    expect(envelope.sessions).toHaveLength(1);

    // Le fichier JSON réellement écrit sur disque, puis relu.
    const roundTripped = JSON.parse(JSON.stringify(envelope, null, 2)) as typeof envelope;

    fake = installFakeChrome();
    await bootWorker(fake);

    const imported = await sendRequest({
      type: 'transfer/import',
      envelope: roundTripped,
      strategy: 'skip',
    });
    expect(imported).toEqual({ imported: 1, skipped: 0, overwritten: 0 });

    const stored = fake.storageData[`${SESSION_KEY_PREFIX}${session.id}`] as SessionRecord;
    expect(sessionsAreEquivalent(stored, session)).toBe(true);
    // `origin` ne doit surtout pas devenir 'import'.
    expect(stored.origin).toBe('manual-all');
  });

  it('demande confirmation au-delà des seuils, puis restaure une fois confirmé', async () => {
    const manyTabs = Array.from({ length: 60 }, (_, i) => ({
      url: `https://big.example/${i}`,
      active: i === 0,
    }));
    fake.seedWindow({}, manyTabs);
    const { session } = await sendRequest({ type: 'session/saveAll', name: 'Grosse session' });

    const first = await sendRequest({
      type: 'restore/start',
      sessionId: session.id,
      mode: 'new-windows',
      confirmed: false,
    });
    expect(first).toEqual({ confirmationRequired: true });

    const second = await sendRequest({
      type: 'restore/start',
      sessionId: session.id,
      mode: 'new-windows',
      confirmed: true,
    });
    expect('report' in second).toBe(true);
    if (!('report' in second)) throw new Error('rapport attendu');
    expect(second.report.restoredTabs).toBe(60);
  });

  it('restaure dans la fenêtre courante sans ouvrir de nouvelle fenêtre', async () => {
    fake.seedWindow({}, [
      { url: 'https://a.example/1', active: true },
      { url: 'https://a.example/2', active: false },
    ]);
    const { session } = await sendRequest({ type: 'session/saveAll', name: 'Fusion' });

    const windowsBefore = fake.windows.length;
    const result = await sendRequest({
      type: 'restore/start',
      sessionId: session.id,
      mode: 'current-window',
      confirmed: true,
    });
    if (!('report' in result)) throw new Error('rapport attendu');

    expect(fake.windows.length).toBe(windowsBefore);
    expect(result.report.restoredTabs).toBe(2);
  });

  it('remonte les erreurs métier sous forme typée plutôt que de les avaler', async () => {
    await expect(sendRequest({ type: 'session/get', sessionId: 'inconnu' })).rejects.toMatchObject({
      code: 'SESSION_NOT_FOUND',
    });

    await expect(sendRequest({ type: 'restore/resume' })).rejects.toMatchObject({
      code: 'NO_OPERATION_TO_RESUME',
    });
  });

  it('renomme et supprime une session de bout en bout', async () => {
    fake.seedWindow({}, [{ url: 'https://a.example/1', active: true }]);
    const { session } = await sendRequest({ type: 'session/saveAll', name: 'Avant' });

    const { entry } = await sendRequest({
      type: 'session/rename',
      sessionId: session.id,
      name: 'Après',
    });
    expect(entry.name).toBe('Après');

    const { deleted } = await sendRequest({ type: 'session/delete', sessionId: session.id });
    expect(deleted).toBe(true);
    const { entries } = await sendRequest({ type: 'session/list' });
    expect(entries).toHaveLength(0);
  });

  it('expose l’usage du stockage', async () => {
    const usage = await sendRequest({ type: 'storage/usage' });
    expect(usage.quotaBytes).toBeGreaterThan(0);
    expect(usage.bytesInUse).toBeGreaterThanOrEqual(0);
    expect(usage.safeRemainingBytes).toBeLessThanOrEqual(usage.quotaBytes);
  });

  it('rejette proprement un message inconnu', async () => {
    const response = await fake.deliverMessage({ type: 'n/existe/pas' });
    expect(response).toMatchObject({ ok: false, error: { code: 'UNKNOWN' } });
  });

  /**
   * Critère d'acceptation n°8 (volet vérifiable hors navigateur réel) : une session
   * de 100 onglets se restaure intégralement, sans échec, en gardant l'immense
   * majorité des onglets déchargés et au plus MAX_UNDISCARDED_TABS en chargement.
   * Les seuils temporels réels se mesurent via docs/spikes.
   */
  it('restaure une session de 100 onglets sans échec et en gardant les onglets déchargés', async () => {
    const tabs = Array.from({ length: 100 }, (_, i) => ({
      url: `https://scale.example/${i}`,
      active: i === 0,
      pinned: i < 3,
    }));
    fake.seedWindow({}, tabs);

    const { session } = await sendRequest({ type: 'session/saveAll', name: '100 onglets' });
    expect(session.stats.restorableTabCount).toBe(100);

    const savedStorage = fake.storageData;
    fake = installFakeChrome();
    fake.storageData = savedStorage;
    await bootWorker(fake);

    const result = await sendRequest({
      type: 'restore/start',
      sessionId: session.id,
      mode: 'new-windows',
      confirmed: true,
    });
    if (!('report' in result)) throw new Error('rapport attendu');

    expect(result.report.restoredTabs).toBe(100);
    expect(result.report.failedTabs).toBe(0);
    expect(result.report.failedWindows).toBe(0);

    const restoredWindow = fake.windows[fake.windows.length - 1]!;
    const restoredTabs = fake.tabs.filter((t) => t.windowId === restoredWindow.id);
    expect(restoredTabs).toHaveLength(100);

    // Ordre exact conservé, épinglés en tête.
    const urls = [...restoredTabs].sort((a, b) => a.index - b.index).map((t) => t.url);
    expect(urls).toEqual(tabs.map((t) => t.url));
    expect(restoredTabs.filter((t) => t.pinned)).toHaveLength(3);

    // L'onglet actif ne peut jamais être déchargé : on tolère exactement celui-là.
    const notDiscarded = restoredTabs.filter((t) => !t.discarded);
    expect(notDiscarded.length).toBeLessThanOrEqual(MAX_UNDISCARDED_TABS);
    expect(restoredTabs.filter((t) => t.discarded).length / restoredTabs.length).toBeGreaterThanOrEqual(0.9);
    expect(restoredTabs.filter((t) => t.status === 'loading').length).toBeLessThanOrEqual(
      MAX_UNDISCARDED_TABS,
    );
  });
});
