import { describe, expect, it, vi } from 'vitest';
import { installFakeChrome } from './fake-chrome';
import { AppError } from '@/core/errors';
import { SCHEMA_VERSION, STORAGE_QUOTA_BYTES, type SessionRecord } from '@/types';
import {
  clearRestoreOperation,
  deleteSession,
  getSession,
  getUsage,
  listSessions,
  reconcileIndex,
  readIndex,
  readRestoreOperation,
  renameSession,
  saveSession,
  saveSessions,
  writeRestoreOperation,
} from '@/core/storage';

let sessionCounter = 0;

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  sessionCounter += 1;
  const now = Date.now() + sessionCounter; // ordre déterministe entre sessions
  return {
    id: `sess-${sessionCounter}`,
    schemaVersion: SCHEMA_VERSION,
    name: `Session ${sessionCounter}`,
    createdAt: now,
    updatedAt: now,
    origin: 'manual-all',
    windows: [
      {
        id: 'win-1',
        type: 'normal',
        state: 'normal',
        focused: true,
        tabs: [
          {
            id: 'tab-1',
            url: 'https://example.com',
            title: 'Example',
            index: 0,
            pinned: false,
            active: true,
            restorable: true,
          },
        ],
        groups: [],
      },
    ],
    stats: {
      windowCount: 1,
      tabCount: 1,
      restorableTabCount: 1,
      skippedTabCount: 0,
    },
    ...overrides,
  };
}

describe('storage', () => {
  it('round-trip saveSession/getSession et listSessions reflète les stats', async () => {
    installFakeChrome();
    const session = makeSession();

    await saveSession(session);
    const fetched = await getSession(session.id);
    expect(fetched).toEqual(session);

    const entries = await listSessions();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: session.id,
      name: session.name,
      windowCount: 1,
      tabCount: 1,
      restorableTabCount: 1,
      skippedTabCount: 0,
    });
  });

  it('listSessions trie par createdAt décroissant', async () => {
    installFakeChrome();
    const older = makeSession({ createdAt: 100, updatedAt: 100 });
    const newer = makeSession({ createdAt: 200, updatedAt: 200 });

    await saveSession(older);
    await saveSession(newer);

    const entries = await listSessions();
    expect(entries.map((e) => e.id)).toEqual([newer.id, older.id]);
  });

  it('getSession sur id inconnu lève AppError SESSION_NOT_FOUND', async () => {
    installFakeChrome();
    await expect(getSession('unknown-id')).rejects.toMatchObject({
      code: 'SESSION_NOT_FOUND',
    });
    try {
      await getSession('unknown-id');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
    }
  });

  it('renameSession met à jour la session et l’index, et modifie updatedAt', async () => {
    installFakeChrome();
    const session = makeSession();
    await saveSession(session);

    const before = session.updatedAt;
    // `Date.now()` a une résolution grossière sous Windows (~15 ms) : on le pilote
    // explicitement plutôt que d'attendre, pour un test déterministe.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(before + 1000);
    const entry = await renameSession(session.id, 'Nouveau nom');
    nowSpy.mockRestore();

    expect(entry.name).toBe('Nouveau nom');
    const fetched = await getSession(session.id);
    expect(fetched.name).toBe('Nouveau nom');
    expect(fetched.updatedAt).toBeGreaterThan(before);

    const entries = await listSessions();
    expect(entries.find((e) => e.id === session.id)?.name).toBe('Nouveau nom');
  });

  it('deleteSession renvoie true puis false, et supprime bien la clé', async () => {
    const fake = installFakeChrome();
    const session = makeSession();
    await saveSession(session);

    const first = await deleteSession(session.id);
    expect(first).toBe(true);
    expect(fake.storageData[`session:${session.id}`]).toBeUndefined();

    const second = await deleteSession(session.id);
    expect(second).toBe(false);

    const entries = await listSessions();
    expect(entries).toHaveLength(0);
  });

  it('reconcileIndex retrouve une session présente sans entrée d’index (added === 1)', async () => {
    const fake = installFakeChrome();
    const session = makeSession();
    fake.storageData[`session:${session.id}`] = session;

    const result = await reconcileIndex();
    expect(result.added).toBe(1);
    expect(result.removed).toBe(0);
    expect(result.rebuilt).toBe(true);

    const entries = await listSessions();
    expect(entries.map((e) => e.id)).toContain(session.id);
  });

  it('reconcileIndex retire une entrée d’index orpheline (removed === 1)', async () => {
    const fake = installFakeChrome();
    fake.storageData['sessions:index'] = {
      schemaVersion: SCHEMA_VERSION,
      entries: [
        {
          id: 'ghost',
          name: 'Fantôme',
          createdAt: 1,
          updatedAt: 1,
          windowCount: 0,
          tabCount: 0,
          restorableTabCount: 0,
          skippedTabCount: 0,
        },
      ],
    };

    const result = await reconcileIndex();
    expect(result.removed).toBe(1);
    expect(result.added).toBe(0);

    const entries = await listSessions();
    expect(entries).toHaveLength(0);
  });

  it('readIndex renvoie un index vide sans lever si l’index est corrompu', async () => {
    const fake = installFakeChrome();
    fake.storageData['sessions:index'] = 'not-an-object';

    const index = await readIndex();
    expect(index).toEqual({ schemaVersion: SCHEMA_VERSION, entries: [] });
  });

  it('saveSession lève STORAGE_QUOTA_EXCEEDED quand le quota est saturé, sans écrire', async () => {
    const fake = installFakeChrome({ storageQuotaBytes: 200 });
    const session = makeSession();

    await expect(saveSession(session)).rejects.toMatchObject({
      code: 'STORAGE_QUOTA_EXCEEDED',
    });
    expect(fake.storageData[`session:${session.id}`]).toBeUndefined();
  });

  it('saveSessions (bulk) écrit N sessions et un index cohérent', async () => {
    installFakeChrome();
    const sessions = [makeSession(), makeSession(), makeSession()];

    const entries = await saveSessions(sessions);
    expect(entries).toHaveLength(3);

    const indexEntries = await listSessions();
    expect(indexEntries).toHaveLength(3);
    for (const session of sessions) {
      const fetched = await getSession(session.id);
      expect(fetched).toEqual(session);
    }
  });

  it('readRestoreOperation renvoie null si rien n’est stocké, puis round-trip write/read/clear', async () => {
    installFakeChrome();
    expect(await readRestoreOperation()).toBeNull();

    const op = {
      opId: 'op-1',
      sessionId: 'sess-1',
      mode: 'new-windows' as const,
      status: 'running' as const,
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
    };

    await writeRestoreOperation(op);
    expect(await readRestoreOperation()).toEqual(op);

    await clearRestoreOperation();
    expect(await readRestoreOperation()).toBeNull();
  });

  it('getUsage renvoie des valeurs cohérentes', async () => {
    installFakeChrome();
    await saveSession(makeSession());

    const usage = await getUsage();
    expect(usage.bytesInUse).toBeGreaterThanOrEqual(0);
    expect(usage.quotaBytes).toBe(STORAGE_QUOTA_BYTES);
    expect(usage.safeRemainingBytes).toBeGreaterThanOrEqual(0);
  });
});
