import { describe, it, expect } from 'vitest';
import { captureAllWindows, captureCurrentWindow } from '@/core/capture';
import { installFakeChrome } from './fake-chrome';

describe('captureAllWindows', () => {
  it('capture toutes les fenêtres avec le mapping complet des onglets', async () => {
    const fake = installFakeChrome();
    fake.seedWindow({}, [
      { url: 'https://a.com', title: 'A', active: true, pinned: true },
      { url: 'https://b.com', title: 'B' },
    ]);
    fake.seedWindow({}, [{ url: 'https://c.com', title: 'C', active: true }]);

    const record = await captureAllWindows('Ma session');

    expect(record.name).toBe('Ma session');
    expect(record.origin).toBe('manual-all');
    expect(record.windows).toHaveLength(2);

    const [win1, win2] = record.windows;
    expect(win1?.tabs).toHaveLength(2);
    expect(win1?.tabs[0]).toMatchObject({
      url: 'https://a.com',
      title: 'A',
      pinned: true,
      active: true,
      index: 0,
      restorable: true,
    });
    expect(win1?.tabs[1]).toMatchObject({
      url: 'https://b.com',
      title: 'B',
      pinned: false,
      active: false,
      index: 1,
      restorable: true,
    });
    expect(win2?.tabs).toHaveLength(1);
    expect(win2?.tabs[0]).toMatchObject({ url: 'https://c.com', active: true });

    expect(record.stats.windowCount).toBe(2);
    expect(record.stats.tabCount).toBe(3);
    expect(record.stats.restorableTabCount).toBe(3);
    expect(record.stats.skippedTabCount).toBe(0);
  });

  it('respecte invariant tabCount === restorableTabCount + skippedTabCount avec un mélange d\'URLs', async () => {
    const fake = installFakeChrome();
    fake.seedWindow({}, [
      { url: 'https://good.com', active: true },
      { url: 'edge://settings' },
      { url: 'about:blank' },
    ]);

    const record = await captureAllWindows('Mix');

    expect(record.stats.tabCount).toBe(record.stats.restorableTabCount + record.stats.skippedTabCount);
    expect(record.stats.tabCount).toBe(3);
    expect(record.stats.restorableTabCount).toBe(1);
    expect(record.stats.skippedTabCount).toBe(2);
  });

  it('conserve les onglets non restaurables avec restorable: false (pas de suppression)', async () => {
    const fake = installFakeChrome();
    fake.seedWindow({}, [
      { url: 'https://good.com', active: true },
      { url: 'edge://settings' },
      { url: 'about:blank' },
    ]);

    const record = await captureAllWindows('Mix');
    const tabs = record.windows[0]?.tabs ?? [];
    expect(tabs).toHaveLength(3);

    const nonRestorable = tabs.filter((t) => !t.restorable);
    expect(nonRestorable).toHaveLength(2);
    expect(nonRestorable.map((t) => t.url).sort()).toEqual(['about:blank', 'edge://settings']);
  });

  it('exclut les fenêtres incognito', async () => {
    const fake = installFakeChrome();
    fake.seedWindow({}, [{ url: 'https://normal.com', active: true }]);
    fake.seedWindow({ incognito: true }, [{ url: 'https://private.com', active: true }]);

    const record = await captureAllWindows('Sans incognito');

    expect(record.windows).toHaveLength(1);
    expect(record.windows[0]?.tabs[0]?.url).toBe('https://normal.com');
  });

  it('ignore les types de fenêtre non capturables (ex: devtools)', async () => {
    const fake = installFakeChrome();
    fake.seedWindow({}, [{ url: 'https://normal.com', active: true }]);
    fake.seedWindow({ type: 'devtools' as never }, [{ url: 'https://devtools.local', active: true }]);

    const record = await captureAllWindows('Filtre type');

    expect(record.windows).toHaveLength(1);
  });

  it('se dégrade proprement sans chrome.tabGroups : groups vide, pas de groupId', async () => {
    const fake = installFakeChrome({ withoutTabGroups: true });
    fake.seedWindow({}, [
      { url: 'https://a.com', active: true, groupId: 5 },
      { url: 'https://b.com' },
    ]);

    const record = await captureAllWindows('Sans groupes');

    expect(record.windows[0]?.groups).toEqual([]);
    expect(record.windows[0]?.tabs[0]?.groupId).toBeUndefined();
    expect(record.windows[0]?.tabs[1]?.groupId).toBeUndefined();
  });

  it('mappe correctement les groupes existants vers les ids locaux', async () => {
    const fake = installFakeChrome();
    const { window } = fake.seedWindow({}, [
      { url: 'https://grouped-1.com', title: 'G1', active: true },
      { url: 'https://grouped-2.com', title: 'G2' },
      { url: 'https://ungrouped.com', title: 'U' },
    ]);
    const group = fake.seedGroup(window.id, { title: 'X', color: 'blue', collapsed: false });
    for (const tab of fake.tabs) {
      if (tab.url === 'https://grouped-1.com' || tab.url === 'https://grouped-2.com') {
        tab.groupId = group.id;
      }
    }

    const record = await captureAllWindows('Avec groupes');

    expect(record.windows).toHaveLength(1);
    const savedWindow = record.windows[0];
    expect(savedWindow?.groups).toHaveLength(1);
    const savedGroup = savedWindow?.groups[0];
    expect(savedGroup).toMatchObject({ title: 'X', color: 'blue', collapsed: false });

    const groupedTabs = savedWindow?.tabs.filter((t) => t.url.startsWith('https://grouped')) ?? [];
    expect(groupedTabs).toHaveLength(2);
    for (const tab of groupedTabs) {
      expect(tab.groupId).toBe(savedGroup?.id);
    }
    const ungroupedTab = savedWindow?.tabs.find((t) => t.url === 'https://ungrouped.com');
    expect(ungroupedTab?.groupId).toBeUndefined();
  });

  it('préfère pendingUrl à url lors de la capture', async () => {
    const fake = installFakeChrome();
    fake.seedWindow({}, [{ url: 'https://old.com', pendingUrl: 'https://new.com', active: true }]);

    const record = await captureAllWindows('Pending');

    expect(record.windows[0]?.tabs[0]?.url).toBe('https://new.com');
  });
});

describe('captureCurrentWindow', () => {
  it("ne capture qu'une seule fenêtre (la focused) et pose origin: manual-window", async () => {
    const fake = installFakeChrome();
    fake.seedWindow({ focused: false }, [{ url: 'https://other.com', active: true }]);
    fake.seedWindow({ focused: true }, [{ url: 'https://current.com', active: true }]);

    const record = await captureCurrentWindow('Fenêtre courante');

    expect(record.origin).toBe('manual-window');
    expect(record.windows).toHaveLength(1);
    expect(record.windows[0]?.tabs[0]?.url).toBe('https://current.com');
  });
});
