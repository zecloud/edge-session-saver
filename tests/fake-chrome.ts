/**
 * Faux `chrome.*` minimal mais fidèle, partagé par tous les tests unitaires.
 *
 * Couvre : storage.local, windows, tabs, tabGroups, runtime, extension.
 * Les comportements pièges sont reproduits volontairement :
 *  - `tabs.discard` peut résoudre `undefined` sans rejeter ;
 *  - l'onglet actif ne peut pas être déchargé ;
 *  - `windows.create` refuse `state` non-normal combiné à des bounds.
 */

export type FakeTab = {
  id: number;
  windowId: number;
  index: number;
  url: string;
  pendingUrl?: string;
  title: string;
  favIconUrl?: string;
  pinned: boolean;
  active: boolean;
  discarded: boolean;
  status: 'loading' | 'complete' | 'unloaded';
  groupId: number;
};

export type FakeWindow = {
  id: number;
  type: 'normal' | 'popup';
  state: 'normal' | 'minimized' | 'maximized' | 'fullscreen';
  focused: boolean;
  incognito: boolean;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
};

export type FakeGroup = {
  id: number;
  windowId: number;
  title?: string;
  color: string;
  collapsed: boolean;
};

export type MessageListener = (
  message: unknown,
  sender: { id: string },
  sendResponse: (response: unknown) => void,
) => boolean | undefined;

export type FakeChromeOptions = {  /** Force `tabs.discard` à résoudre `undefined` (cas réel observé). */
  discardReturnsUndefined?: boolean;
  /** Fait échouer la n-ième création de fenêtre (1-based). */
  failWindowCreateAt?: number;
  /** Fait échouer la n-ième création d'onglet (1-based). */
  failTabCreateAt?: number;
  /** Simule un quota storage.local saturé. */
  storageQuotaBytes?: number;
  /** Désactive tabGroups (API absente). */
  withoutTabGroups?: boolean;
};

export class FakeChrome {
  windows: FakeWindow[] = [];
  tabs: FakeTab[] = [];
  groups: FakeGroup[] = [];
  storageData: Record<string, unknown> = {};
  messageListeners: MessageListener[] = [];
  startupListeners: Array<() => void> = [];
  installedListeners: Array<() => void> = [];

  private nextWindowId = 1;
  private nextTabId = 1;
  private nextGroupId = 1;
  private windowCreateCount = 0;
  private tabCreateCount = 0;

  constructor(private options: FakeChromeOptions = {}) {}

