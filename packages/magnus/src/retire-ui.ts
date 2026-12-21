import type { Io } from './io.js';
import { acquireLock, Project } from './project.js';
import { requirePrivileges, UpgradeError } from './upgrade.js';

/** Detach the legacy component without deleting operator data or changing the serving release. */
export async function retireUi(io: Io, dir: string, options: { dryRun: boolean; yes: boolean }): Promise<number> {
  const initial = Project.load(dir);
  requirePrivileges(io, initial);
  const unlock = acquireLock(initial.path('run', 'upgrade.lock'), { command: 'magnus retire-ui' });
  try {
    const project = Project.load(dir);
    const state = project.state;
    if (state.inProgress) throw new UpgradeError('Finish the interrupted upgrade before retiring the dashboard.');
    if (!state.components.includes('server')) throw new UpgradeError('Missing server component.');
    if (!state.components.includes('ui')) {
      io.log('This project already manages only the server.');
      return 0;
    }
    const unit = state.units.ui;
    if (state.supervisor === 'systemd') {
      if (!unit || !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(unit) || unit === state.units.server) throw new UpgradeError('Invalid dashboard unit name.');
      const scope = state.scope === 'user' ? ['--user'] : [];
      const result = await io.run('systemctl', [...scope, 'show', '--property=ActiveState,UnitFileState,LoadState', unit + '.service'], { capture: true });
      if (result.code !== 0 || !/^ActiveState=inactive$/m.test(result.stdout) ||
          !/^(UnitFileState=(disabled|masked)|LoadState=not-found)$/m.test(result.stdout)) {
        throw new UpgradeError(`Stop and disable the dashboard first: systemctl ${scope.length ? '--user ' : ''}disable --now ${unit}.service`);
      }
    }
    io.log('Detach the dashboard from upgrades and rollbacks. Keep the server, prior versions, dashboard settings and data.');
    if (options.dryRun) return 0;
    if (!options.yes && !await io.confirm('Have you migrated browser access and stopped and disabled the old dashboard?')) {
      throw new UpgradeError('Dashboard retirement cancelled.');
    }
    state.components = ['server'];
    delete state.units.ui;
    // A legacy engine still reads the env path after detachment. Keep the operator’s path.
    delete state.ports.ui;
    project.save();
    io.log('Dashboard detached. Future upgrades manage the Control API only.');
    return 0;
  } finally { unlock(); }
}
