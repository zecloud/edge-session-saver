/**
 * Helpers de formatage purs (aucune dépendance à `chrome`).
 *
 * Toutes les fonctions sont déterministes lorsqu'on leur passe explicitement
 * la date / le `now` à utiliser, ce qui les rend testables sans mock de temps.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** Formate un timestamp en date relative en français ("il y a 5 min", ...). */
export function formatRelativeDate(timestamp: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - timestamp);

  if (diff < MINUTE_MS) {
    return "à l'instant";
  }
  if (diff < HOUR_MS) {
    const minutes = Math.floor(diff / MINUTE_MS);
    return `il y a ${minutes} min`;
  }
  if (diff < DAY_MS) {
    const hours = Math.floor(diff / HOUR_MS);
    return `il y a ${hours} h`;
  }
  if (diff < WEEK_MS) {
    const days = Math.floor(diff / DAY_MS);
    return `il y a ${days} j`;
  }
  return new Date(timestamp).toLocaleDateString('fr-FR');
}

/** Formate un nombre en notation française (virgule décimale), sans décimale inutile. */
function formatFrenchNumber(value: number, maxDecimals: number): string {
  const rounded = Number(value.toFixed(maxDecimals));
  return rounded.toLocaleString('fr-FR', { maximumFractionDigits: maxDecimals });
}

/** Formate une taille en octets en unité lisible ("512 o", "1,5 Ko", "2,3 Mo"). */
export function formatBytes(bytes: number): string {
  const abs = Math.abs(bytes);
  if (abs < 1024) {
    return `${bytes} o`;
  }
  if (abs < 1024 * 1024) {
    return `${formatFrenchNumber(bytes / 1024, 1)} Ko`;
  }
  return `${formatFrenchNumber(bytes / (1024 * 1024), 1)} Mo`;
}

/** Formate le résumé d'une session : "3 fenêtres · 25 onglets (2 ignorés)". */
export function formatSessionSummary(entry: {
  windowCount: number;
  tabCount: number;
  skippedTabCount: number;
}): string {
  const { windowCount, tabCount, skippedTabCount } = entry;
  const windowsPart = `${windowCount} fenêtre${windowCount > 1 ? 's' : ''}`;
  const tabsPart = `${tabCount} onglet${tabCount > 1 ? 's' : ''}`;
  let summary = `${windowsPart} · ${tabsPart}`;
  if (skippedTabCount > 0) {
    summary += ` (${skippedTabCount} ignoré${skippedTabCount > 1 ? 's' : ''})`;
  }
  return summary;
}

/** Nom de session par défaut proposé dans le champ de saisie du popup. */
export function defaultSessionName(date: Date = new Date()): string {
  return `Session ${date.toLocaleString('fr-FR')}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Nom de fichier d'export : "edge-session-saver-YYYY-MM-DD-HHmm.json" (heure locale). */
export function exportFileName(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  return `edge-session-saver-${year}-${month}-${day}-${hours}${minutes}.json`;
}
