/** Contrat de messagerie popup/transfer <-> service worker. */

import type {
  ExportEnvelope,
  RestoreMode,
  RestoreOperation,
  RestoreReport,
  SessionRecord,
  SessionsIndexEntry,
} from '@/types';
import type { AppErrorCode } from '@/core/errors';

export type ImportStrategy = 'keep-both' | 'overwrite' | 'skip';

export type Request =
  | { type: 'session/saveAll'; name: string }
  | { type: 'session/saveCurrentWindow'; name: string }
  | { type: 'session/list' }
  | { type: 'session/get'; sessionId: string }
  | { type: 'session/rename'; sessionId: string; name: string }
  | { type: 'session/delete'; sessionId: string }
  | { type: 'restore/start'; sessionId: string; mode: RestoreMode; confirmed: boolean }
  | { type: 'restore/resume' }
  | { type: 'restore/abandon' }
  | { type: 'restore/status' }
  | { type: 'transfer/export' }
  | { type: 'transfer/import'; envelope: ExportEnvelope; strategy: ImportStrategy }
  | { type: 'storage/usage' };

export type ResponseData = {
  'session/saveAll': { session: SessionRecord };
  'session/saveCurrentWindow': { session: SessionRecord };
  'session/list': { entries: SessionsIndexEntry[] };
  'session/get': { session: SessionRecord };
  'session/rename': { entry: SessionsIndexEntry };
  'session/delete': { deleted: boolean };
  'restore/start': { report: RestoreReport } | { confirmationRequired: true };
  'restore/resume': { report: RestoreReport };
  'restore/abandon': { abandoned: boolean };
  'restore/status': { operation: RestoreOperation | null };
  'transfer/export': { envelope: ExportEnvelope };
  'transfer/import': { imported: number; skipped: number; overwritten: number };
  'storage/usage': { bytesInUse: number; quotaBytes: number; safeRemainingBytes: number };
};

export type RequestType = Request['type'];

export type Ok<T extends RequestType> = { ok: true; data: ResponseData[T] };
export type Err = { ok: false; error: { code: AppErrorCode; message: string; details?: unknown } };
export type Response<T extends RequestType> = Ok<T> | Err;

/** Envoi typé depuis un contexte UI. */
export async function sendRequest<T extends RequestType>(
  request: Extract<Request, { type: T }>,
): Promise<ResponseData[T]> {
  const response = (await chrome.runtime.sendMessage(request)) as Response<T> | undefined;
  if (!response) {
    throw new Error('Aucune réponse du service worker.');
  }
  if (!response.ok) {
    const error = new Error(response.error.message);
    (error as Error & { code?: string }).code = response.error.code;
    throw error;
  }
  return response.data;
}
