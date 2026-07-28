/**
 * Allow-list de protocoles restaurables.
 *
 * IMPORTANT : ceci est volontairement une ALLOW-LIST (et non une deny-list de
 * préfixes) — correction explicite issue d'une revue technique. Une deny-list
 * de préfixes ("edge://", "chrome://", ...) laisserait passer tout ce qui
 * n'est pas explicitement bloqué (ex. futurs schémas internes non listés),
 * alors qu'une allow-list ne laisse passer que ce qui est explicitement sûr.
 */

/** Protocoles toujours autorisés. `file:` est conditionnel (voir isRestorableUrl). */
export const ALLOWED_PROTOCOLS: readonly string[] = ['http:', 'https:'];

export type RestorableUrlOptions = {
  /** Autorise `file:` uniquement si explicitement demandé et permis par le navigateur. */
  allowFileScheme?: boolean;
};

/**
 * Détermine si une URL peut être restaurée (créée via chrome.tabs.create).
 * Utilise une allow-list stricte de protocoles.
 */
export function isRestorableUrl(url: string, options: RestorableUrlOptions = {}): boolean {
  if (!url || url.trim() === '') return false;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (ALLOWED_PROTOCOLS.includes(parsed.protocol)) return true;
  if (parsed.protocol === 'file:' && options.allowFileScheme === true) return true;

  return false;
}

/**
 * Interroge chrome.extension.isAllowedFileSchemeAccess() pour savoir si
 * l'extension a l'autorisation d'accéder aux URLs `file:`. Se dégrade en
 * `false` si l'API est absente (par ex. dans des environnements de test).
 */
export async function isFileSchemeAllowed(): Promise<boolean> {
  const extensionApi = (globalThis as { chrome?: typeof chrome }).chrome?.extension;
  if (!extensionApi || typeof extensionApi.isAllowedFileSchemeAccess !== 'function') {
    return false;
  }
  try {
    return await extensionApi.isAllowedFileSchemeAccess();
  } catch {
    return false;
  }
}

/** Choisit l'URL à capturer pour un onglet : `pendingUrl` prime sur `url`. */
export function pickCaptureUrl(tab: { url?: string; pendingUrl?: string }): string {
  return tab.pendingUrl ?? tab.url ?? '';
}
