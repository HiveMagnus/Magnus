import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * A scheduler transfer binds the old owner's exact code to a signed epoch.
 * Even a successful upstream update can remove the checks on the old owner
 * and halt its successor. Only a coordinated transfer can change these files.
 */
export class HermesTransferHold extends Error {
  constructor() {
    super('Hermes core change held for scheduler ownership review. Verify transferred jobs and their signed source bindings before a coordinated update.');
  }
}

export async function assertHermesCoreMutable(home: string): Promise<void> {
  for (const path of [join(home, 'cron', 'ardent-transfer'), join(home, 'hermes-agent', 'cron', 'ardent_transfer_fence.py')]) {
    try {
      // Even an empty transfer directory or a broken marker link is a hold.
      await lstat(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new HermesTransferHold();
    }
    throw new HermesTransferHold();
  }
}
