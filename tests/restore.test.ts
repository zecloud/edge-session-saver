import { describe, expect, it, beforeEach } from 'vitest';
import { installFakeChrome } from './fake-chrome';
import { AppError } from '@/core/errors';
import { saveSession, readRestoreOperation, writeRestoreOperation } from '@/core/storage';
import {
  SCHEMA_VERSION,
  HEARTBEAT_STALE_MS,
  type SavedGroup,
  type SavedTab,
  type SavedWindow,
  type SessionRecord,
} from '@/types';
import {
  abandonRestore,
  configureRestoreTiming,
  getActiveOperation,
  needsConfirmation,
  resumeRestore,
  startRestore,
} from '@/core/restore';

/* ------------------------------------------------------------------ */
/* Fabriques locales                                                   */
/* ------------------------------------------------------------------ */

let idCounter = 0;
function uid(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

function makeTab(overrides: Partial<SavedTab> = {}): SavedTab {
  return {
    id: uid('tab'),
    url: 'https://example.com/',
    title: 'Tab',
    index: 0,
    pinned: false,
    active: false,
    restorable: true,
    ...overrides,
  };
}

function makeWindow(tabs: SavedTab[], overrides: Partial<SavedWindow> = {}, groups: SavedGroup[] = []): SavedWindow {
  return {
    id: uid('win'),
    type: 'normal',
    state: 'normal',
    focused: false,
    tabs,
    groups,
    ...overrides,
  };
}

function makeSession(windows: SavedWindow[], overrides: Partial<SessionRecord> = {}): SessionRecord {
  let restorableTabCount = 0;
  let skippedTabCount = 0;
  for (const w of windows) {
    for (const t of w.tabs) {
      if (t.restorable) restorableTabCount += 1;
      else skippedTabCount += 1;
    }
  }
  const now = Date.now();
  return {
    id: uid('sess'),
    schemaVersion: SCHEMA_VERSION,
    name: 'Session de test',
    createdAt: now,
    updatedAt: now,
    origin: 'manual-all',
    windows,
    stats: {
      windowCount: windows.length,
      tabCount: restorableTabCount + skippedTabCount,
      restorableTabCount,
      skippedTabCount,
    },
    ...overrides,
  };
}

function twoWindowsThreeTabsSession(): SessionRecord {
  const win1 = makeWindow(
    [
      makeTab({ url: 'https://a1.com', index: 0, active: true }),
      makeTab({ url: 'https://a2.com', index: 1 }),
      makeTab({ url: 'https://a3.com', index: 2 }),
    ],
    { id: 'win-A' },
  );
  const win2 = makeWindow(
    [
      makeTab({ url: 'https://b1.com', index: 0 }),
      makeTab({ url: 'https://b2.com', index: 1, active: true }),
      makeTab({ url: 'https://b3.com', index: 2 }),
    ],
    { id: 'win-B' },
  );
  return makeSession([win1, win2]);
}

async function seedSession(session: SessionRecord): Promise<void> {
  await saveSession(session);
}

/* ------------------------------------------------------------------ */

beforeEach(() => {
  idCounter = 0;
  configureRestoreTiming({ sleep: async () => undefined, retryDelaysMs: [0, 0] });
});

describe('needsConfirmation', () => {
  it('exige confirmation au-delà du seuil de fenêtres ou d’onglets', () => {
    const manyWindows = Array.from({ length: 6 }, (_, i) =>
      makeWindow([makeTab({ url: `https://w${i}.com`, active: true })]),
    );
    const bigSession = makeSession(manyWindows);
    expect(needsConfirmation(bigSession)).toBe(true);

    const smallSession = makeSession([
      makeWindow([makeTab({ url: 'https://only.com', active: true })]),
    ]);
    expect(needsConfirmation(smallSession)).toBe(false);

    const manyTabsWindow = makeWindow(
      Array.from({ length: 51 }, (_, i) => makeTab({ url: `https://t${i}.com`, index: i, active: i === 0 })),
    );
    expect(needsConfirmation(makeSession([manyTabsWindow]))).toBe(true);
  });
});

describe('startRestore - nominal 2 fenêtres x 3 onglets', () => {
  it('crée le bon nombre de fenêtres, respecte l’ordre des URLs, pinned et active, sans placeholder résiduel', async () => {
    const fake = installFakeChrome();
    const session = twoWindowsThreeTabsSession();
    await seedSession(session);

    const report = await startRestore(session.id, 'new-windows', false);

    expect(report.restoredWindows).toBe(2);
    expect(report.restoredTabs).toBe(6);
    expect(report.failedWindows).toBe(0);
    expect(report.failedTabs).toBe(0);

    const createdWindows = fake.windows;
    expect(createdWindows).toHaveLength(2);

    const win1Tabs = fake.tabs.filter((t) => t.windowId === createdWindows[0]?.id).sort((a, b) => a.index - b.index);
    expect(win1Tabs.map((t) => t.url)).toEqual(['https://a1.com', 'https://a2.com', 'https://a3.com']);
    expect(win1Tabs.filter((t) => t.active)).toHaveLength(1);
    expect(win1Tabs.find((t) => t.active)?.url).toBe('https://a1.com');

    const win2Tabs = fake.tabs.filter((t) => t.windowId === createdWindows[1]?.id).sort((a, b) => a.index - b.index);
    expect(win2Tabs.map((t) => t.url)).toEqual(['https://b1.com', 'https://b2.com', 'https://b3.com']);
    expect(win2Tabs.find((t) => t.active)?.url).toBe('https://b2.com');

    // Aucun about:blank résiduel.
    expect(fake.tabs.some((t) => t.url === 'about:blank')).toBe(false);
  });
});

describe('onglets non restaurables', () => {
  it('sont ignorés et comptés dans report.skippedTabs', async () => {
    const fake = installFakeChrome();
    const win = makeWindow([
      makeTab({ url: 'https://ok.com', index: 0, active: true }),
      makeTab({ url: 'edge://settings', index: 1, restorable: false }),
      makeTab({ url: 'about:blank', index: 2, restorable: false }),
    ]);
    const session = makeSession([win]);
    await seedSession(session);

    const report = await startRestore(session.id, 'new-windows', false);

    expect(report.skippedTabs).toBe(2);
    expect(report.restoredTabs).toBe(1);
    const tabs = fake.tabs;
    expect(tabs.map((t) => t.url)).toEqual(['https://ok.com']);
  });
});

describe('fenêtre sans onglet restaurable', () => {
  it('ne produit aucune fenêtre et est signalée dans le rapport', async () => {
    const fake = installFakeChrome();
    const emptyWin = makeWindow([makeTab({ url: 'edge://settings', restorable: false, active: true })]);
    const goodWin = makeWindow([makeTab({ url: 'https://ok.com', active: true })]);
    const session = makeSession([emptyWin, goodWin]);
    await seedSession(session);

    const report = await startRestore(session.id, 'new-windows', false);

    expect(report.restoredWindows).toBe(1);
    expect(fake.windows).toHaveLength(1);
    expect(report.errors.some((e) => e.code === 'WINDOW_SKIPPED_EMPTY')).toBe(true);
  });
});

describe('state maximized + bounds', () => {
  it('crée la fenêtre (state non passé à create) puis applique le state via update', async () => {
    const fake = installFakeChrome();
    const win = makeWindow(
      [makeTab({ url: 'https://max.com', active: true })],
      { state: 'maximized', bounds: { left: 0, top: 0, width: 1920, height: 1080 } },
    );
    const session = makeSession([win]);
    await seedSession(session);

    const report = await startRestore(session.id, 'new-windows', false);

    expect(report.restoredWindows).toBe(1);
    expect(fake.windows).toHaveLength(1);
    expect(fake.windows[0]?.state).toBe('maximized');
  });
});

describe('ordre pinned/non-pinned', () => {
  it('place tous les onglets épinglés avant les non épinglés, ordre source conservé', async () => {
    const fake = installFakeChrome();
    const win = makeWindow([
      makeTab({ url: 'https://unpinned1.com', index: 0, active: true }),
      makeTab({ url: 'https://pinned1.com', index: 1, pinned: true }),
      makeTab({ url: 'https://unpinned2.com', index: 2 }),
      makeTab({ url: 'https://pinned2.com', index: 3, pinned: true }),
    ]);
    const session = makeSession([win]);
    await seedSession(session);

    await startRestore(session.id, 'new-windows', false);

    const runtimeTabs = fake.tabs.sort((a, b) => a.index - b.index);
    expect(runtimeTabs.map((t) => t.url)).toEqual([
      'https://pinned1.com',
      'https://pinned2.com',
      'https://unpinned1.com',
      'https://unpinned2.com',
    ]);
    expect(runtimeTabs[0]?.pinned).toBe(true);
    expect(runtimeTabs[1]?.pinned).toBe(true);
    expect(runtimeTabs[2]?.pinned).toBe(false);
    expect(runtimeTabs[3]?.pinned).toBe(false);
  });
});

describe('groupes recréés', () => {
  it('recrée titre, couleur, collapsed', async () => {
    const fake = installFakeChrome();
    const group: SavedGroup = { id: 'grp-1', title: 'Recherche', color: 'red', collapsed: true };
    const win = makeWindow(
      [
        makeTab({ url: 'https://g1.com', index: 0, active: true, groupId: 'grp-1' }),
        makeTab({ url: 'https://g2.com', index: 1, groupId: 'grp-1' }),
        makeTab({ url: 'https://ungrouped.com', index: 2 }),
      ],
      {},
      [group],
    );
    const session = makeSession([win]);
    await seedSession(session);

    await startRestore(session.id, 'new-windows', false);

    expect(fake.groups).toHaveLength(1);
    expect(fake.groups[0]).toMatchObject({ title: 'Recherche', color: 'red', collapsed: true });
    const groupedTabs = fake.tabs.filter((t) => t.url === 'https://g1.com' || t.url === 'https://g2.com');
    expect(groupedTabs).toHaveLength(2);
    for (const t of groupedTabs) expect(t.groupId).toBe(fake.groups[0]?.id);
  });

  it('se dégrade proprement sans chrome.tabGroups', async () => {
    installFakeChrome({ withoutTabGroups: true });
    const group: SavedGroup = { id: 'grp-1', title: 'X', color: 'blue', collapsed: false };
    const win = makeWindow(
      [makeTab({ url: 'https://g1.com', active: true, groupId: 'grp-1' })],
      {},
      [group],
    );
    const session = makeSession([win]);
    await seedSession(session);

    await expect(startRestore(session.id, 'new-windows', false)).resolves.toBeDefined();
  });
});

describe('discardReturnsUndefined', () => {
  it('ne lève aucune exception et compte notDiscardedTabs > 0', async () => {
    installFakeChrome({ discardReturnsUndefined: true });
    const win = makeWindow([
      makeTab({ url: 'https://a.com', index: 0, active: true }),
      makeTab({ url: 'https://b.com', index: 1 }),
      makeTab({ url: 'https://c.com', index: 2 }),
    ]);
    const session = makeSession([win]);
    await seedSession(session);

    const report = await startRestore(session.id, 'new-windows', false);

    expect(report.notDiscardedTabs).toBeGreaterThan(0);
  });
});

describe('échec de création de fenêtre', () => {
  it('récupère une fenêtre après une défaillance transitoire grâce au retry avec backoff', async () => {
    // failWindowCreateAt échoue une seule fois (le 1er appel) : avec le
    // backoff par défaut (2 retries), la 2e tentative doit réussir et la
    // fenêtre doit être restaurée normalement, sans être comptée en échec.
    const fake = installFakeChrome({ failWindowCreateAt: 1 });
    const session = makeSession([
      makeWindow([makeTab({ url: 'https://retry.com', active: true })]),
    ]);
    await seedSession(session);

    const report = await startRestore(session.id, 'new-windows', false);

    expect(report.failedWindows).toBe(0);
    expect(report.restoredWindows).toBe(1);
    expect(fake.windows).toHaveLength(1);
  });

  it('compte failedWindows === 1 mais restaure la 2e fenêtre, sans fallback', async () => {
    // Aucun retry ici : failWindowCreateAt ne fait échouer qu'un seul appel
    // indexé du fake, donc avec un retry la 1ère fenêtre serait recréée avec
    // succès à la 2e tentative. On désactive le retry pour ce test afin de
    // simuler un échec définitif de la 1ère fenêtre après épuisement des
    // tentatives (le mécanisme de retry lui-même est déjà exercé implicitement
    // par les autres tests qui tournent avec la configuration par défaut).
    configureRestoreTiming({ retryDelaysMs: [] });
    const fake = installFakeChrome({ failWindowCreateAt: 1 });
    const session = twoWindowsThreeTabsSession();
    await seedSession(session);

    const report = await startRestore(session.id, 'new-windows', false);

    expect(report.failedWindows).toBe(1);
    expect(report.restoredWindows).toBe(1);
    // La fenêtre restante doit contenir exactement les 3 onglets de win-B, pas de mélange.
    expect(fake.windows).toHaveLength(1);
    const tabs = fake.tabs.sort((a, b) => a.index - b.index);
    expect(tabs.map((t) => t.url)).toEqual(['https://b1.com', 'https://b2.com', 'https://b3.com']);
  });
});

describe('interruption puis reprise sans doublon', () => {
  it('reprend depuis le dernier checkpoint : total fenêtres/onglets == session, sans doublon', async () => {
    const fake = installFakeChrome();
    const session = twoWindowsThreeTabsSession();
    await seedSession(session);

    // Simule l'état persistant tel qu'il serait juste après une coupure du
    // service worker survenue APRÈS que la 1ère fenêtre (win-A) a été
    // totalement restaurée (fenêtre créée, 3 onglets créés, groupes recréés)
    // mais AVANT que la 2e fenêtre (win-B) n'ait commencé. On recrée ce même
    // état runtime directement dans le fake chrome (comme si le navigateur,
    // qui survit au redémarrage du service worker, contenait déjà ces
    // fenêtre/onglets), puis on persiste l'opération correspondante avec un
    // heartbeat périmé.
    const { window: win1Runtime, tabs: win1Tabs } = fake.seedWindow({}, [
      { url: 'https://a1.com', active: true },
      { url: 'https://a2.com' },
      { url: 'https://a3.com' },
    ]);

    await writeRestoreOperation({
      opId: 'interrupted-op',
      sessionId: session.id,
      mode: 'new-windows',
      status: 'interrupted',
      startedAt: Date.now() - HEARTBEAT_STALE_MS - 1000,
      heartbeatAt: Date.now() - HEARTBEAT_STALE_MS - 1000,
      cursor: { windowIndex: 1, tabIndex: 0 },
      createdWindowIds: [win1Runtime.id],
      createdTabIds: win1Tabs.map((t) => t.id),
      pendingEffect: null,
      report: {
        restoredTabs: 3,
        restoredWindows: 1,
        skippedTabs: 0,
        failedTabs: 0,
        failedWindows: 0,
        notDiscardedTabs: 0,
        errors: [],
      },
    });

    const active = await getActiveOperation();
    expect(active?.status).toBe('interrupted');

    const report = await resumeRestore();

    // Le rapport final doit refléter les 2 fenêtres / 6 onglets de la
    // session, sans compter deux fois la 1ère fenêtre déjà restaurée.
    expect(report.restoredWindows).toBe(2);
    expect(report.restoredTabs).toBe(6);

    expect(fake.windows).toHaveLength(2);
    expect(fake.tabs).toHaveLength(6);

    const urls = fake.tabs.map((t) => t.url).sort();
    expect(urls).toEqual(
      ['https://a1.com', 'https://a2.com', 'https://a3.com', 'https://b1.com', 'https://b2.com', 'https://b3.com'].sort(),
    );

    // Aucune opération résiduelle après complétion.
    expect(await readRestoreOperation()).toBeNull();
  });
});

describe('verrou d’opération', () => {
  it('lève OPERATION_IN_PROGRESS si une opération running avec heartbeat frais existe', async () => {
    installFakeChrome();
    const session = twoWindowsThreeTabsSession();
    await seedSession(session);

    await writeRestoreOperation({
      opId: 'busy-op',
      sessionId: session.id,
      mode: 'new-windows',
      status: 'running',
      startedAt: Date.now(),
      heartbeatAt: Date.now(),
      cursor: { windowIndex: 0, tabIndex: 0 },
      createdWindowIds: [],
      createdTabIds: [],
      pendingEffect: null,
      report: {
        restoredTabs: 0,
        restoredWindows: 0,
        skippedTabs: 0,
        failedTabs: 0,
        failedWindows: 0,
        notDiscardedTabs: 0,
        errors: [],
      },
    });

    await expect(startRestore(session.id, 'new-windows', false)).rejects.toMatchObject({
      code: 'OPERATION_IN_PROGRESS',
    });
  });
});

describe('confirmation requise', () => {
  it('lève CONFIRMATION_REQUIRED sans confirmed, réussit avec confirmed:true', async () => {
    installFakeChrome();
    const manyWindows = Array.from({ length: 6 }, (_, i) =>
      makeWindow([makeTab({ url: `https://w${i}.com`, active: true })]),
    );
    const bigSession = makeSession(manyWindows);
    await seedSession(bigSession);

    await expect(startRestore(bigSession.id, 'new-windows', false)).rejects.toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
    });

    const report = await startRestore(bigSession.id, 'new-windows', true);
    expect(report.restoredWindows).toBe(6);
  });
});

