/** Logique de la page d'import/export — contexte stable (onglet dédié). */

import { sendRequest } from '@/core/messages';
import type { ImportStrategy } from '@/core/messages';
import { SCHEMA_VERSION } from '@/types';
import type { ExportEnvelope } from '@/types';
import { exportFileName, formatBytes } from '@/ui/format';

function qs<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) {
    throw new Error(`Élément introuvable dans la page transfer : ${selector}`);
  }
  return el;
}

const storageUsageEl = qs<HTMLParagraphElement>('#storage-usage');

const errorBanner = qs<HTMLElement>('#error-banner');
const errorMessageEl = qs<HTMLParagraphElement>('#error-message');

const successBanner = qs<HTMLElement>('#success-banner');
const successMessageEl = qs<HTMLParagraphElement>('#success-message');

const exportBtn = qs<HTMLButtonElement>('#export-btn');

const importFileInput = qs<HTMLInputElement>('#import-file');
const importStrategySelect = qs<HTMLSelectElement>('#import-strategy');
const importBtn = qs<HTMLButtonElement>('#import-btn');

function showError(message: string): void {
  errorMessageEl.textContent = message;
  errorBanner.hidden = false;
  successBanner.hidden = true;
}

function showSuccess(message: string): void {
  successMessageEl.textContent = message;
  successBanner.hidden = false;
  errorBanner.hidden = true;
}

function clearBanners(): void {
  errorBanner.hidden = true;
  successBanner.hidden = true;
}

async function refreshStorageUsage(): Promise<void> {
  try {
    const usage = await sendRequest({ type: 'storage/usage' });
    storageUsageEl.textContent = `${formatBytes(usage.bytesInUse)} utilisés sur ${formatBytes(usage.quotaBytes)}`;
  } catch {
    storageUsageEl.textContent = '';
  }
}

async function handleExport(): Promise<void> {
  clearBanners();
  exportBtn.disabled = true;
  try {
    const { envelope } = await sendRequest({ type: 'transfer/export' });
    const json = JSON.stringify(envelope, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = exportFileName(new Date());
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showSuccess(`${envelope.sessions.length} session(s) exportée(s).`);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    exportBtn.disabled = false;
    void refreshStorageUsage();
  }
}

/** Validation structurelle minimale côté UI (la validation stricte reste côté worker). */
function isPlausibleExportEnvelope(value: unknown): value is ExportEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate['schemaVersion'] !== SCHEMA_VERSION) return false;
  if (!Array.isArray(candidate['sessions'])) return false;
  return true;
}

function selectedStrategy(): ImportStrategy {
  const value = importStrategySelect.value;
  if (value === 'overwrite' || value === 'skip' || value === 'keep-both') {
    return value;
  }
  return 'keep-both';
}

async function handleImport(): Promise<void> {
  clearBanners();
  const file = importFileInput.files?.item(0);
  if (!file) {
    showError('Sélectionnez un fichier à importer.');
    return;
  }

  importBtn.disabled = true;
  try {
    const text = await file.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      showError('Le fichier sélectionné n\'est pas un JSON valide.');
      return;
    }

    if (!isPlausibleExportEnvelope(parsed)) {
      showError(
        "Le fichier ne correspond pas au format attendu (version de schéma ou structure invalide).",
      );
      return;
    }

    const strategy = selectedStrategy();
    const result = await sendRequest({ type: 'transfer/import', envelope: parsed, strategy });
    showSuccess(
      `${result.imported} importée(s), ${result.skipped} ignorée(s), ${result.overwritten} écrasée(s).`,
    );
    importFileInput.value = '';
    importBtn.disabled = true;
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    importBtn.disabled = importFileInput.files?.length === 0;
    void refreshStorageUsage();
  }
}

exportBtn.addEventListener('click', () => void handleExport());
importFileInput.addEventListener('change', () => {
  importBtn.disabled = !importFileInput.files || importFileInput.files.length === 0;
});
importBtn.addEventListener('click', () => void handleImport());

void refreshStorageUsage();
