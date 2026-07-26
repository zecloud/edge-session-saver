/**
 * Moteur de restauration.
 *
 * Principe directeur : des checkpoints sont écrits AVANT et APRÈS chaque
 * effet de bord (création de fenêtre, création d'onglet) dans le stockage
 * persistant (`RestoreOperation`). En cas de coupure du service worker, une
 * reprise (`resumeRestore`) repart du dernier checkpoint confirmé, sans
 * recréer les effets déjà journalisés. Un effet resté "pendingEffect" au
 * moment de la coupure (donc jamais confirmé) est retenté à la reprise ;
 * c'est une limite assumée du modèle (pas d'atomicité possible entre l'appel
 * chrome.* et l'écriture du checkpoint suivant), documentée ici plutôt que
 * cachée.
 *
 * NB : le mot « idempotent » est volontairement évité — la garantie réelle
 * est « reprise depuis le dernier checkpoint sans recréer les effets déjà
 * journalisés », ce qui est différent d'une idempotence stricte.
 */

import type {
  RestoreMode,
  RestoreOperation,
  RestoreReport,
  SavedGroup,
  SavedTab,
  SavedWindow,
  SessionRecord,
} from '@/types';
import { CONFIRM_TAB_THRESHOLD, CONFIRM_WINDOW_THRESHOLD, HEARTBEAT_STALE_MS, MAX_UNDISCARDED_TABS } from '@/types';
import { AppError, logger, toAppError } from '@/core/errors';
import {
  clearRestoreOperation,
  getSession,
  readRestoreOperation,
  writeRestoreOperation,
} from '@/core/storage';

/* ------------------------------------------------------------------ */
/* Utilitaires                                                         */
/* ------------------------------------------------------------------ */

function newId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function emptyReport(): RestoreReport {
  return {
    restoredTabs: 0,
    restoredWindows: 0,
    skippedTabs: 0,
    failedTabs: 0,
    failedWindows: 0,
    notDiscardedTabs: 0,
    errors: [],
  };
}

/** Onglets restaurables, épinglés d'abord, puis non épinglés, ordre source conservé. */
function orderedRestorableTabs(win: SavedWindow): SavedTab[] {
  const restorable = win.tabs.filter((t) => t.restorable);
  const pinned = restorable.filter((t) => t.pinned).sort((a, b) => a.index - b.index);
  const unpinned = restorable.filter((t) => !t.pinned).sort((a, b) => a.index - b.index);
  return [...pinned, ...unpinned];
}

function countRestorableWindows(session: SessionRecord): number {
  return session.windows.filter((w) => w.tabs.some((t) => t.restorable)).length;
}

/* ------------------------------------------------------------------ */
/* Timing injectable (tests rapides, pas d'attente réelle)             */
/* ------------------------------------------------------------------ */

type SleepFn = (ms: number) => Promise<void>;

let sleepImpl: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Délais de backoff entre tentatives : 1 essai initial + un délai par retry. */
let retryDelaysMs: number[] = [200, 500];

/**
 * Permet aux tests d'accélérer/neutraliser le backoff. Usage interne only —
 * n'est pas destiné à l'UI.
 */
export function configureRestoreTiming(overrides: { sleep?: SleepFn; retryDelaysMs?: number[] }): void {
  if (overrides.sleep) sleepImpl = overrides.sleep;
  if (overrides.retryDelaysMs) retryDelaysMs = overrides.retryDelaysMs;
}

async function withRetries<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  const attempts = retryDelaysMs.length + 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const delay = retryDelaysMs[attempt];
      if (delay !== undefined) await sleepImpl(delay);
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------------ */
/* API publique                                                        */
/* ------------------------------------------------------------------ */

export function needsConfirmation(session: SessionRecord): boolean {
  return (
    session.stats.restorableTabCount > CONFIRM_TAB_THRESHOLD ||
    countRestorableWindows(session) > CONFIRM_WINDOW_THRESHOLD
  );
}

