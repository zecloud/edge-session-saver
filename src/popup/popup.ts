/** Logique du popup — contexte éphémère : ne détient jamais une opération longue. */

import { sendRequest } from '@/core/messages';
import type { RestoreMode, RestoreReport, SessionsIndexEntry } from '@/types';
import { defaultSessionName, formatBytes, formatRelativeDate, formatSessionSummary } from '@/ui/format';

function qs<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) {
    throw new Error(`Élément introuvable dans le popup : ${selector}`);
  }
  return el;
}

const saveForm = qs<HTMLFormElement>('#save-form');
const sessionNameInput = qs<HTMLInputElement>('#session-name');
const saveWindowBtn = qs<HTMLButtonElement>('#save-window-btn');

const resumeBanner = qs<HTMLElement>('#resume-banner');
const resumeBtn = qs<HTMLButtonElement>('#resume-btn');
const abandonBtn = qs<HTMLButtonElement>('#abandon-btn');

const errorBanner = qs<HTMLElement>('#error-banner');
const errorMessageEl = qs<HTMLParagraphElement>('#error-message');
const errorDetailsEl = qs<HTMLDetailsElement>('#error-details');
const errorDetailsTextEl = qs<HTMLPreElement>('#error-details-text');

const toastEl = qs<HTMLElement>('#toast');

const loadingStateEl = qs<HTMLParagraphElement>('#loading-state');
const emptyStateEl = qs<HTMLParagraphElement>('#empty-state');
const sessionsListEl = qs<HTMLUListElement>('#sessions-list');

const transferLink = qs<HTMLAnchorElement>('#transfer-link');
const storageUsageEl = qs<HTMLSpanElement>('#storage-usage');

let toastTimer: ReturnType<typeof setTimeout> | undefined;
let busy = false;

/** Empêche les doubles soumissions pendant qu'une requête est en vol. */
function setBusy(value: boolean): void {
  busy = value;
  const buttons = document.querySelectorAll<HTMLButtonElement>('button');
  buttons.forEach((btn) => {
    btn.disabled = value;
  });
}

function showError(err: unknown): void {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
  let message = err instanceof Error ? err.message : String(err);
  if (code === 'OPERATION_IN_PROGRESS') {
    message = 'Une restauration est déjà en cours.';
  }
  errorMessageEl.textContent = message;
  errorBanner.hidden = false;

  if (code) {
    errorDetailsTextEl.textContent = `Code : ${code}`;
    errorDetailsEl.hidden = false;
  } else {
    errorDetailsEl.hidden = true;
  }
}

function clearError(): void {
  errorBanner.hidden = true;
  errorMessageEl.textContent = '';
  errorDetailsEl.hidden = true;
  errorDetailsTextEl.textContent = '';
}

function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 4000);
}

function setSessionsState(state: 'loading' | 'empty' | 'list'): void {
  loadingStateEl.hidden = state !== 'loading';
  emptyStateEl.hidden = state !== 'empty';
  sessionsListEl.hidden = state !== 'list';
}

function reportMessage(report: RestoreReport): string {
  const parts = [`${report.restoredWindows} fenêtre(s)`, `${report.restoredTabs} onglet(s) restaurés`];
  if (report.skippedTabs > 0) parts.push(`${report.skippedTabs} ignorés`);
  if (report.failedTabs > 0) parts.push(`${report.failedTabs} onglets en échec`);
  if (report.failedWindows > 0) parts.push(`${report.failedWindows} fenêtres en échec`);
  return parts.join(', ');
}

async function refreshStorageUsage(): Promise<void> {
  try {
    const usage = await sendRequest({ type: 'storage/usage' });
    storageUsageEl.textContent = `${formatBytes(usage.bytesInUse)} utilisés`;
  } catch {
    storageUsageEl.textContent = '';
  }
}

async function refreshResumeBanner(): Promise<void> {
  try {
    const { operation } = await sendRequest({ type: 'restore/status' });
    resumeBanner.hidden = !(operation && operation.status === 'interrupted');
  } catch {
    resumeBanner.hidden = true;
  }
}

function createSessionItem(entry: SessionsIndexEntry): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'session-item';

  const nameEl = document.createElement('p');
  nameEl.className = 'session-name';
  nameEl.textContent = entry.name;

  const metaEl = document.createElement('p');
  metaEl.className = 'session-meta';
  const relative = formatRelativeDate(entry.updatedAt);
  const summary = formatSessionSummary({
    windowCount: entry.windowCount,
    tabCount: entry.tabCount,
    skippedTabCount: entry.skippedTabCount,
  });
  metaEl.textContent = `${relative} · ${summary}`;

  const actionsEl = document.createElement('div');
  actionsEl.className = 'session-actions';

  const restoreBtn = document.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.className = 'btn btn-secondary btn-small';
  restoreBtn.textContent = 'Restaurer';
  restoreBtn.addEventListener('click', () => void handleRestore(entry, 'new-windows'));

  const restoreHereBtn = document.createElement('button');
  restoreHereBtn.type = 'button';
  restoreHereBtn.className = 'btn btn-secondary btn-small';
  restoreHereBtn.textContent = 'Restaurer ici';
  restoreHereBtn.addEventListener('click', () => void handleRestore(entry, 'current-window'));

  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'btn btn-secondary btn-small';
  renameBtn.textContent = 'Renommer';
  renameBtn.addEventListener('click', () => void handleRename(entry));

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'btn btn-danger btn-small';
  deleteBtn.textContent = 'Supprimer';
  deleteBtn.addEventListener('click', () => void handleDelete(entry));

  actionsEl.append(restoreBtn, restoreHereBtn, renameBtn, deleteBtn);
  li.append(nameEl, metaEl, actionsEl);
  return li;
}

