import { describe, expect, it } from 'vitest';
import { installFakeChrome } from './fake-chrome';
import { AppError } from '@/core/errors';
import { SCHEMA_VERSION, type ExportEnvelope, type SessionRecord } from '@/types';
import { saveSession, saveSessions, getAllSessions } from '@/core/storage';
import {
  buildExportEnvelope,
  canonicalizeSession,
  importEnvelope,
  parseEnvelope,
  serializeEnvelope,
  sessionsAreEquivalent,
  validateEnvelope,
} from '@/core/serialization';

let sessionCounter = 0;

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  sessionCounter += 1;
  const now = Date.now() + sessionCounter;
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
        bounds: { left: 0, top: 0, width: 1200, height: 800 },
        tabs: [
          {
            id: 'tab-1',
            url: 'https://example.com',
            title: 'Example',
            index: 0,
            pinned: false,
            active: true,
            restorable: true,
            groupId: 'group-1',
          },
          {
            id: 'tab-2',
            url: 'https://example.org',
            title: 'Example org',
            index: 1,
            pinned: false,
            active: false,
            restorable: true,
          },
        ],
        groups: [{ id: 'group-1', title: 'Groupe', color: 'blue', collapsed: false }],
      },
    ],
    stats: {
      windowCount: 1,
      tabCount: 2,
      restorableTabCount: 2,
      skippedTabCount: 0,
    },
    ...overrides,
  };
}

function makeEnvelope(sessions: SessionRecord[], exportedAt = 1_000): ExportEnvelope {
  return { schemaVersion: SCHEMA_VERSION, exportedAt, sessions };
}

describe('serialization: export/import round-trip', () => {
  it('round-trip complet export -> import (skip) préserve exactement chaque session, sauf exportedAt', async () => {
    installFakeChrome();
    const s1 = makeSession({ origin: 'manual-all' });
    const s2 = makeSession({ origin: 'manual-window' });
    await saveSessions([s1, s2]);

    const envelope = await buildExportEnvelope(42_000);
    expect(envelope.exportedAt).toBe(42_000);
    expect(envelope.sessions).toHaveLength(2);

    const json = serializeEnvelope(envelope);
    const parsed = parseEnvelope(json);
    expect(parsed.exportedAt).toBe(42_000);

    // Cible vierge.
    installFakeChrome();
    const result = await importEnvelope(parsed, 'skip');
    expect(result).toEqual({ imported: 2, skipped: 0, overwritten: 0 });

    const stored = await getAllSessions();
    expect(stored).toHaveLength(2);

    for (const original of [s1, s2]) {
      const match = stored.find((s) => s.id === original.id);
      expect(match).toBeDefined();
      expect(sessionsAreEquivalent(match!, original)).toBe(true);
      // origin doit rester inchangé (pas de réécriture en 'import').
      expect(match!.origin).toBe(original.origin);
    }

    // Seul exportedAt diffère structurellement entre export et import ; les
    // sessions elles-mêmes ne contiennent pas ce champ, donc leur forme
    // canonique est indépendante de exportedAt.
    expect(canonicalizeSession(stored[0]!)).not.toHaveProperty('exportedAt');
  });

  it('serializeEnvelope produit du JSON indenté et re-parsable', async () => {
    installFakeChrome();
    const envelope = makeEnvelope([makeSession()]);
    const json = serializeEnvelope(envelope);
    expect(json).toContain('\n  ');
    const reparsed = JSON.parse(json) as unknown;
    expect(reparsed).toEqual(envelope);
  });
});