export async function getActiveOperation(): Promise<RestoreOperation | null> {
  const op = await readRestoreOperation();
  if (!op) return null;

  if (op.status === 'running' && Date.now() - op.heartbeatAt > HEARTBEAT_STALE_MS) {
    const reclassified: RestoreOperation = { ...op, status: 'interrupted' };
    await writeRestoreOperation(reclassified);
    logger.info('getActiveOperation: heartbeat périmé, opération reclassée "interrupted"', op.opId);
    return reclassified;
  }

  return op;
}

export async function startRestore(
  sessionId: string,
  mode: RestoreMode,
  confirmed: boolean,
): Promise<RestoreReport> {
  const active = await getActiveOperation();
  if (active && active.status === 'running') {
    throw new AppError('OPERATION_IN_PROGRESS', 'Une restauration est déjà en cours.');
  }

  const session = await getSession(sessionId);

  if (needsConfirmation(session) && !confirmed) {
    throw new AppError(
      'CONFIRMATION_REQUIRED',
      'Cette session dépasse les seuils de confirmation (onglets ou fenêtres).',
    );
  }

  if (session.stats.restorableTabCount === 0) {
    throw new AppError('NOTHING_TO_RESTORE', 'Aucun onglet restaurable dans cette session.');
  }

  const op: RestoreOperation = {
    opId: newId(),
    sessionId,
    mode,
    status: 'running',
    startedAt: Date.now(),
    heartbeatAt: Date.now(),
    cursor: { windowIndex: 0, tabIndex: 0 },
    createdWindowIds: [],
    createdTabIds: [],
    pendingEffect: null,
    report: { ...emptyReport(), skippedTabs: session.stats.skippedTabCount },
  };
  await writeRestoreOperation(op);

  return runEngine(op, session);
}

export async function resumeRestore(): Promise<RestoreReport> {
  const active = await getActiveOperation();
  if (!active || active.status !== 'interrupted') {
    throw new AppError('NO_OPERATION_TO_RESUME', 'Aucune opération de restauration à reprendre.');
  }

  const session = await getSession(active.sessionId);

  active.status = 'running';
  active.heartbeatAt = Date.now();
  await writeRestoreOperation(active);

  return runEngine(active, session);
}

export async function abandonRestore(): Promise<boolean> {
  const op = await readRestoreOperation();
  if (!op) return false;
  await clearRestoreOperation();
  return true;
}

/* ------------------------------------------------------------------ */
/* Moteur                                                              */
/* ------------------------------------------------------------------ */

type PersistFn = () => Promise<void>;

async function runEngine(op: RestoreOperation, session: SessionRecord): Promise<RestoreReport> {
  const persist: PersistFn = async () => {
    op.heartbeatAt = Date.now();
    await writeRestoreOperation(op);
  };

  try {
    if (op.mode === 'current-window') {
      await runCurrentWindowMode(op, session, persist);
    } else {
      await runNewWindowsMode(op, session, persist);
    }

    op.status = 'completed';
    op.pendingEffect = null;
    await writeRestoreOperation(op);
    await clearRestoreOperation();
    return op.report;
  } catch (err) {
    const appErr = toAppError(err);
    op.status = 'failed';
    op.report.errors.push({ code: appErr.code, message: appErr.message });
    await writeRestoreOperation(op);
    throw appErr;
  }
}

/** Vide au mieux la liste des onglets en attente de déchargement confirmé. */
async function retryPendingDischarges(
  pending: number[],
  report: RestoreReport,
  final: boolean,
): Promise<void> {
  if (pending.length === 0) return;

  const stillPending: number[] = [];
  for (const tabId of pending) {
    const result = await chrome.tabs.discard(tabId).catch(() => undefined);
    if (result?.discarded !== true) stillPending.push(tabId);
  }
  pending.length = 0;

  if (final) {
    report.notDiscardedTabs += stillPending.length;
    return;
  }

  // Ne jamais dépasser le plafond avant de continuer : au-delà, on
  // comptabilise l'échec définitivement plutôt que de retenter indéfiniment.
  if (stillPending.length >= MAX_UNDISCARDED_TABS) {
    report.notDiscardedTabs += stillPending.length;
  } else {
    pending.push(...stillPending);
  }
}

/**
 * Reconstruit `savedTabId -> runtimeTabId` par position, en supposant que les
 * onglets ont été créés dans le même ordre que `orderedTabs` (garanti par la
 * création strictement séquentielle). Permet de retrouver ce mapping même
 * après une reprise, sans avoir à le persister.
 */
