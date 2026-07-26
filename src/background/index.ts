/**
 * Service worker MV3 — routeur de messages.
 *
 * STATELESS par conception : Chromium termine ce worker après ~30 s d'inactivité
 * et peut couper une opération longue. Aucun état n'est conservé en mémoire entre
 * deux messages ; tout transite par chrome.storage.local.
 */

import { captureAllWindows, captureCurrentWindow } from '@/core/capture';
import { AppError, logger, toAppError } from '@/core/errors';
import type { Err, Ok, Request, RequestType, ResponseData } from '@/core/messages';
import {
  abandonRestore,
  getActiveOperation,
  resumeRestore,
  startRestore,
} from '@/core/restore';
import { buildExportEnvelope, importEnvelope } from '@/core/serialization';
import {
  deleteSession,
  getSession,
  getUsage,
  listSessions,
  reconcileIndex,
  renameSession,
  saveSession,
} from '@/core/storage';

type Handler<T extends RequestType> = (
  request: Extract<Request, { type: T }>,
) => Promise<ResponseData[T]>;

const handlers: { [T in RequestType]: Handler<T> } = {
  'session/saveAll': async (request) => {
    const session = await captureAllWindows(request.name);
    await saveSession(session);
    return { session };
  },

  'session/saveCurrentWindow': async (request) => {
    const session = await captureCurrentWindow(request.name);
    await saveSession(session);
    return { session };
  },

  'session/list': async () => ({ entries: await listSessions() }),

  'session/get': async (request) => ({ session: await getSession(request.sessionId) }),

  'session/rename': async (request) => ({
    entry: await renameSession(request.sessionId, request.name),
  }),

  'session/delete': async (request) => ({ deleted: await deleteSession(request.sessionId) }),

  'restore/start': async (request) => {
    try {
      const report = await startRestore(request.sessionId, request.mode, request.confirmed);
      return { report };
    } catch (err) {
      // La confirmation n'est pas une erreur : c'est une réponse métier que l'UI
      // transforme en dialogue, puis rejoue avec `confirmed: true`.
      if (err instanceof AppError && err.code === 'CONFIRMATION_REQUIRED') {
        return { confirmationRequired: true };
      }
      throw err;
    }
  },

  'restore/resume': async () => ({ report: await resumeRestore() }),

  'restore/abandon': async () => ({ abandoned: await abandonRestore() }),

  'restore/status': async () => ({ operation: await getActiveOperation() }),

  'transfer/export': async () => ({ envelope: await buildExportEnvelope() }),

  'transfer/import': async (request) => importEnvelope(request.envelope, request.strategy),

  'storage/usage': async () => getUsage(),
};

function isRequest(value: unknown): value is Request {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string' &&
    (value as { type: string }).type in handlers
  );
}

async function dispatch(request: Request): Promise<Ok<RequestType> | Err> {
  try {
    const handler = handlers[request.type] as Handler<RequestType>;
    const data = await handler(request as never);
    return { ok: true, data } as Ok<RequestType>;
  } catch (err) {
    const appError = toAppError(err);
    logger.error(`échec de ${request.type}`, appError);
    return { ok: false, error: appError.toJSON() };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isRequest(message)) {
    sendResponse({
      ok: false,
      error: { code: 'UNKNOWN', message: `Message non reconnu : ${JSON.stringify(message)}` },
    } satisfies Err);
    return false;
  }

  // `true` maintient le canal ouvert pour une réponse asynchrone. Si le worker est
  // terminé avant la réponse, l'UI relit simplement l'état persisté.
  void dispatch(message).then(sendResponse);
  return true;
});

/**
 * Au démarrage du navigateur : l'index n'est qu'un cache, on le réconcilie ; et une
 * opération de restauration laissée `running` par une suspension est reclassée
 * `interrupted` afin que l'UI puisse proposer une reprise (il n'y a pas de reprise
 * automatique au MVP, faute d'alarms).
 */
async function onWake(reason: string): Promise<void> {
  try {
    const result = await reconcileIndex();
    if (result.rebuilt) {
      logger.info(`[${reason}] index reconstruit`, result);
    }
    const operation = await getActiveOperation();
    if (operation?.status === 'interrupted') {
      logger.info(`[${reason}] restauration interrompue détectée`, operation.opId);
    }
  } catch (err) {
    logger.error(`[${reason}] réveil incomplet`, toAppError(err));
  }
}

chrome.runtime.onStartup.addListener(() => void onWake('onStartup'));
chrome.runtime.onInstalled.addListener(() => void onWake('onInstalled'));
