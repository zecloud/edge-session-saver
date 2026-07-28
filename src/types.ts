/**
 * Modèle de données — révision 2 du plan.
 *
 * Règle fondamentale : `session:<id>` (SessionRecord) est la SOURCE DE VÉRITÉ,
 * `sessions:index` (SessionsIndex) n'est qu'un CACHE reconstructible.
 */

export const SCHEMA_VERSION = 1 as const;
export type SchemaVersion = typeof SCHEMA_VERSION;

/** Préfixe des clés de session dans chrome.storage.local. */
export const SESSION_KEY_PREFIX = 'session:';
/** Clé de l'index (cache) dans chrome.storage.local. */
export const SESSIONS_INDEX_KEY = 'sessions:index';
/** Clé de l'opération de restauration en cours / interrompue. */
export const RESTORE_OPERATION_KEY = 'restore:operation';

export type SessionOrigin = 'manual-all' | 'manual-window';

export type WindowState = 'normal' | 'minimized' | 'maximized' | 'fullscreen';
export type WindowType = 'normal' | 'popup';

export type WindowBounds = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type SavedGroup = {
  /** Identifiant local à la session (pas l'id runtime du navigateur). */
  id: string;
  title?: string;
  /** chrome.tabGroups.ColorEnum ("grey" | "blue" | ...). */
  color?: string;
  collapsed: boolean;
};

export type SavedTab = {
  /** Identifiant local à la session. */
  id: string;
  /** `pendingUrl ?? url` au moment de la capture. */
  url: string;
  title: string;
  favIconUrl?: string;
  /** Index d'origine dans la fenêtre (ordre source). */
  index: number;
  pinned: boolean;
  active: boolean;
  /** Référence vers SavedGroup.id, absent si l'onglet n'est pas groupé. */
  groupId?: string;
  /** false => ignoré à la restauration mais conservé pour information. */
  restorable: boolean;
};

export type SavedWindow = {
  /** Identifiant local à la session. */
  id: string;
  type: WindowType;
  state: WindowState;
  bounds?: WindowBounds;
  focused: boolean;
  tabs: SavedTab[];
  groups: SavedGroup[];
};

export type SessionStats = {
  windowCount: number;
  /** Total capturé : restorableTabCount + skippedTabCount. */
  tabCount: number;
  restorableTabCount: number;
  skippedTabCount: number;
};

/** Source de vérité, stockée sous `session:<id>`. */
export type SessionRecord = {
  id: string;
  schemaVersion: SchemaVersion;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** Jamais réécrit à l'import : garantit le round-trip export/import. */
  origin: SessionOrigin;
  windows: SavedWindow[];
  stats: SessionStats;
};

export type SessionsIndexEntry = {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  windowCount: number;
  tabCount: number;
  restorableTabCount: number;
  skippedTabCount: number;
};

/** Cache reconstructible, stocké sous `sessions:index`. */
export type SessionsIndex = {
  schemaVersion: SchemaVersion;
  entries: SessionsIndexEntry[];
};

/** Enveloppe du fichier JSON exporté/importé. */
export type ExportEnvelope = {
  schemaVersion: SchemaVersion;
  /** Seul champ exclu de la comparaison canonique lors d'un round-trip. */
  exportedAt: number;
  sessions: SessionRecord[];
};

/* ------------------------------------------------------------------ */
/* Restauration                                                        */
/* ------------------------------------------------------------------ */

export type RestoreMode = 'new-windows' | 'current-window';

export type RestoreStatus = 'running' | 'interrupted' | 'completed' | 'failed';

export type RestoreReport = {
  restoredTabs: number;
  restoredWindows: number;
  /** Onglets non restaurables (protocole non autorisé). */
  skippedTabs: number;
  /** Créations d'onglets en échec. */
  failedTabs: number;
  /** Créations de fenêtres en échec. */
  failedWindows: number;
  /** Onglets pour lesquels tabs.discard n'a pas confirmé le déchargement. */
  notDiscardedTabs: number;
  errors: Array<{ code: string; message: string }>;
};

/**
 * Machine d'état persistée. Des checkpoints sont écrits AVANT et APRÈS chaque
 * effet de bord afin qu'une reprise ne duplique ni fenêtre ni onglet.
 */
export type RestoreOperation = {
  opId: string;
  sessionId: string;
  mode: RestoreMode;
  status: RestoreStatus;
  startedAt: number;
  /** Rafraîchi à chaque étape ; un heartbeat périmé => statut `interrupted`. */
  heartbeatAt: number;
  cursor: RestoreCursor;
  /** Ids runtime déjà créés, réutilisés en cas de reprise. */
  createdWindowIds: number[];
  createdTabIds: number[];
  /** Journal d'intention : effet engagé mais pas encore confirmé. */
  pendingEffect: PendingEffect | null;
  report: RestoreReport;
};

export type RestoreCursor = {
  /** Index de la fenêtre sauvegardée en cours (dans SessionRecord.windows). */
  windowIndex: number;
  /** Index de l'onglet en cours dans la fenêtre courante. */
  tabIndex: number;
};

export type PendingEffect =
  | { kind: 'create-window'; windowIndex: number }
  | { kind: 'create-tab'; windowIndex: number; tabIndex: number }
  | { kind: 'create-groups'; windowIndex: number };

/** Seuils au-delà desquels une confirmation utilisateur est requise. */
export const CONFIRM_TAB_THRESHOLD = 50;
export const CONFIRM_WINDOW_THRESHOLD = 5;

/** Heartbeat considéré comme périmé au-delà de ce délai (ms). */
export const HEARTBEAT_STALE_MS = 60_000;

/** Nombre maximal d'onglets créés mais pas encore déchargés. */
export const MAX_UNDISCARDED_TABS = 5;

/** Quota chrome.storage.local (Chromium >= 114) et marge de sécurité. */
export const STORAGE_QUOTA_BYTES = 10 * 1024 * 1024;
export const STORAGE_SAFETY_MARGIN_BYTES = 512 * 1024;
