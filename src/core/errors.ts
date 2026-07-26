/** Erreurs typées transverses. */

export type AppErrorCode =
  | 'STORAGE_QUOTA_EXCEEDED'
  | 'STORAGE_WRITE_FAILED'
  | 'STORAGE_READ_FAILED'
  | 'SESSION_NOT_FOUND'
  | 'INVALID_IMPORT'
  | 'SCHEMA_VERSION_UNSUPPORTED'
  | 'OPERATION_IN_PROGRESS'
  | 'NO_OPERATION_TO_RESUME'
  | 'WINDOW_CREATE_FAILED'
  | 'TAB_CREATE_FAILED'
  | 'NOTHING_TO_RESTORE'
  | 'CONFIRMATION_REQUIRED'
  | 'UNKNOWN';

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly details?: unknown;

  constructor(code: AppErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }

  toJSON(): { code: AppErrorCode; message: string; details?: unknown } {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function toAppError(err: unknown, fallbackCode: AppErrorCode = 'UNKNOWN'): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof Error) return new AppError(fallbackCode, err.message);
  return new AppError(fallbackCode, String(err));
}

/** Logger léger, désactivable (aucun bruit en test). */
let loggingEnabled = true;

export function setLoggingEnabled(enabled: boolean): void {
  loggingEnabled = enabled;
}

export const logger = {
  info(...args: unknown[]): void {
    if (loggingEnabled) console.warn('[ess]', ...args);
  },
  error(...args: unknown[]): void {
    if (loggingEnabled) console.error('[ess]', ...args);
  },
};
