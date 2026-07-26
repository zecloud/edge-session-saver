/**
 * Sérialisation export/import de l'enveloppe JSON.
 *
 * Séquence imposée pour l'import : valider la structure complète (aucune
 * exception près) → vérifier `schemaVersion` → estimer la taille et vérifier
 * le quota → résoudre tous les ids/collisions → **un seul** appel
 * `saveSessions()`. `chrome.storage.local` n'offre ni transaction ni
 * compare-and-swap ; la garantie « rien n'est écrit si quoi que ce soit
 * échoue » vient donc uniquement du fait que toute la validation et la
 * résolution des collisions se fait AVANT la seule écriture bulk.
 */

import type {
  ExportEnvelope,
  SavedGroup,
  SavedTab,
  SavedWindow,
  SessionRecord,
  SessionStats,
  WindowBounds,
} from '@/types';
import { SCHEMA_VERSION } from '@/types';
import { AppError } from '@/core/errors';
import type { ImportStrategy } from '@/core/messages';
import { getAllSessions, listSessions, saveSessions } from '@/core/storage';

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */

export async function buildExportEnvelope(now?: number): Promise<ExportEnvelope> {
  const sessions = await getAllSessions();
  return {
    schemaVersion: SCHEMA_VERSION,
    exportedAt: now ?? Date.now(),
    sessions,
  };
}

export function serializeEnvelope(envelope: ExportEnvelope): string {
  return JSON.stringify(envelope, null, 2);
}

export function parseEnvelope(raw: string): ExportEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AppError('INVALID_IMPORT', `JSON illisible: ${message}`);
  }
  return validateEnvelope(parsed);
}

/* ------------------------------------------------------------------ */
/* Validation défensive                                                */
/* ------------------------------------------------------------------ */

const SESSION_ORIGINS = new Set(['manual-all', 'manual-window']);
const WINDOW_TYPES = new Set(['normal', 'popup']);
const WINDOW_STATES = new Set(['normal', 'minimized', 'maximized', 'fullscreen']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateBounds(value: unknown, path: string, problems: string[]): WindowBounds | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    problems.push(`${path}: bounds doit être un objet.`);
    return undefined;
  }
  const { left, top, width, height } = value;
  if (!isFiniteNumber(left) || !isFiniteNumber(top) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
    problems.push(`${path}: bounds doit contenir left/top/width/height numériques finis.`);
    return undefined;
  }
  return { left, top, width, height };
}

function validateGroup(value: unknown, path: string, problems: string[]): SavedGroup | null {
  if (!isPlainObject(value)) {
    problems.push(`${path}: le groupe doit être un objet.`);
    return null;
  }
  const { id, title, color, collapsed } = value;
  let valid = true;
  if (typeof id !== 'string' || id.length === 0) {
    problems.push(`${path}.id: identifiant de groupe manquant ou invalide.`);
    valid = false;
  }
  if (typeof collapsed !== 'boolean') {
    problems.push(`${path}.collapsed: doit être un booléen.`);
    valid = false;
  }
  if (title !== undefined && typeof title !== 'string') {
    problems.push(`${path}.title: doit être une chaîne si présent.`);
    valid = false;
  }
  if (color !== undefined && typeof color !== 'string') {
    problems.push(`${path}.color: doit être une chaîne si présente.`);
    valid = false;
  }
  if (!valid) return null;

  const normalized: SavedGroup = { id: id as string, collapsed: collapsed as boolean };
  if (typeof title === 'string') normalized.title = title;
  if (typeof color === 'string') normalized.color = color;
  return normalized;
}

