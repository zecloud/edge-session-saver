/**
 * Couche de stockage.
 *
 * `session:<id>` (SessionRecord) est la SOURCE DE VÉRITÉ.
 * `sessions:index` (SessionsIndex) n'est qu'un CACHE reconstructible.
 *
 * chrome.storage.local n'offre ni transaction ni compare-and-swap : la
 * cohérence vient donc de l'ordre d'écriture et d'une réconciliation
 * possible à tout moment, pas d'une quelconque atomicité magique.
 *
 * Ordre imposé :
 *  - écriture : session d'abord, index ensuite (une session orpheline se
 *    retrouve par réconciliation, une entrée d'index sans session non) ;
 *  - suppression : index d'abord, session ensuite (une entrée d'index
 *    orpheline est plus gênante qu'une session orpheline).
 */

import type { RestoreOperation, SessionRecord, SessionsIndex, SessionsIndexEntry } from '@/types';
import {
  RESTORE_OPERATION_KEY,
  SCHEMA_VERSION,
  SESSIONS_INDEX_KEY,
  SESSION_KEY_PREFIX,
  STORAGE_QUOTA_BYTES,
  STORAGE_SAFETY_MARGIN_BYTES,
} from '@/types';
import { AppError, logger, toAppError } from '@/core/errors';

function emptyIndex(): SessionsIndex {
  return { schemaVersion: SCHEMA_VERSION, entries: [] };
}

function sessionKey(id: string): string {
  return `${SESSION_KEY_PREFIX}${id}`;
}

/** Estime la taille en octets qu'occuperait `value` sérialisé en JSON. */
export function estimateBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function toIndexEntry(session: SessionRecord): SessionsIndexEntry {
  return {
    id: session.id,
    name: session.name,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    windowCount: session.stats.windowCount,
    tabCount: session.stats.tabCount,
    restorableTabCount: session.stats.restorableTabCount,
    skippedTabCount: session.stats.skippedTabCount,
  };
}

/** Vérifie qu'une valeur brute ressemble structurellement à un SessionRecord. */
function isPlausibleSessionRecord(value: unknown): value is SessionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.schemaVersion === SCHEMA_VERSION &&
    Array.isArray(candidate.windows) &&
    typeof candidate.stats === 'object' &&
    candidate.stats !== null
  );
}

/** Applique le mapping des erreurs storage.local vers des AppError typées. */
function mapStorageError(err: unknown): AppError {
  const message = err instanceof Error ? err.message : String(err);
  if (message.toLowerCase().includes('quota')) {
    return new AppError('STORAGE_QUOTA_EXCEEDED', message);
  }
  return new AppError('STORAGE_WRITE_FAILED', message);
}

/** Effectue `chrome.storage.local.set`, en gérant rejet ET `runtime.lastError`. */
async function storageSet(items: Record<string, unknown>): Promise<void> {
  try {
    await chrome.storage.local.set(items);
  } catch (err) {
    throw mapStorageError(err);
  }
  const lastError = chrome.runtime.lastError;
  if (lastError) {
    throw mapStorageError(new Error(lastError.message));
  }
}

async function storageGet(keys?: string | string[] | null): Promise<Record<string, unknown>> {
  try {
    return await chrome.storage.local.get(keys ?? null);
  } catch (err) {
    throw toAppError(err, 'STORAGE_READ_FAILED');
  }
}

/**
 * Lit l'index. Toute absence/corruption/version inconnue est tolérée : l'index
 * n'est qu'un cache, sa perte n'est jamais fatale.
 */
export async function readIndex(): Promise<SessionsIndex> {
  let raw: Record<string, unknown>;
  try {
    raw = await storageGet(SESSIONS_INDEX_KEY);
  } catch (err) {
    logger.error('readIndex: lecture impossible, repli sur un index vide', err);
    return emptyIndex();
  }

  const value = raw[SESSIONS_INDEX_KEY];
  if (typeof value !== 'object' || value === null) {
    if (value !== undefined) {
      logger.error('readIndex: valeur non-objet, repli sur un index vide', value);
    }
    return emptyIndex();
  }

  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== SCHEMA_VERSION || !Array.isArray(candidate.entries)) {
    logger.error('readIndex: structure ou schemaVersion invalide, repli sur un index vide', value);
    return emptyIndex();
  }

  return { schemaVersion: SCHEMA_VERSION, entries: candidate.entries as SessionsIndexEntry[] };
}

