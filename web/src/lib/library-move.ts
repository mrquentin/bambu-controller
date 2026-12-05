import type { LibraryMoveManyResult, LibraryMoveProgress } from '../../../shared/api.ts';
import { api } from './api';

const POLL_MS = 700;

/**
 * Move printer files to the library in one request (one printer connection
 * for the whole batch), reporting its progress while it runs.
 */
export async function moveToLibrary(
  printerId: number,
  paths: string[],
  onProgress: (progress: LibraryMoveProgress) => void,
): Promise<LibraryMoveManyResult> {
  let running = true;
  const request = api<LibraryMoveManyResult>(`/api/printers/${printerId}/files/move`, { body: { paths } }).finally(() => {
    running = false;
  });
  const poll = (async () => {
    while (running) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (!running) break;
      try {
        const progress = await api<LibraryMoveProgress>(`/api/printers/${printerId}/files/move/progress`);
        // total 0: not started yet (waiting for the printer's connection), or already over.
        if (running && progress.total) onProgress(progress);
      } catch {
        // Progress is a nicety: the move's own answer says what happened.
      }
    }
  })();
  try {
    return await request;
  } finally {
    await poll;
  }
}