function validateTab(
  value: unknown,
  path: string,
  problems: string[],
  knownGroupIds: Set<string>,
): SavedTab | null {
  if (!isPlainObject(value)) {
    problems.push(`${path}: l'onglet doit être un objet.`);
    return null;
  }
  const { id, url, title, favIconUrl, index, pinned, active, groupId, restorable } = value;
  let valid = true;

  if (typeof id !== 'string' || id.length === 0) {
    problems.push(`${path}.id: identifiant d'onglet manquant ou invalide.`);
    valid = false;
  }
  if (typeof url !== 'string') {
    problems.push(`${path}.url: doit être une chaîne.`);
    valid = false;
  }
  if (typeof title !== 'string') {
    problems.push(`${path}.title: doit être une chaîne.`);
    valid = false;
  }
  if (!isFiniteNumber(index) || !Number.isInteger(index) || index < 0) {
    problems.push(`${path}.index: doit être un entier ≥ 0.`);
    valid = false;
  }
  if (typeof pinned !== 'boolean') {
    problems.push(`${path}.pinned: doit être un booléen.`);
    valid = false;
  }
  if (typeof active !== 'boolean') {
    problems.push(`${path}.active: doit être un booléen.`);
    valid = false;
  }
  if (typeof restorable !== 'boolean') {
    problems.push(`${path}.restorable: doit être un booléen.`);
    valid = false;
  }
  if (favIconUrl !== undefined && typeof favIconUrl !== 'string') {
    problems.push(`${path}.favIconUrl: doit être une chaîne si présente.`);
    valid = false;
  }
  if (groupId !== undefined) {
    if (typeof groupId !== 'string' || groupId.length === 0) {
      problems.push(`${path}.groupId: doit être une chaîne non vide si présent.`);
      valid = false;
    } else if (!knownGroupIds.has(groupId)) {
      problems.push(`${path}.groupId: référence un groupe inexistant dans la même fenêtre (${groupId}).`);
      valid = false;
    }
  }

  if (!valid) return null;

  const normalized: SavedTab = {
    id: id as string,
    url: url as string,
    title: title as string,
    index: index as number,
    pinned: pinned as boolean,
    active: active as boolean,
    restorable: restorable as boolean,
  };
  if (typeof favIconUrl === 'string') normalized.favIconUrl = favIconUrl;
  if (typeof groupId === 'string') normalized.groupId = groupId;
  return normalized;
}

function validateWindow(value: unknown, path: string, problems: string[]): SavedWindow | null {
  if (!isPlainObject(value)) {
    problems.push(`${path}: la fenêtre doit être un objet.`);
    return null;
  }
  const { id, type, state, bounds, focused, tabs, groups } = value;
  let valid = true;

  if (typeof id !== 'string' || id.length === 0) {
    problems.push(`${path}.id: identifiant de fenêtre manquant ou invalide.`);
    valid = false;
  }
  if (typeof type !== 'string' || !WINDOW_TYPES.has(type)) {
    problems.push(`${path}.type: doit être "normal" ou "popup".`);
    valid = false;
  }
  if (typeof state !== 'string' || !WINDOW_STATES.has(state)) {
    problems.push(`${path}.state: doit être normal/minimized/maximized/fullscreen.`);
    valid = false;
  }
  if (typeof focused !== 'boolean') {
    problems.push(`${path}.focused: doit être un booléen.`);
    valid = false;
  }
  if (!Array.isArray(groups)) {
    problems.push(`${path}.groups: doit être un tableau.`);
    valid = false;
  }
  if (!Array.isArray(tabs)) {
    problems.push(`${path}.tabs: doit être un tableau.`);
    valid = false;
  }

  const normalizedBounds = validateBounds(bounds, `${path}.bounds`, problems);

  if (!valid) return null;

  // Groupes d'abord : les onglets ont besoin de connaître les ids valides.
  const normalizedGroups: SavedGroup[] = [];
  const groupIds = new Set<string>();
  let groupsOk = true;
  (groups as unknown[]).forEach((g, i) => {
    const normalizedGroup = validateGroup(g, `${path}.groups[${i}]`, problems);
    if (normalizedGroup === null) {
      groupsOk = false;
      return;
    }
    if (groupIds.has(normalizedGroup.id)) {
      problems.push(`${path}.groups[${i}].id: identifiant de groupe dupliqué (${normalizedGroup.id}).`);
      groupsOk = false;
      return;
    }
    groupIds.add(normalizedGroup.id);
    normalizedGroups.push(normalizedGroup);
  });

  const normalizedTabs: SavedTab[] = [];
  const tabIds = new Set<string>();
  let tabsOk = true;
  (tabs as unknown[]).forEach((t, i) => {
    const normalizedTab = validateTab(t, `${path}.tabs[${i}]`, problems, groupIds);
    if (normalizedTab === null) {
      tabsOk = false;
      return;
    }
    if (tabIds.has(normalizedTab.id)) {
      problems.push(`${path}.tabs[${i}].id: identifiant d'onglet dupliqué (${normalizedTab.id}).`);
      tabsOk = false;
      return;
    }
    tabIds.add(normalizedTab.id);
    normalizedTabs.push(normalizedTab);
  });

  if (!groupsOk || !tabsOk) return null;

  const normalized: SavedWindow = {
    id: id as string,
    type: type as SavedWindow['type'],
    state: state as SavedWindow['state'],
    focused: focused as boolean,
    tabs: normalizedTabs,
    groups: normalizedGroups,
  };
  if (normalizedBounds !== undefined) normalized.bounds = normalizedBounds;
  return normalized;
}

