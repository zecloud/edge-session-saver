import { describe, it, expect } from 'vitest';
import { ALLOWED_PROTOCOLS, isFileSchemeAllowed, isRestorableUrl, pickCaptureUrl } from '@/core/urls';
import { installFakeChrome } from './fake-chrome';

describe('ALLOWED_PROTOCOLS', () => {
  it('contient uniquement http et https par défaut', () => {
    expect(ALLOWED_PROTOCOLS).toEqual(['http:', 'https:']);
  });
});

describe('isRestorableUrl', () => {
  it('autorise http et https', () => {
    expect(isRestorableUrl('http://example.com')).toBe(true);
    expect(isRestorableUrl('https://example.com/path?x=1')).toBe(true);
  });

  it('refuse file: par défaut', () => {
    expect(isRestorableUrl('file:///C:/foo.txt')).toBe(false);
  });

  it('autorise file: seulement avec allowFileScheme: true', () => {
    expect(isRestorableUrl('file:///C:/foo.txt', { allowFileScheme: true })).toBe(true);
    expect(isRestorableUrl('file:///C:/foo.txt', { allowFileScheme: false })).toBe(false);
  });

  it.each([
    'edge://settings',
    'chrome://extensions',
    'devtools://devtools/bundled/inspector.html',
    'about:blank',
    'about:config',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'blob:https://example.com/uuid',
    'chrome-extension://abc/page.html',
    'edge-extension://abc/page.html',
    'view-source:https://example.com',
    'ftp://example.com/file',
    'ws://example.com',
    'wss://example.com',
  ])('refuse le schéma non autorisé %s', (url) => {
    expect(isRestorableUrl(url)).toBe(false);
  });

  it('refuse la chaîne vide et les espaces', () => {
    expect(isRestorableUrl('')).toBe(false);
    expect(isRestorableUrl('   ')).toBe(false);
  });

  it('refuse une URL invalide non parsable', () => {
    expect(isRestorableUrl('not a valid url')).toBe(false);
    expect(isRestorableUrl('::::')).toBe(false);
  });
});

describe('isFileSchemeAllowed', () => {
  it('retourne false si chrome.extension est absent', async () => {
    expect(await isFileSchemeAllowed()).toBe(false);
  });

  it('délègue à chrome.extension.isAllowedFileSchemeAccess()', async () => {
    installFakeChrome();
    // Le fake renvoie toujours false.
    expect(await isFileSchemeAllowed()).toBe(false);
  });

  it('se dégrade en false si isAllowedFileSchemeAccess rejette', async () => {
    installFakeChrome();
    (globalThis as unknown as { chrome: typeof chrome }).chrome.extension.isAllowedFileSchemeAccess =
      async () => {
        throw new Error('boom');
      };
    expect(await isFileSchemeAllowed()).toBe(false);
  });
});

describe('pickCaptureUrl', () => {
  it('préfère pendingUrl à url', () => {
    expect(pickCaptureUrl({ url: 'https://a.com', pendingUrl: 'https://b.com' })).toBe(
      'https://b.com',
    );
  });

  it("utilise url si pendingUrl est absent", () => {
    expect(pickCaptureUrl({ url: 'https://a.com' })).toBe('https://a.com');
  });

  it('renvoie une chaîne vide si les deux sont absents', () => {
    expect(pickCaptureUrl({})).toBe('');
  });
});