describe('mode current-window', () => {
  it("n'ouvre aucune nouvelle fenêtre, ajoute tous les onglets à la fenêtre courante", async () => {
    const fake = installFakeChrome();
    fake.seedWindow({ focused: true }, [{ url: 'https://existing.com', active: true }]);

    const session = twoWindowsThreeTabsSession();
    await seedSession(session);

    const report = await startRestore(session.id, 'current-window', false);

    expect(report.restoredTabs).toBe(6);
    expect(fake.windows).toHaveLength(1);
    const urls = fake.tabs.map((t) => t.url);
    expect(urls).toContain('https://existing.com');
    for (const expectedUrl of ['https://a1.com', 'https://a2.com', 'https://a3.com', 'https://b1.com', 'https://b2.com', 'https://b3.com']) {
      expect(urls).toContain(expectedUrl);
    }
  });
});

describe('resumeRestore sans opération', () => {
  it('lève NO_OPERATION_TO_RESUME', async () => {
    installFakeChrome();
    await expect(resumeRestore()).rejects.toMatchObject({ code: 'NO_OPERATION_TO_RESUME' });
  });
});

describe('abandonRestore', () => {
  it('efface l’opération persistée sans rien fermer', async () => {
    installFakeChrome();
    await writeRestoreOperation({
      opId: 'to-abandon',
      sessionId: 'whatever',
      mode: 'new-windows',
      status: 'interrupted',
      startedAt: Date.now(),
      heartbeatAt: Date.now(),
      cursor: { windowIndex: 0, tabIndex: 0 },
      createdWindowIds: [],
      createdTabIds: [],
      pendingEffect: null,
      report: {
        restoredTabs: 0,
        restoredWindows: 0,
        skippedTabs: 0,
        failedTabs: 0,
        failedWindows: 0,
        notDiscardedTabs: 0,
        errors: [],
      },
    });

    const result = await abandonRestore();
    expect(result).toBe(true);
    expect(await readRestoreOperation()).toBeNull();

    expect(await abandonRestore()).toBe(false);
  });
});

describe('AppError propagation', () => {
  it('SESSION_NOT_FOUND si la session n’existe pas', async () => {
    installFakeChrome();
    await expect(startRestore('inconnue', 'new-windows', false)).rejects.toBeInstanceOf(AppError);
  });
});
