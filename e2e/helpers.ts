import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { chromium, type BrowserContext, type Page } from '@playwright/test';

// Playwright s'exécute depuis la racine du dépôt (cf. `testDir` dans la config).
export const DIST = resolve(process.cwd(), 'dist');

if (!existsSync(join(DIST, 'manifest.json'))) {
  throw new Error('dist/ est absent : lance `npm run build` avant les tests E2E.');
}

export function newProfileDir(): string {
  return mkdtempSync(join(tmpdir(), 'ess-e2e-'));
}

export function removeProfileDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export type Harness = {
  context: BrowserContext;
  extensionId: string;
  /** Page d'extension servant de client de messagerie (comme le popup). */
  client: Page;
};

/**
 * Lance Chromium avec l'extension chargée sur un profil PERSISTANT.
 *
 * Le répertoire de profil est fourni par l'appelant pour pouvoir fermer le
 * navigateur puis le relancer sur le MÊME profil : c'est la seule façon de
 * vérifier qu'une session survit à un redémarrage réel (fermer le contexte ne
 * suffit pas, il faut rouvrir sur le même `user-data-dir`).
 */
export async function launchWithExtension(profileDir: string): Promise<Harness> {
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${DIST}`,
      `--load-extension=${DIST}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  let worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 30_000 });
  const extensionId = new URL(worker.url()).host;

  // Une page d'extension est nécessaire : `runtime.sendMessage` n'est jamais
  // délivré au contexte émetteur, le worker ne peut donc pas s'auto-appeler.
  const client = await context.newPage();
  await client.goto(`chrome-extension://${extensionId}/popup/popup.html`);

  return { context, extensionId, client };
}

/**
 * Neutralise `chrome.tabs.discard` dans le service worker.
 *
 * Limite d'environnement, pas du produit : décharger un onglet fait tomber la
 * connexion CDP de Playwright et le navigateur entier se ferme. Le déchargement
 * est explicitement « best-effort » côté produit ; il est couvert par les tests
 * unitaires et par le spike 01 sur Edge réel.
 */
export async function neutralizeDiscard(harness: Harness): Promise<void> {
  const worker =
    harness.context.serviceWorkers()[0] ??
    (await harness.context.waitForEvent('serviceworker', { timeout: 30_000 }));
  await worker.evaluate(() => {
    chrome.tabs.discard = ((tabId: number) =>
      Promise.resolve({ id: tabId, discarded: false })) as typeof chrome.tabs.discard;
  });
}

/** Envoie une requête au service worker exactement comme le fait le popup. */
export async function callWorker<T = unknown>(harness: Harness, request: unknown): Promise<T> {
  const response = await harness.client.evaluate(
    async (req) => (await chrome.runtime.sendMessage(req)) as unknown,
    request,
  );

  const typed = response as
    | { ok: true; data: T }
    | { ok: false; error: { code: string; message: string } }
    | undefined;

  if (!typed || typeof typed !== 'object') {
    throw new Error(`Réponse inattendue du service worker : ${JSON.stringify(response)}`);
  }
  if (!typed.ok) {
    const error = new Error(typed.error.message);
    (error as Error & { code?: string }).code = typed.error.code;
    throw error;
  }
  return typed.data;
}

/** Onglets d'une fenêtre, triés par index, tels que vus par l'API chrome. */
export type TabSnapshot = {
  index: number;
  url: string;
  pinned: boolean;
  active: boolean;
  groupId: number;
};

export type WindowSnapshot = {
  id: number;
  type: string;
  tabs: TabSnapshot[];
  groups: Array<{ id: number; title?: string; color?: string }>;
};

/** Photographie l'état réel du navigateur via les APIs chrome. */
export async function snapshotBrowser(harness: Harness): Promise<WindowSnapshot[]> {
  return await harness.client.evaluate(async () => {
    const windows = await chrome.windows.getAll({ populate: true });
    const result = [];
    for (const w of windows) {
      const tabs = (w.tabs ?? [])
        .slice()
        .sort((a, b) => a.index - b.index)
        .map((t) => ({
          index: t.index,
          url: t.pendingUrl ?? t.url ?? '',
          pinned: Boolean(t.pinned),
          active: Boolean(t.active),
          groupId: t.groupId ?? -1,
        }));
      const groups = await chrome.tabGroups.query({ windowId: w.id! });
      result.push({
        id: w.id!,
        type: String(w.type),
        tabs,
        groups: groups.map((g) => ({ id: g.id, title: g.title, color: g.color })),
      });
    }
    return result;
  });
}

/** Attend que la condition soit vraie, en interrogeant régulièrement. */
export async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 30_000,
  intervalMs = 250,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('Condition non satisfaite dans le délai imparti.');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