function validateStats(value: unknown, path: string, problems: string[], windowCount: number): SessionStats | null {
  if (!isPlainObject(value)) {
    problems.push(`${path}: stats doit être un objet.`);
    return null;
  }
  const { windowCount: statsWindowCount, tabCount, restorableTabCount, skippedTabCount } = value;
  let valid = true;
  if (!isFiniteNumber(statsWindowCount)) {
    problems.push(`${path}.windowCount: doit être un nombre fini.`);
    valid = false;
  }
  if (!isFiniteNumber(tabCount)) {
    problems.push(`${path}.tabCount: doit être un nombre fini.`);
    valid = false;
  }
  if (!isFiniteNumber(restorableTabCount)) {
    problems.push(`${path}.restorableTabCount: doit être un nombre fini.`);
    valid = false;
  }
  if (!isFiniteNumber(skippedTabCount)) {
    problems.push(`${path}.skippedTabCount: doit être un nombre fini.`);
    valid = false;
  }
  if (!valid) return null;

  const windowCountValue = statsWindowCount as number;
  const tabCountValue = tabCount as number;
  const restorableTabCountValue = restorableTabCount as number;
  const skippedTabCountValue = skippedTabCount as number;

  if (windowCountValue !== windowCount) {
    problems.push(`${path}.windowCount: incohérent avec le nombre de fenêtres (${windowCount}).`);
    valid = false;
  }
  if (tabCountValue !== restorableTabCountValue + skippedTabCountValue) {
    problems.push(`${path}: tabCount doit être égal à restorableTabCount + skippedTabCount.`);
    valid = false;
  }
  if (!valid) return null;

  return {
    windowCount: windowCountValue,
    tabCount: tabCountValue,
    restorableTabCount: restorableTabCountValue,
    skippedTabCount: skippedTabCountValue,
  };
}

function validateSession(value: unknown, path: string, problems: string[]): SessionRecord | null {
  if (!isPlainObject(value)) {
    problems.push(`${path}: la session doit être un objet.`);
    return null;
  }
  const { id, name, createdAt, updatedAt, origin, schemaVersion, windows, stats } = value;
  let valid = true;

  if (typeof id !== 'string' || id.length === 0) {
    problems.push(`${path}.id: identifiant de session manquant ou invalide.`);
    valid = false;
  }
  if (typeof name !== 'string') {
    problems.push(`${path}.name: doit être une chaîne.`);
    valid = false;
  }
  if (!isFiniteNumber(createdAt)) {
    problems.push(`${path}.createdAt: doit être un nombre fini.`);
    valid = false;
  }
  if (!isFiniteNumber(updatedAt)) {
    problems.push(`${path}.updatedAt: doit être un nombre fini.`);
    valid = false;
  }
  if (typeof origin !== 'string' || !SESSION_ORIGINS.has(origin)) {
    problems.push(`${path}.origin: doit être "manual-all" ou "manual-window".`);
    valid = false;
  }
  if (schemaVersion !== SCHEMA_VERSION) {
    problems.push(`${path}.schemaVersion: doit valoir ${SCHEMA_VERSION}.`);
    valid = false;
  }
  if (!Array.isArray(windows)) {
    problems.push(`${path}.windows: doit être un tableau.`);
    valid = false;
  }

  if (!valid || !Array.isArray(windows)) return null;

  const normalizedWindows: SavedWindow[] = [];
  const windowIds = new Set<string>();
  let windowsOk = true;
  windows.forEach((w, i) => {
    const normalizedWindow = validateWindow(w, `${path}.windows[${i}]`, problems);
    if (normalizedWindow === null) {
      windowsOk = false;
      return;
    }
    if (windowIds.has(normalizedWindow.id)) {
      problems.push(`${path}.windows[${i}].id: identifiant de fenêtre dupliqué (${normalizedWindow.id}).`);
      windowsOk = false;
      return;
    }
    windowIds.add(normalizedWindow.id);
    normalizedWindows.push(normalizedWindow);
  });

  const normalizedStats = validateStats(stats, `${path}.stats`, problems, windows.length);

  if (!windowsOk || normalizedStats === null) return null;

  return {
    id: id as string,
    schemaVersion: SCHEMA_VERSION,
    name: name as string,
    createdAt: createdAt as number,
    updatedAt: updatedAt as number,
    origin: origin as SessionRecord['origin'],
    windows: normalizedWindows,
    stats: normalizedStats,
  };
}