describe('serialization: validateEnvelope rejette les entrées invalides', () => {
  it('rejette une valeur non-objet', () => {
    expect(() => validateEnvelope('not an object')).toThrow(AppError);
    try {
      validateEnvelope(42);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('INVALID_IMPORT');
    }
  });

  it('rejette un tableau (n’est pas un objet)', () => {
    try {
      validateEnvelope([]);
      expect.unreachable();
    } catch (err) {
      expect((err as AppError).code).toBe('INVALID_IMPORT');
    }
  });

  it('rejette schemaVersion inconnu avec le code SCHEMA_VERSION_UNSUPPORTED', () => {
    const envelope = { schemaVersion: 2, exportedAt: 1, sessions: [] };
    try {
      validateEnvelope(envelope);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('SCHEMA_VERSION_UNSUPPORTED');
    }
  });

  it('rejette sessions non tableau', () => {
    const envelope = { schemaVersion: SCHEMA_VERSION, exportedAt: 1, sessions: 'oops' };
    try {
      validateEnvelope(envelope);
      expect.unreachable();
    } catch (err) {
      expect((err as AppError).code).toBe('INVALID_IMPORT');
      expect((err as AppError).details).toEqual(
        expect.arrayContaining([expect.stringContaining('sessions')]),
      );
    }
  });

  it('rejette une session sans id', () => {
    const session = makeSession() as unknown as Record<string, unknown>;
    delete session.id;
    const envelope = makeEnvelope([session as unknown as SessionRecord]);
    expect(() => validateEnvelope(envelope)).toThrow(AppError);
  });

  it('rejette un onglet avec index négatif', () => {
    const session = makeSession();
    session.windows[0]!.tabs[0]!.index = -1;
    const envelope = makeEnvelope([session]);
    expect(() => validateEnvelope(envelope)).toThrow(AppError);
  });

  it('rejette un origin invalide', () => {
    const session = { ...makeSession(), origin: 'not-a-real-origin' } as unknown as SessionRecord;
    const envelope = makeEnvelope([session]);
    expect(() => validateEnvelope(envelope)).toThrow(AppError);
  });

  it('rejette des bounds incomplets', () => {
    const session = makeSession();
    session.windows[0]!.bounds = { left: 0, top: 0 } as unknown as SessionRecord['windows'][0]['bounds'];
    const envelope = makeEnvelope([session]);
    expect(() => validateEnvelope(envelope)).toThrow(AppError);
  });

  it('accumule plusieurs problèmes distincts dans details', () => {
    const session = makeSession();
    session.windows[0]!.tabs[0]!.index = -1;
    const session2 = { ...makeSession(), origin: 'bogus' } as unknown as SessionRecord;
    const envelope = makeEnvelope([session, session2]);
    try {
      validateEnvelope(envelope);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      const details = (err as AppError).details as string[];
      expect(Array.isArray(details)).toBe(true);
      expect(details.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('rejette un invariant de stats faux (tabCount != restorable + skipped)', () => {
    const session = makeSession();
    session.stats = { ...session.stats, tabCount: 999 };
    const envelope = makeEnvelope([session]);
    expect(() => validateEnvelope(envelope)).toThrow(AppError);
  });

  it('rejette un groupId d’onglet pointant vers un groupe inexistant', () => {
    const session = makeSession();
    session.windows[0]!.tabs[0]!.groupId = 'ghost-group';
    const envelope = makeEnvelope([session]);
    expect(() => validateEnvelope(envelope)).toThrow(AppError);
  });

  it('rejette des ids d’onglets dupliqués dans une même fenêtre', () => {
    const session = makeSession();
    session.windows[0]!.tabs[1]!.id = session.windows[0]!.tabs[0]!.id;
    const envelope = makeEnvelope([session]);
    expect(() => validateEnvelope(envelope)).toThrow(AppError);
  });

  it('rejette des ids de session dupliqués dans l’enveloppe', () => {
    const s1 = makeSession({ id: 'dup-id' });
    const s2 = makeSession({ id: 'dup-id' });
    const envelope = makeEnvelope([s1, s2]);
    expect(() => validateEnvelope(envelope)).toThrow(AppError);
  });

  it('supprime les propriétés inconnues supplémentaires du JSON', () => {
    const session = makeSession() as unknown as Record<string, unknown>;
    session.mysteryField = 'should be dropped';
    (session.windows as Array<Record<string, unknown>>)[0]!.extraWindowProp = 'nope';
    const envelope = { ...makeEnvelope([session as unknown as SessionRecord]) } as unknown as Record<
      string,
      unknown
    >;
    envelope.extraEnvelopeProp = 'nope';

    const validated = validateEnvelope(envelope);
    expect(validated).not.toHaveProperty('extraEnvelopeProp');
    expect(validated.sessions[0]).not.toHaveProperty('mysteryField');
    expect(validated.sessions[0]!.windows[0]).not.toHaveProperty('extraWindowProp');
  });

  it('parseEnvelope sur du JSON illisible lève AppError INVALID_IMPORT', () => {
    try {
      parseEnvelope('{ this is not json');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('INVALID_IMPORT');
    }
  });
});

describe('serialization: importEnvelope — stratégies de doublons', () => {
  it('strategy "skip" ignore les sessions dont l’id existe déjà', async () => {
    installFakeChrome();
    const existing = makeSession();
    await saveSession(existing);

    const incoming = { ...existing, name: 'Nom modifié côté import' };
    const envelope = makeEnvelope([incoming]);

    const result = await importEnvelope(envelope, 'skip');
    expect(result).toEqual({ imported: 0, skipped: 1, overwritten: 0 });

    const stored = await getAllSessions();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.name).toBe(existing.name);
  });

  it('strategy "overwrite" remplace la session existante', async () => {
    installFakeChrome();
    const existing = makeSession();
    await saveSession(existing);

    const incoming = { ...existing, name: 'Nom écrasé' };
    const envelope = makeEnvelope([incoming]);

    const result = await importEnvelope(envelope, 'overwrite');
    expect(result).toEqual({ imported: 0, skipped: 0, overwritten: 1 });

    const stored = await getAllSessions();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.name).toBe('Nom écrasé');
    expect(stored[0]!.id).toBe(existing.id);
  });

  it('strategy "keep-both" attribue un nouvel id et suffixe le nom en cas de collision', async () => {
    installFakeChrome();
    const existing = makeSession();
    await saveSession(existing);

    const incoming = { ...existing };
    const envelope = makeEnvelope([incoming]);

    const result = await importEnvelope(envelope, 'keep-both');
    expect(result).toEqual({ imported: 1, skipped: 0, overwritten: 0 });

    const stored = await getAllSessions();
    expect(stored).toHaveLength(2);

    const original = stored.find((s) => s.id === existing.id);
    expect(original).toBeDefined();
    expect(original!.name).toBe(existing.name);

    const imported = stored.find((s) => s.id !== existing.id);
    expect(imported).toBeDefined();
    expect(imported!.name).toBe(`${existing.name} (importé)`);
    expect(imported!.id).not.toBe(existing.id);
  });
});

describe('serialization: importEnvelope et le quota', () => {
  it('lève STORAGE_QUOTA_EXCEEDED quand le quota est saturé et n’écrit rien', async () => {
    const fake = installFakeChrome({ storageQuotaBytes: 50 });
    const session = makeSession();
    const envelope = makeEnvelope([session]);

    await expect(importEnvelope(envelope, 'skip')).rejects.toMatchObject({
      code: 'STORAGE_QUOTA_EXCEEDED',
    });

    expect(Object.keys(fake.storageData)).toHaveLength(0);
    const stored = await getAllSessions();
    expect(stored).toHaveLength(0);
  });
});