async function buildTabIdMap(windowId: number, orderedTabs: SavedTab[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  let runtimeTabs: chrome.tabs.Tab[];
  try {
    runtimeTabs = (await chrome.tabs.query({ windowId })) as chrome.tabs.Tab[];
  } catch (err) {
    logger.error('buildTabIdMap: interrogation impossible', err);
    return map;
  }

  const sorted = [...runtimeTabs].sort((a, b) => a.index - b.index);
  if (sorted.length < orderedTabs.length) {
    logger.error('buildTabIdMap: incohérence d’ordre détectée avant groupement', {
      expected: orderedTabs.length,
      actual: sorted.length,
    });
  }

  for (let i = 0; i < orderedTabs.length; i++) {
    const savedTab = orderedTabs[i];
    const runtimeTab = sorted[i];
    if (savedTab && runtimeTab?.id !== undefined) {
      map.set(savedTab.id, runtimeTab.id);
    }
  }
  return map;
}

/** Dégradation propre si chrome.tabGroups est absent : aucun groupe, aucune exception. */
async function recreateGroups(
  windowId: number,
  groups: SavedGroup[],
  orderedTabs: SavedTab[],
  tabIdBySavedId: Map<string, number>,
  report: RestoreReport,
): Promise<void> {
  const groupsApi = (globalThis as { chrome?: typeof chrome }).chrome?.tabGroups;
  if (!groupsApi || groups.length === 0) return;

  for (const group of groups) {
    const members = orderedTabs.filter((t) => t.groupId === group.id);
    if (members.length === 0) continue;

    const runtimeIds = members
      .map((t) => tabIdBySavedId.get(t.id))
      .filter((id): id is number => id !== undefined);
    if (runtimeIds.length === 0) continue;

    try {
      const groupId = await chrome.tabs.group({ tabIds: runtimeIds, createProperties: { windowId } });
      await groupsApi.update(groupId, {
        title: group.title,
        color: group.color as chrome.tabGroups.ColorEnum | undefined,
        collapsed: group.collapsed,
      });
    } catch (err) {
      const appErr = toAppError(err);
      report.errors.push({ code: appErr.code, message: `Groupe non recréé: ${appErr.message}` });
    }
  }
}

/**
 * Restaure une fenêtre sauvegardée sous forme d'une nouvelle fenêtre.
 * Gère la reprise mid-fenêtre : `op.cursor.tabIndex === 0` signifie que la
 * fenêtre n'a pas encore été créée (ou que sa création a été interrompue
 * avant confirmation) ; sinon la fenêtre existe déjà et son id runtime est le
 * dernier de `createdWindowIds` (invariant garanti par le traitement
 * strictement séquentiel des fenêtres).
 */
async function restoreOneWindow(
  op: RestoreOperation,
  win: SavedWindow,
  orderedTabs: SavedTab[],
  persist: PersistFn,
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const wi = op.cursor.windowIndex;
  let windowId: number;

  if (op.cursor.tabIndex === 0) {
    const first = orderedTabs[0];
    if (!first) {
      return { ok: false, code: 'WINDOW_CREATE_FAILED', message: 'Aucun onglet à restaurer.' };
    }

    op.pendingEffect = { kind: 'create-window', windowIndex: wi };
    await persist();

    let created: chrome.windows.Window;
    try {
      created = await withRetries(() =>
        chrome.windows.create({
          url: first.url,
          type: win.type,
          left: win.bounds?.left,
          top: win.bounds?.top,
          width: win.bounds?.width,
          height: win.bounds?.height,
          state: 'normal',
          focused: false,
        }),
      );
    } catch (err) {
      const appErr = toAppError(err, 'WINDOW_CREATE_FAILED');
      op.pendingEffect = null;
      await persist();
      return { ok: false, code: appErr.code, message: appErr.message };
    }

    const createdWindowId = created.id;
    const tab0Id = created.tabs?.[0]?.id;
    if (createdWindowId === undefined || tab0Id === undefined) {
      op.pendingEffect = null;
      await persist();
      return { ok: false, code: 'WINDOW_CREATE_FAILED', message: 'Fenêtre créée sans onglet initial.' };
    }
    windowId = createdWindowId;

    if (first.pinned) {
      try {
        await chrome.tabs.update(tab0Id, { pinned: true });
      } catch (err) {
        logger.error('restoreOneWindow: échec de l’épinglage du premier onglet', err);
      }
    }

    op.createdWindowIds.push(windowId);
    op.createdTabIds.push(tab0Id);
    op.report.restoredTabs += 1;
    op.cursor.tabIndex = 1;
    op.pendingEffect = null;
    await persist();
  } else {
    const lastWindowId = op.createdWindowIds[op.createdWindowIds.length - 1];
    if (lastWindowId === undefined) {
      return {
        ok: false,
        code: 'WINDOW_CREATE_FAILED',
        message: 'Reprise impossible : identifiant de fenêtre manquant.',
      };
    }
    windowId = lastWindowId;
  }

  const pendingDischarge: number[] = [];

  for (let ti = op.cursor.tabIndex; ti < orderedTabs.length; ti++) {
    const savedTab = orderedTabs[ti];
    if (!savedTab) continue;

    op.pendingEffect = { kind: 'create-tab', windowIndex: wi, tabIndex: ti };
    await persist();

    let runtimeTab: chrome.tabs.Tab;
    try {
      runtimeTab = await withRetries(() =>
        chrome.tabs.create({ windowId, url: savedTab.url, pinned: savedTab.pinned, active: false }),
      );
    } catch (err) {
      const appErr = toAppError(err, 'TAB_CREATE_FAILED');
      op.report.failedTabs += 1;
      op.report.errors.push({ code: appErr.code, message: appErr.message });
      op.pendingEffect = null;
      op.cursor.tabIndex = ti + 1;
      await persist();
      continue;
    }

    if (runtimeTab.id !== undefined) {
      const runtimeTabId = runtimeTab.id;
      op.createdTabIds.push(runtimeTabId);
      op.report.restoredTabs += 1;

      const discardResult = await chrome.tabs.discard(runtimeTabId).catch(() => undefined);
      if (discardResult?.discarded !== true) {
        pendingDischarge.push(runtimeTabId);
      }
      if (pendingDischarge.length >= MAX_UNDISCARDED_TABS) {
        await retryPendingDischarges(pendingDischarge, op.report, false);
      }
    }

    op.cursor.tabIndex = ti + 1;
    op.pendingEffect = null;
    await persist();
  }

  await retryPendingDischarges(pendingDischarge, op.report, true);

  op.pendingEffect = { kind: 'create-groups', windowIndex: wi };
  await persist();

  const tabIdBySavedId = await buildTabIdMap(windowId, orderedTabs);
  const tab0Saved = orderedTabs[0];
  const activeSaved = orderedTabs.find((t) => t.active);

  if (activeSaved && tab0Saved && activeSaved.id !== tab0Saved.id) {
    const activeRuntimeId = tabIdBySavedId.get(activeSaved.id);
    if (activeRuntimeId !== undefined) {
      try {
        await chrome.tabs.update(activeRuntimeId, { active: true });
      } catch (err) {
        logger.error('restoreOneWindow: échec de l’activation de l’onglet actif sauvegardé', err);
      }
    }
    // Le placeholder (tab0, créé actif par windows.create) peut désormais être
    // déchargé puisqu'il n'est plus l'onglet actif.
    const tab0RuntimeId = tabIdBySavedId.get(tab0Saved.id);
    if (tab0RuntimeId !== undefined) {
      const result = await chrome.tabs.discard(tab0RuntimeId).catch(() => undefined);
      if (result?.discarded !== true) op.report.notDiscardedTabs += 1;
    }
  }

  await recreateGroups(windowId, win.groups, orderedTabs, tabIdBySavedId, op.report);

  if (win.state !== 'normal') {
    try {
      await chrome.windows.update(windowId, { state: win.state });
    } catch (err) {
      logger.error('restoreOneWindow: échec de windows.update (state)', err);
    }
  }

  op.report.restoredWindows += 1;
  op.pendingEffect = null;
  await persist();

  return { ok: true };
}

async function runNewWindowsMode(op: RestoreOperation, session: SessionRecord, persist: PersistFn): Promise<void> {
  for (let wi = op.cursor.windowIndex; wi < session.windows.length; wi++) {
    op.cursor.windowIndex = wi;
    const win = session.windows[wi];
    if (!win) continue;

    const orderedTabs = orderedRestorableTabs(win);
    if (orderedTabs.length === 0) {
      op.report.errors.push({
        code: 'WINDOW_SKIPPED_EMPTY',
        message: `Fenêtre ${wi} ignorée : aucun onglet restaurable.`,
      });
      op.cursor.tabIndex = 0;
      op.pendingEffect = null;
      op.cursor.windowIndex = wi + 1;
      await persist();
      continue;
    }

    const result = await restoreOneWindow(op, win, orderedTabs, persist);
    if (!result.ok) {
      op.report.failedWindows += 1;
      op.report.errors.push({ code: result.code, message: result.message });
    }

    op.cursor.windowIndex = wi + 1;
    op.cursor.tabIndex = 0;
    op.pendingEffect = null;
    await persist();
  }
}

async function runCurrentWindowMode(
  op: RestoreOperation,
  session: SessionRecord,
  persist: PersistFn,
): Promise<void> {
  const current = await chrome.windows.getCurrent();
  const windowId = current.id;
  if (windowId === undefined) {
    throw new AppError('WINDOW_CREATE_FAILED', 'Fenêtre courante introuvable.');
  }

  const pendingDischarge: number[] = [];

  for (let wi = op.cursor.windowIndex; wi < session.windows.length; wi++) {
    op.cursor.windowIndex = wi;
    const win = session.windows[wi];
    if (!win) continue;

    const orderedTabs = orderedRestorableTabs(win);
    if (orderedTabs.length === 0) {
      op.report.errors.push({
        code: 'WINDOW_SKIPPED_EMPTY',
        message: `Fenêtre ${wi} ignorée : aucun onglet restaurable.`,
      });
      op.cursor.tabIndex = 0;
      op.pendingEffect = null;
      op.cursor.windowIndex = wi + 1;
      await persist();
      continue;
    }

    const tabIdBySavedId = new Map<string, number>();

    for (let ti = op.cursor.tabIndex; ti < orderedTabs.length; ti++) {
      const savedTab = orderedTabs[ti];
      if (!savedTab) continue;

      op.pendingEffect = { kind: 'create-tab', windowIndex: wi, tabIndex: ti };
      await persist();

      let runtimeTab: chrome.tabs.Tab;
      try {
        runtimeTab = await withRetries(() =>
          chrome.tabs.create({ windowId, url: savedTab.url, pinned: savedTab.pinned, active: false }),
        );
      } catch (err) {
        const appErr = toAppError(err, 'TAB_CREATE_FAILED');
        op.report.failedTabs += 1;
        op.report.errors.push({ code: appErr.code, message: appErr.message });
        op.pendingEffect = null;
        op.cursor.tabIndex = ti + 1;
        await persist();
        continue;
      }

      if (runtimeTab.id !== undefined) {
        const runtimeTabId = runtimeTab.id;
        tabIdBySavedId.set(savedTab.id, runtimeTabId);
        op.createdTabIds.push(runtimeTabId);
        op.report.restoredTabs += 1;

        const discardResult = await chrome.tabs.discard(runtimeTabId).catch(() => undefined);
        if (discardResult?.discarded !== true) pendingDischarge.push(runtimeTabId);
        if (pendingDischarge.length >= MAX_UNDISCARDED_TABS) {
          await retryPendingDischarges(pendingDischarge, op.report, false);
        }
      }

      op.cursor.tabIndex = ti + 1;
      op.pendingEffect = null;
      await persist();
    }

    await recreateGroups(windowId, win.groups, orderedTabs, tabIdBySavedId, op.report);

    op.cursor.windowIndex = wi + 1;
    op.cursor.tabIndex = 0;
    op.pendingEffect = null;
    await persist();
  }

  await retryPendingDischarges(pendingDischarge, op.report, true);
}

export const __internal = {
  orderedRestorableTabs,
  withRetries,
};