async function writeIndex(index: SessionsIndex): Promise<void> {
  await storageSet({ [SESSIONS_INDEX_KEY]: index });
}

export async function listSessions(): Promise<SessionsIndexEntry[]> {
  const index = await readIndex();
  return [...index.entries].sort((a, b) => b.createdAt - a.createdAt);
}

export async function getSessionOrNull(id: string): Promise<SessionRecord | null> {
  const raw = await storageGet(sessionKey(id));
  const value = raw[sessionKey(id)];
  if (!isPlausibleSessionRecord(value)) return null;
  return value;
}

export async function getSession(id: string): Promise<SessionRecord> {
  const session = await getSessionOrNull(id);
  if (session === null) {
    throw new AppError('SESSION_NOT_FOUND', `Session introuvable: ${id}`);
  }
  return session;
}

export async function getUsage(): Promise<{
  bytesInUse: number;
  quotaBytes: number;
  safeRemainingBytes: number;
}> {
  let bytesInUse: number;
  try {
    bytesInUse = await chrome.storage.local.getBytesInUse();
  } catch (err) {
    throw toAppError(err, 'STORAGE_READ_FAILED');
  }
  const safeLimit = STORAGE_QUOTA_BYTES - STORAGE_SAFETY_MARGIN_BYTES;
  const safeRemainingBytes = Math.max(0, safeLimit - bytesInUse);
  return { bytesInUse, quotaBytes: STORAGE_QUOTA_BYTES, safeRemainingBytes };
}

export async function assertCanWrite(estimatedBytes: number): Promise<void> {
  const { bytesInUse } = await getUsage();
  const safeLimit = STORAGE_QUOTA_BYTES - STORAGE_SAFETY_MARGIN_BYTES;
  if (bytesInUse + estimatedBytes > safeLimit) {
    throw new AppError(
      'STORAGE_QUOTA_EXCEEDED',
      `Écriture refusée : ${estimatedBytes} octets dépasseraient la marge de sécurité du quota.`,
    );
  }
}

function upsertEntry(entries: SessionsIndexEntry[], entry: SessionsIndexEntry): SessionsIndexEntry[] {
  const idx = entries.findIndex((e) => e.id === entry.id);
  if (idx === -1) return [...entries, entry];
  const next = [...entries];
  next[idx] = entry;
  return next;
}

/**
 * Écrit la session (source de vérité) puis met à jour l'index (cache).
 * Si la mise à jour de l'index échoue, on ne relance pas : la session reste
 * valide et sera retrouvée par `reconcileIndex()`.
 */
export async function saveSession(session: SessionRecord): Promise<SessionsIndexEntry> {
  await assertCanWrite(estimateBytes(session));
  await storageSet({ [sessionKey(session.id)]: session });

  const entry = toIndexEntry(session);
  try {
    const index = await readIndex();
    const entries = upsertEntry(index.entries, entry);
    await writeIndex({ schemaVersion: SCHEMA_VERSION, entries });
  } catch (err) {
    logger.error('saveSession: mise à jour de l’index échouée, réconciliation ultérieure requise', err);
  }

  return entry;
}

/**
 * Écriture bulk : une seule vérification de quota agrégée (sessions + index),
 * un seul appel `chrome.storage.local.set` portant toutes les sessions ET
 * l'index à jour. Utilisé par l'import.
 */
