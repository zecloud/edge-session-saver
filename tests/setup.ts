import { beforeEach } from 'vitest';
import { setLoggingEnabled } from '@/core/errors';

beforeEach(() => {
  setLoggingEnabled(false);
  delete (globalThis as { chrome?: unknown }).chrome;
});