  /**
   * Achemine un message vers les listeners enregistrés exactement comme le fait
   * Chromium : le premier listener qui renvoie `true` garde le canal ouvert pour
   * une réponse asynchrone.
   */
  deliverMessage(message: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.messageListeners.length === 0) {
        reject(new Error('Aucun listener onMessage enregistré'));
        return;
      }
      let settled = false;
      const sendResponse = (response: unknown) => {
        if (settled) return;
        settled = true;
        resolve(response);
      };
      for (const listener of this.messageListeners) {
        const keepOpen = listener(message, { id: 'fake-extension-id' }, sendResponse);
        if (keepOpen === true) return;
      }
      if (!settled) resolve(undefined);
    });
  }

  /* ---------------- helpers de mise en scène ---------------- */

  seedWindow(
    partial: Partial<FakeWindow> = {},
    tabs: Array<Partial<FakeTab>> = [],
  ): { window: FakeWindow; tabs: FakeTab[] } {
    const win: FakeWindow = {
      id: this.nextWindowId++,
      type: 'normal',
      state: 'normal',
      focused: this.windows.length === 0,
      incognito: false,
      left: 0,
      top: 0,
      width: 1200,
      height: 800,
      ...partial,
    };
    this.windows.push(win);
    const created = tabs.map((t, i) => {
      const tab: FakeTab = {
        id: this.nextTabId++,
        windowId: win.id,
        index: i,
        url: `https://example.com/${i}`,
        title: `Tab ${i}`,
        pinned: false,
        active: i === 0,
        discarded: false,
        status: 'complete',
        groupId: -1,
        ...t,
      };
      this.tabs.push(tab);
      return tab;
    });
    return { window: win, tabs: created };
  }

  seedGroup(windowId: number, partial: Partial<FakeGroup> = {}): FakeGroup {
    const group: FakeGroup = {
      id: this.nextGroupId++,
      windowId,
      color: 'blue',
      collapsed: false,
      ...partial,
    };
    this.groups.push(group);
    return group;
  }

  private tabsOf(windowId: number): FakeTab[] {
    return this.tabs.filter((t) => t.windowId === windowId).sort((a, b) => a.index - b.index);
  }

  private reindex(windowId: number): void {
    this.tabsOf(windowId).forEach((t, i) => {
      t.index = i;
    });
  }

  private bytesInUse(): number {
    return new TextEncoder().encode(JSON.stringify(this.storageData)).length;
  }

  /* ---------------- construction de l'API ---------------- */

  build(): typeof chrome {
    const self = this;

    const storageLocal = {
      async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
        if (keys === undefined || keys === null) return { ...self.storageData };
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (k in self.storageData) out[k] = self.storageData[k];
        }
        return out;
      },
      async set(items: Record<string, unknown>): Promise<void> {
        const projected = { ...self.storageData, ...items };
        const size = new TextEncoder().encode(JSON.stringify(projected)).length;
        const quota = self.options.storageQuotaBytes;
        if (quota !== undefined && size > quota) {
          throw new Error('QUOTA_BYTES quota exceeded');
        }
        Object.assign(self.storageData, items);
      },
      async remove(keys: string | string[]): Promise<void> {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete self.storageData[k];
      },
      async clear(): Promise<void> {
        self.storageData = {};
      },
      async getBytesInUse(): Promise<number> {
        return self.bytesInUse();
      },
      QUOTA_BYTES: self.options.storageQuotaBytes ?? 10 * 1024 * 1024,
    };

    const windowsApi = {
      WINDOW_ID_NONE: -1,
      WINDOW_ID_CURRENT: -2,
      async getAll(info?: { populate?: boolean }): Promise<unknown[]> {
        return self.windows.map((w) => ({
          ...w,
          tabs: info?.populate ? self.tabsOf(w.id).map((t) => ({ ...t })) : undefined,
        }));
      },
      async getCurrent(info?: { populate?: boolean }): Promise<unknown> {
        const w = self.windows.find((x) => x.focused) ?? self.windows[0];
        if (!w) throw new Error('No window');
        return { ...w, tabs: info?.populate ? self.tabsOf(w.id).map((t) => ({ ...t })) : undefined };
      },
      async getLastFocused(info?: { populate?: boolean }): Promise<unknown> {
        return windowsApi.getCurrent(info);
      },
      async create(props: Record<string, unknown> = {}): Promise<unknown> {
        self.windowCreateCount += 1;
        if (self.options.failWindowCreateAt === self.windowCreateCount) {
          throw new Error('Failed to create window');
        }
        const hasBounds =
          props.left !== undefined ||
          props.top !== undefined ||
          props.width !== undefined ||
          props.height !== undefined;
        const state = (props.state as FakeWindow['state']) ?? 'normal';
        if (hasBounds && state !== 'normal') {
          throw new Error(
            'The "state" value must be "normal" when a window is created with bounds.',
          );
        }
        const win: FakeWindow = {
          id: self.nextWindowId++,
          type: (props.type as FakeWindow['type']) ?? 'normal',
          state,
          focused: props.focused === true,
          incognito: false,
          left: props.left as number | undefined,
          top: props.top as number | undefined,
          width: props.width as number | undefined,
          height: props.height as number | undefined,
        };
        self.windows.push(win);
        const urls = Array.isArray(props.url)
          ? (props.url as string[])
          : props.url
            ? [props.url as string]
            : ['about:blank'];
        const created = urls.map((url, i) => {
          const tab: FakeTab = {
            id: self.nextTabId++,
            windowId: win.id,
            index: i,
            url,
            title: url,
            pinned: false,
            active: i === 0,
            discarded: false,
            status: 'loading',
            groupId: -1,
          };
          self.tabs.push(tab);
          return { ...tab };
        });
        return { ...win, tabs: created };
      },
      async update(windowId: number, props: Record<string, unknown>): Promise<unknown> {
        const win = self.windows.find((w) => w.id === windowId);
        if (!win) throw new Error(`No window with id ${windowId}`);
        if (props.state !== undefined) win.state = props.state as FakeWindow['state'];
        if (props.focused !== undefined) {
          const focused = props.focused === true;
          if (focused) self.windows.forEach((w) => (w.focused = false));
          win.focused = focused;
        }
        return { ...win };
      },
      async remove(windowId: number): Promise<void> {
        self.windows = self.windows.filter((w) => w.id !== windowId);
        self.tabs = self.tabs.filter((t) => t.windowId !== windowId);
      },
    };

    const tabsApi = {
      async query(info: Record<string, unknown> = {}): Promise<unknown[]> {
        let result = [...self.tabs];
        if (typeof info.windowId === 'number') {
          result = result.filter((t) => t.windowId === info.windowId);
        }
        if (info.active !== undefined) result = result.filter((t) => t.active === info.active);
        if (info.currentWindow === true) {
          const current = self.windows.find((w) => w.focused) ?? self.windows[0];
          result = current ? result.filter((t) => t.windowId === current.id) : [];
        }
        return result.sort((a, b) => a.index - b.index).map((t) => ({ ...t }));
      },
      async get(tabId: number): Promise<unknown> {
        const tab = self.tabs.find((t) => t.id === tabId);
        if (!tab) throw new Error(`No tab with id ${tabId}`);
        return { ...tab };
      },
      async create(props: Record<string, unknown>): Promise<unknown> {
        self.tabCreateCount += 1;
        if (self.options.failTabCreateAt === self.tabCreateCount) {
          throw new Error('Failed to create tab');
        }
        const windowId =
          (props.windowId as number | undefined) ??
          (self.windows.find((w) => w.focused) ?? self.windows[0])?.id;
        if (windowId === undefined) throw new Error('No window available');
        const siblings = self.tabsOf(windowId);
        const index = typeof props.index === 'number' ? props.index : siblings.length;
        for (const t of siblings) {
          if (t.index >= index) t.index += 1;
        }
        const tab: FakeTab = {
          id: self.nextTabId++,
          windowId,
          index,
          url: (props.url as string) ?? 'about:blank',
          title: (props.url as string) ?? 'New Tab',
          pinned: props.pinned === true,
          active: props.active !== false,
          discarded: false,
          status: 'loading',
          groupId: -1,
        };
        if (tab.active) {
          for (const t of self.tabsOf(windowId)) t.active = false;
        }
        self.tabs.push(tab);
        self.reindex(windowId);
        return { ...tab };
      },
      async update(tabId: number, props: Record<string, unknown>): Promise<unknown> {
        const tab = self.tabs.find((t) => t.id === tabId);
        if (!tab) throw new Error(`No tab with id ${tabId}`);
        if (props.pinned !== undefined) {
          tab.pinned = props.pinned === true;
          self.reindex(tab.windowId);
        }
        if (props.active === true) {
          for (const t of self.tabsOf(tab.windowId)) t.active = false;
          tab.active = true;
          tab.discarded = false;
        }
        if (props.url !== undefined) tab.url = props.url as string;
        return { ...tab };
      },
      async remove(tabIds: number | number[]): Promise<void> {
        const list = Array.isArray(tabIds) ? tabIds : [tabIds];
        const windowIds = new Set(
          self.tabs.filter((t) => list.includes(t.id)).map((t) => t.windowId),
        );
        self.tabs = self.tabs.filter((t) => !list.includes(t.id));
        for (const wid of windowIds) self.reindex(wid);
      },
      async move(
        tabIds: number | number[],
        props: { index: number; windowId?: number },
      ): Promise<unknown> {
        const list = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const id of list) {
          const tab = self.tabs.find((t) => t.id === id);
          if (!tab) continue;
          if (props.windowId !== undefined) tab.windowId = props.windowId;
          tab.index = props.index;
          self.reindex(tab.windowId);
        }
        return list.map((id) => ({ ...self.tabs.find((t) => t.id === id)! }));
      },
      async discard(tabId: number): Promise<unknown> {
        const tab = self.tabs.find((t) => t.id === tabId);
        if (!tab) throw new Error(`No tab with id ${tabId}`);
        if (self.options.discardReturnsUndefined) return undefined;
        if (tab.active) return undefined; // l'onglet actif n'est jamais déchargé
        tab.discarded = true;
        tab.status = 'unloaded';
        return { ...tab };
      },
      async group(props: {
        tabIds: number | number[];
        groupId?: number;
        createProperties?: { windowId?: number };
      }): Promise<number> {
        const list = Array.isArray(props.tabIds) ? props.tabIds : [props.tabIds];
        let groupId = props.groupId;
        if (groupId === undefined) {
          const windowId =
            props.createProperties?.windowId ??
            self.tabs.find((t) => t.id === list[0])?.windowId ??
            self.windows[0]?.id ??
            1;
          groupId = self.seedGroup(windowId).id;
        }
        for (const id of list) {
          const tab = self.tabs.find((t) => t.id === id);
          if (tab) tab.groupId = groupId;
        }
        return groupId;
      },
    };

    const tabGroupsApi = {
      TAB_GROUP_ID_NONE: -1,
      async query(info: Record<string, unknown> = {}): Promise<unknown[]> {
        let result = [...self.groups];
        if (typeof info.windowId === 'number') {
          result = result.filter((g) => g.windowId === info.windowId);
        }
        return result.map((g) => ({ ...g }));
      },
      async get(groupId: number): Promise<unknown> {
        const group = self.groups.find((g) => g.id === groupId);
        if (!group) throw new Error(`No group with id ${groupId}`);
        return { ...group };
      },
      async update(groupId: number, props: Record<string, unknown>): Promise<unknown> {
        const group = self.groups.find((g) => g.id === groupId);
        if (!group) throw new Error(`No group with id ${groupId}`);
        if (props.title !== undefined) group.title = props.title as string;
        if (props.color !== undefined) group.color = props.color as string;
        if (props.collapsed !== undefined) group.collapsed = props.collapsed === true;
        return { ...group };
      },
    };

    const api = {
      storage: { local: storageLocal },
      windows: windowsApi,
      tabs: tabsApi,
      runtime: {
        lastError: undefined as { message: string } | undefined,
        id: 'fake-extension-id',
        getURL: (path: string) => `chrome-extension://fake-extension-id/${path}`,
        onMessage: {
          addListener: (fn: MessageListener) => {
            self.messageListeners.push(fn);
          },
          removeListener: (fn: MessageListener) => {
            self.messageListeners = self.messageListeners.filter((l) => l !== fn);
          },
        },
        onStartup: {
          addListener: (fn: () => void) => {
            self.startupListeners.push(fn);
          },
          removeListener: () => undefined,
        },
        onInstalled: {
          addListener: (fn: () => void) => {
            self.installedListeners.push(fn);
          },
          removeListener: () => undefined,
        },
        sendMessage: (message: unknown) => self.deliverMessage(message),
      },
      extension: {
        isAllowedFileSchemeAccess: async () => false,
      },
    } as Record<string, unknown>;

    if (!self.options.withoutTabGroups) {
      api.tabGroups = tabGroupsApi;
    }

    return api as unknown as typeof chrome;
  }

  /** Installe le faux `chrome` global et le renvoie. */
  install(): typeof chrome {
    const api = this.build();
    (globalThis as unknown as { chrome: typeof chrome }).chrome = api;
    return api;
  }
}

export function installFakeChrome(options: FakeChromeOptions = {}): FakeChrome {
  const fake = new FakeChrome(options);
  fake.install();
  return fake;
}