function renderSessions(entries: SessionsIndexEntry[]): void {
  sessionsListEl.replaceChildren();
  if (entries.length === 0) {
    setSessionsState('empty');
    return;
  }
  const sorted = [...entries].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const entry of sorted) {
    sessionsListEl.append(createSessionItem(entry));
  }
  setSessionsState('list');
}

async function loadSessions(): Promise<void> {
  setSessionsState('loading');
  try {
    const { entries } = await sendRequest({ type: 'session/list' });
    renderSessions(entries);
  } catch (err) {
    setSessionsState('empty');
    showError(err);
  }
}

async function refreshAll(): Promise<void> {
  await Promise.all([loadSessions(), refreshResumeBanner(), refreshStorageUsage()]);
}

async function handleSaveAll(): Promise<void> {
  if (busy) return;
  clearError();
  const name = sessionNameInput.value.trim() || defaultSessionName();
  setBusy(true);
  try {
    const { session } = await sendRequest({ type: 'session/saveAll', name });
    const skipped = session.stats.skippedTabCount;
    const skippedPart = skipped > 0 ? ` (${skipped} ignorés)` : '';
    showToast(
      `${session.stats.windowCount} fenêtres, ${session.stats.restorableTabCount} onglets sauvegardés${skippedPart}`,
    );
    sessionNameInput.value = defaultSessionName();
    await loadSessions();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(false);
  }
}

async function handleSaveWindow(): Promise<void> {
  if (busy) return;
  clearError();
  const name = sessionNameInput.value.trim() || defaultSessionName();
  setBusy(true);
  try {
    const { session } = await sendRequest({ type: 'session/saveCurrentWindow', name });
    const skipped = session.stats.skippedTabCount;
    const skippedPart = skipped > 0 ? ` (${skipped} ignorés)` : '';
    showToast(`${session.stats.restorableTabCount} onglets sauvegardés${skippedPart}`);
    sessionNameInput.value = defaultSessionName();
    await loadSessions();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(false);
  }
}

async function handleRestore(entry: SessionsIndexEntry, mode: RestoreMode): Promise<void> {
  if (busy) return;
  clearError();
  setBusy(true);
  try {
    const first = await sendRequest({
      type: 'restore/start',
      sessionId: entry.id,
      mode,
      confirmed: false,
    });
    if ('confirmationRequired' in first) {
      const confirmed = window.confirm(
        `Cette session contient ${entry.windowCount} fenêtre(s) et ${entry.tabCount} onglet(s). Continuer la restauration ?`,
      );
      if (!confirmed) {
        return;
      }
      const second = await sendRequest({
        type: 'restore/start',
        sessionId: entry.id,
        mode,
        confirmed: true,
      });
      if ('report' in second) {
        showToast(reportMessage(second.report));
      }
    } else {
      showToast(reportMessage(first.report));
    }
    await refreshResumeBanner();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(false);
  }
}

async function handleResume(): Promise<void> {
  if (busy) return;
  clearError();
  setBusy(true);
  try {
    const { report } = await sendRequest({ type: 'restore/resume' });
    showToast(reportMessage(report));
    await refreshResumeBanner();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(false);
  }
}

async function handleAbandon(): Promise<void> {
  if (busy) return;
  clearError();
  setBusy(true);
  try {
    await sendRequest({ type: 'restore/abandon' });
    await refreshResumeBanner();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(false);
  }
}

async function handleRename(entry: SessionsIndexEntry): Promise<void> {
  if (busy) return;
  clearError();
  const nextName = window.prompt('Nouveau nom de la session', entry.name);
  if (nextName === null) return;
  const trimmed = nextName.trim();
  if (trimmed === '' || trimmed === entry.name) return;
  setBusy(true);
  try {
    await sendRequest({ type: 'session/rename', sessionId: entry.id, name: trimmed });
    await loadSessions();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(false);
  }
}

async function handleDelete(entry: SessionsIndexEntry): Promise<void> {
  if (busy) return;
  clearError();
  const confirmed = window.confirm(`Supprimer la session « ${entry.name} » ?`);
  if (!confirmed) return;
  setBusy(true);
  try {
    await sendRequest({ type: 'session/delete', sessionId: entry.id });
    await loadSessions();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(false);
  }
}

saveForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void handleSaveAll();
});
saveWindowBtn.addEventListener('click', () => void handleSaveWindow());
resumeBtn.addEventListener('click', () => void handleResume());
abandonBtn.addEventListener('click', () => void handleAbandon());

transferLink.addEventListener('click', (event) => {
  event.preventDefault();
  void chrome.tabs.create({ url: chrome.runtime.getURL('transfer/transfer.html') });
});

sessionNameInput.value = defaultSessionName();
void refreshAll();
