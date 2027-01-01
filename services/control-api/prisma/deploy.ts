import { join } from 'node:path';
import { signContract } from '../src/db/sign.js';
import { deploy } from '../src/db/deploy.js';

const connection = process.env['MAGNUS_MIGRATE_DATABASE_URL']?.trim() || process.env['DATABASE_URL'];
if (!connection) throw new Error('DATABASE_URL is required');
const run = process.argv.includes('--sign-only') ? signContract : deploy;
await run(connection, join(import.meta.dirname, 'migrations'));