/**
 * Valide `value` comme `ExportEnvelope`. Accumule TOUS les problèmes
 * rencontrés dans `AppError.details` (sauf pour un `schemaVersion` d'enveloppe
 * non supporté, qui court-circuite avec `SCHEMA_VERSION_UNSUPPORTED`).
 */
export function validateEnvelope(value: unknown): ExportEnvelope {
  if (!isPlainObject(value)) {
    throw new AppError('INVALID_IMPORT', 'L’enveloppe doit être un objet JSON.', [
      'La valeur racine doit être un objet non nul et non tableau.',
    ]);
  }

  const { schemaVersion, exportedAt, sessions } = value;

  if (schemaVersion !== SCHEMA_VERSION) {
    throw new AppError(
      'SCHEMA_VERSION_UNSUPPORTED',
      `Version de schéma non prise en charge: ${String(schemaVersion)}.`,
      { schemaVersion },
    );
  }

  const problems: string[] = [];

  if (!isFiniteNumber(exportedAt)) {
    problems.push('exportedAt: doit être un nombre fini.');
  }
  if (!Array.isArray(sessions)) {
    problems.push('sessions: doit être un tableau.');
    throw new AppError('INVALID_IMPORT', 'Enveloppe d’import invalide.', problems);
  }

  const normalizedSessions: SessionRecord[] = [];
  const sessionIds = new Set<string>();
  sessions.forEach((s, i) => {
    const normalizedSession = validateSession(s, `sessions[${i}]`, problems);
    if (normalizedSession === null) return;
    if (sessionIds.has(normalizedSession.id)) {
      problems.push(`sessions[${i}].id: identifiant de session dupliqué (${normalizedSession.id}).`);
      return;
    }
    sessionIds.add(normalizedSession.id);
    normalizedSessions.push(normalizedSession);
  });

  if (problems.length > 0) {
    throw new AppError('INVALID_IMPORT', 'Enveloppe d’import invalide.', problems);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    exportedAt: exportedAt as number,
    sessions: normalizedSessions,
  };
}

/* ------------------------------------------------------------------ */
/* Forme canonique (comparaison de round-trip)                        */
/* ------------------------------------------------------------------ */

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v === undefined) continue;
      sorted[key] = sortKeysDeep(v);
    }
    return sorted;
  }
  return value;
}

/** Forme canonique stable d'une session, indépendante de l'ordre des clés JSON. */
export function canonicalizeSession(session: SessionRecord): unknown {
  return sortKeysDeep(session);
}

export function sessionsAreEquivalent(a: SessionRecord, b: SessionRecord): boolean {
  return JSON.stringify(canonicalizeSession(a)) === JSON.stringify(canonicalizeSession(b));
}

/* ------------------------------------------------------------------ */
/* Import                                                              */
/* ------------------------------------------------------------------ */

function randomId(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  // Repli (environnements sans crypto.randomUUID) : suffisant pour l'unicité locale.
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Importe une enveloppe déjà validée (ou à valider défensivement, car elle
 * peut provenir d'un message inter-contexte non fiable).
 *
 * Séquence : validation complète → résolution des collisions d'ids/noms →
 * une seule écriture bulk via `saveSessions` (qui vérifie elle-même le quota
 * avant d'écrire quoi que ce soit).
 */
export async function importEnvelope(
  envelope: ExportEnvelope,
  strategy: ImportStrategy,
): Promise<{ imported: number; skipped: number; overwritten: number }> {
  const normalized = validateEnvelope(envelope);

  const existingEntries = await listSessions();
  const idsInUse = new Set(existingEntries.map((e) => e.id));
  const existingIds = new Set(idsInUse);
  const namesInUse = new Set(existingEntries.map((e) => e.name));

  let imported = 0;
  let skipped = 0;
  let overwritten = 0;
  const toWrite: SessionRecord[] = [];

  for (const session of normalized.sessions) {
    if (existingIds.has(session.id)) {
      if (strategy === 'skip') {
        skipped += 1;
        continue;
      }
      if (strategy === 'overwrite') {
        toWrite.push(session);
        overwritten += 1;
        continue;
      }
      // keep-both : nouvel id, nom suffixé en cas de collision de nom.
      const newId = randomId();
      const newName = namesInUse.has(session.name) ? `${session.name} (importé)` : session.name;
      toWrite.push({ ...session, id: newId, name: newName });
      idsInUse.add(newId);
      namesInUse.add(newName);
      imported += 1;
      continue;
    }

    toWrite.push(session);
    idsInUse.add(session.id);
    namesInUse.add(session.name);
    imported += 1;
  }

  if (toWrite.length > 0) {
    await saveSessions(toWrite);
  }

  return { imported, skipped, overwritten };
}
