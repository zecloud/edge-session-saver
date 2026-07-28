import type { SavedGroup, SavedTab, SavedWindow, SessionOrigin, SessionRecord } from '@/types';
import { SCHEMA_VERSION } from '@/types';
import { toAppError } from '@/core/errors';
import { isFileSchemeAllowed, isRestorableUrl, pickCaptureUrl } from '@/core/urls';

/** Génère un id local, avec repli si `crypto.randomUUID` est indisponible. */
function newId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function defaultSessionName(): string {
  // L'extension cible uniquement un public francophone ; fr-FR est cohérent
  // avec src/ui/format.ts (defaultSessionName, formatRelativeDate).
  return `Session ${new Date().toLocaleString('fr-FR')}`;
}

const CAPTURABLE_WINDOW_TYPES = new Set<string>(['normal', 'popup']);

async function mapGroups(windowId: number): Promise<{
  groups: SavedGroup[];
  groupIdByRuntimeId: Map<number, string>;
}> {
  const groups: SavedGroup[] = [];
  const groupIdByRuntimeId = new Map<number, string>();

  const tabGroupsApi = (globalThis as { chrome?: typeof chrome }).chrome?.tabGroups;
  if (!tabGroupsApi) {
    return { groups, groupIdByRuntimeId };
  }

  const runtimeGroups = await tabGroupsApi.query({ windowId });
  for (const runtimeGroup of runtimeGroups) {
    const localId = newId();
    groupIdByRuntimeId.set(runtimeGroup.id, localId);
    const savedGroup: SavedGroup = {
      id: localId,
      collapsed: runtimeGroup.collapsed,
    };
    if (runtimeGroup.title !== undefined) savedGroup.title = runtimeGroup.title;
    if (runtimeGroup.color !== undefined) savedGroup.color = runtimeGroup.color;
    groups.push(savedGroup);
  }

  return { groups, groupIdByRuntimeId };
}

function mapTab(
  tab: chrome.tabs.Tab,
  allowFileScheme: boolean,
  groupIdByRuntimeId: Map<number, string>,
): SavedTab {
  const url = pickCaptureUrl(tab);
  const savedTab: SavedTab = {
    id: newId(),
    url,
    title: tab.title ?? '',
    index: tab.index,
    pinned: tab.pinned,
    active: tab.active,
    restorable: isRestorableUrl(url, { allowFileScheme }),
  };
  if (tab.favIconUrl !== undefined) savedTab.favIconUrl = tab.favIconUrl;

  const runtimeGroupId = tab.groupId;
  if (runtimeGroupId !== undefined && runtimeGroupId !== -1) {
    const localGroupId = groupIdByRuntimeId.get(runtimeGroupId);
    if (localGroupId !== undefined) savedTab.groupId = localGroupId;
  }

  return savedTab;
}

async function mapWindow(
  win: chrome.windows.Window,
  allowFileScheme: boolean,
): Promise<SavedWindow | null> {
  if (win.incognito) return null;
  if (win.type === undefined || !CAPTURABLE_WINDOW_TYPES.has(win.type)) return null;

  const windowId = win.id ?? -1;
  const { groups, groupIdByRuntimeId } = await mapGroups(windowId);
  const tabs = (win.tabs ?? []).map((tab) => mapTab(tab, allowFileScheme, groupIdByRuntimeId));

  const savedWindow: SavedWindow = {
    id: newId(),
    type: win.type as SavedWindow['type'],
    state: (win.state as SavedWindow['state']) ?? 'normal',
    focused: win.focused,
    tabs,
    groups,
  };

  const hasBounds =
    win.left !== undefined ||
    win.top !== undefined ||
    win.width !== undefined ||
    win.height !== undefined;
  if (hasBounds) {
    savedWindow.bounds = {
      left: win.left ?? 0,
      top: win.top ?? 0,
      width: win.width ?? 0,
      height: win.height ?? 0,
    };
  }

  return savedWindow;
}

function buildRecord(name: string, origin: SessionOrigin, windows: SavedWindow[]): SessionRecord {
  const trimmedName = name.trim();
  const now = Date.now();

  let restorableTabCount = 0;
  let skippedTabCount = 0;
  for (const win of windows) {
    for (const tab of win.tabs) {
      if (tab.restorable) restorableTabCount += 1;
      else skippedTabCount += 1;
    }
  }

  return {
    id: newId(),
    schemaVersion: SCHEMA_VERSION,
    name: trimmedName === '' ? defaultSessionName() : trimmedName,
    createdAt: now,
    updatedAt: now,
    origin,
    windows,
    stats: {
      windowCount: windows.length,
      tabCount: restorableTabCount + skippedTabCount,
      restorableTabCount,
      skippedTabCount,
    },
  };
}

export async function captureAllWindows(name: string): Promise<SessionRecord> {
  try {
    const allowFileScheme = await isFileSchemeAllowed();
    const runtimeWindows = await chrome.windows.getAll({ populate: true });
    const mapped = await Promise.all(
      runtimeWindows.map((win) => mapWindow(win, allowFileScheme)),
    );
    const windows = mapped.filter((w): w is SavedWindow => w !== null);
    return buildRecord(name, 'manual-all', windows);
  } catch (err) {
    throw toAppError(err);
  }
}

export async function captureCurrentWindow(name: string): Promise<SessionRecord> {
  try {
    const allowFileScheme = await isFileSchemeAllowed();
    const runtimeWindow = await chrome.windows.getCurrent({ populate: true });
    const mapped = await mapWindow(runtimeWindow, allowFileScheme);
    const windows = mapped !== null ? [mapped] : [];
    return buildRecord(name, 'manual-window', windows);
  } catch (err) {
    throw toAppError(err);
  }
}