export async function saveSessions(sessions: SessionRecord[]): Promise<SessionsIndexEntry[]> {
  const index = await readIndex();
  let entries = index.entries;
  const newEntries: SessionsIndexEntry[] = [];
  const items: Record<string, unknown> = {};

  for (const session of sessions) {
    items[sessionKey(session.id)] = session;
    const entry = toIndexEntry(session);
    entries = upsertEntry(entries, entry);
    newEntries.push(entry);
  }

  const updatedIndex = { schemaVersion: SCHEMA_VERSION, entries };
  items[SESSIONS_INDEX_KEY] = updatedIndex;

  // Inclure l'index mis à jour dans l'estimation pour éviter de dépasser la
  // marge de sécurité à cause de lui lors de l'écriture bulk.
  const totalBytes = sessions.reduce((sum, s) => sum + estimateBytes(s), 0) + estimateBytes(updatedIndex);
  await assertCanWrite(totalBytes);

  await storageSet(items);
  return newEntries;
}

export async function renameSession(id: string, name: string): Promise<SessionsIndexEntry> {
  const session = await getSession(id);
  const updated: SessionRecord = { ...session, name, updatedAt: Date.now() };
  return saveSession(updated);
}

/**
 * Supprime d'abord l'entrée d'index, puis la session : une entrée d'index
 * orpheline est plus gênante qu'une session orpheline (la réconciliation
 * retrouve les sessions par scan, pas les entrées d'index sans session).
 */
export async function deleteSession(id: string): Promise<boolean> {
  const session = await getSessionOrNull(id);
  if (session === null) return false;

  try {
    const index = await readIndex();
    const entries = index.entries.filter((e) => e.id !== id);
    await writeIndex({ schemaVersion: SCHEMA_VERSION, entries });
  } catch (err) {
    logger.error('deleteSession: mise à jour de l’index échouée', err);
  }

  try {
    await chrome.storage.local.remove(sessionKey(id));
  } catch (err) {
    throw toAppError(err, 'STORAGE_WRITE_FAILED');
  }

  return true;
}

export async function getAllSessions(): Promise<SessionRecord[]> {
  const all = await storageGet(null);
  const sessions: SessionRecord[] = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(SESSION_KEY_PREFIX)) continue;
    if (isPlausibleSessionRecord(value)) sessions.push(value);
  }
  return sessions;
}

export async function reconcileIndex(): Promise<{ rebuilt: boolean; added: number; removed: number }> {
  const all = await storageGet(null);
  const sessionsById = new Map<string, SessionRecord>();
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(SESSION_KEY_PREFIX)) continue;
    if (isPlausibleSessionRecord(value)) sessionsById.set(value.id, value);
  }

  const currentIndex = await readIndex();
  const currentIds = new Set(currentIndex.entries.map((e) => e.id));

  const added = [...sessionsById.keys()].filter((id) => !currentIds.has(id)).length;
  const removed = currentIndex.entries.filter((e) => !sessionsById.has(e.id)).length;

  const rebuiltEntries = [...sessionsById.values()]
    .map(toIndexEntry)
    .sort((a, b) => b.createdAt - a.createdAt);

  const diverges =
    added > 0 ||
    removed > 0 ||
    rebuiltEntries.length !== currentIndex.entries.length ||
    JSON.stringify(rebuiltEntries) !==
      JSON.stringify([...currentIndex.entries].sort((a, b) => b.createdAt - a.createdAt));

  if (diverges) {
    await writeIndex({ schemaVersion: SCHEMA_VERSION, entries: rebuiltEntries });
  }

  return { rebuilt: diverges, added, removed };
}

/* ------------------------------------------------------------------ */
/* Opération de restauration (persistance brute)                       */
/* ------------------------------------------------------------------ */

export async function readRestoreOperation(): Promise<RestoreOperation | null> {
  const raw = await storageGet(RESTORE_OPERATION_KEY);
  const value = raw[RESTORE_OPERATION_KEY];
  if (typeof value !== 'object' || value === null) return null;
  return value as RestoreOperation;
}

export async function writeRestoreOperation(op: RestoreOperation): Promise<void> {
  await storageSet({ [RESTORE_OPERATION_KEY]: op });
}

export async function clearRestoreOperation(): Promise<void> {
  try {
    await chrome.storage.local.remove(RESTORE_OPERATION_KEY);
  } catch (err) {
    throw toAppError(err, 'STORAGE_WRITE_FAILED');
  }
}
