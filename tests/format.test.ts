import { describe, expect, it } from 'vitest';
import {
  defaultSessionName,
  exportFileName,
  formatBytes,
  formatRelativeDate,
  formatSessionSummary,
} from '@/ui/format';

describe('formatRelativeDate', () => {
  const now = new Date('2026-07-26T16:00:00').getTime();

  it('retourne "à l\'instant" pour un écart de moins d\'une minute', () => {
    expect(formatRelativeDate(now - 10_000, now)).toBe("à l'instant");
    expect(formatRelativeDate(now, now)).toBe("à l'instant");
  });

  it('retourne des minutes entre 1 minute et 1 heure', () => {
    expect(formatRelativeDate(now - 60_000, now)).toBe('il y a 1 min');
    expect(formatRelativeDate(now - 5 * 60_000, now)).toBe('il y a 5 min');
    expect(formatRelativeDate(now - 59 * 60_000, now)).toBe('il y a 59 min');
  });

  it('retourne des heures entre 1 heure et 24 heures', () => {
    expect(formatRelativeDate(now - 60 * 60_000, now)).toBe('il y a 1 h');
    expect(formatRelativeDate(now - 3 * 60 * 60_000, now)).toBe('il y a 3 h');
    expect(formatRelativeDate(now - 23 * 60 * 60_000, now)).toBe('il y a 23 h');
  });

  it('retourne des jours entre 1 jour et 7 jours', () => {
    expect(formatRelativeDate(now - 24 * 60 * 60_000, now)).toBe('il y a 1 j');
    expect(formatRelativeDate(now - 2 * 24 * 60 * 60_000, now)).toBe('il y a 2 j');
    expect(formatRelativeDate(now - 6 * 24 * 60 * 60_000, now)).toBe('il y a 6 j');
  });

  it('retourne une date locale au-delà de 7 jours', () => {
    const timestamp = new Date('2026-07-01T10:00:00').getTime();
    const result = formatRelativeDate(timestamp, now);
    expect(result).toBe(new Date(timestamp).toLocaleDateString('fr-FR'));
    expect(result).not.toContain('il y a');
  });
});

describe('formatBytes', () => {
  it('formate les octets bruts en dessous de 1024', () => {
    expect(formatBytes(0)).toBe('0 o');
    expect(formatBytes(512)).toBe('512 o');
    expect(formatBytes(1023)).toBe('1023 o');
  });

  it('formate les kilo-octets avec une décimale et une virgule', () => {
    expect(formatBytes(1024)).toBe('1 Ko');
    expect(formatBytes(1536)).toBe('1,5 Ko');
    expect(formatBytes(1024 * 2)).toBe('2 Ko');
  });

  it('formate les méga-octets avec une décimale et une virgule', () => {
    expect(formatBytes(1024 * 1024)).toBe('1 Mo');
    expect(formatBytes(2.3 * 1024 * 1024)).toBe('2,3 Mo');
  });
});

describe('formatSessionSummary', () => {
  it('gère le pluriel standard avec des onglets ignorés', () => {
    expect(
      formatSessionSummary({ windowCount: 3, tabCount: 25, skippedTabCount: 2 }),
    ).toBe('3 fenêtres · 25 onglets (2 ignorés)');
  });

  it('gère le singulier "1 fenêtre · 1 onglet"', () => {
    expect(formatSessionSummary({ windowCount: 1, tabCount: 1, skippedTabCount: 0 })).toBe(
      '1 fenêtre · 1 onglet',
    );
  });

  it('omet la parenthèse quand skippedTabCount est 0', () => {
    const summary = formatSessionSummary({ windowCount: 2, tabCount: 10, skippedTabCount: 0 });
    expect(summary).toBe('2 fenêtres · 10 onglets');
    expect(summary).not.toContain('ignoré');
  });

  it('utilise le singulier "1 ignoré" quand il n\'y en a qu\'un', () => {
    expect(
      formatSessionSummary({ windowCount: 1, tabCount: 5, skippedTabCount: 1 }),
    ).toBe('1 fenêtre · 5 onglets (1 ignoré)');
  });
});

describe('defaultSessionName', () => {
  it('préfixe la date/heure locale par "Session "', () => {
    const date = new Date('2026-07-26T16:35:55');
    const result = defaultSessionName(date);
    expect(result.startsWith('Session ')).toBe(true);
    expect(result).toBe(`Session ${date.toLocaleString('fr-FR')}`);
  });
});

describe('exportFileName', () => {
  it('produit un nom de fichier au format attendu', () => {
    const date = new Date(2026, 6, 26, 16, 35, 55);
    const result = exportFileName(date);
    expect(result).toMatch(/^edge-session-saver-\d{4}-\d{2}-\d{2}-\d{4}\.json$/);
    expect(result).toBe('edge-session-saver-2026-07-26-1635.json');
  });

  it('remplit les nombres à un chiffre avec un zéro', () => {
    const date = new Date(2026, 0, 5, 3, 7, 0);
    const result = exportFileName(date);
    expect(result).toBe('edge-session-saver-2026-01-05-0307.json');
  });
});
