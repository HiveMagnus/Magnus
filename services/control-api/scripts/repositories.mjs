// Derive the server's row and relation types from the emitted Prisma 8 contract.
// Only application naming and write policies live outside the storage contract.
import { readFileSync, writeFileSync } from 'node:fs';
import policies from './repositories.json' with { type: 'json' };

const directory = new URL('../src/db/contract/', import.meta.url);
const contract = JSON.parse(readFileSync(new URL('contract.json', directory)));
const { table, native_enum: enums } = contract.storage.namespaces.public.entries;
const models = contract.domain.namespaces.public.models;
const names = new Map(Object.entries(policies).map(([key, { table }]) => [contract.roots[table].model, key]));
if (names.size !== Object.keys(models).length) throw Error('Missing Magnus repository policy');
const types = {
  'pg/text': 'string', 'pg/varchar': 'string', 'pg/int4': 'number', 'pg/float8': 'number',
  'pg/bool': 'boolean', 'pg/int8': 'bigint', 'pg/jsonb': 'unknown', 'pg/timestamp': 'Date', 'pg/timestamptz': 'Date',
};
const relations = {}, rows = [], required = [];
for (const [model, key] of names) {
  const policy = policies[key];
  const { columns } = table[policy.table];
  const fields = [], inputs = [];
  for (const [name, column] of Object.entries(columns)) {
    const type = column.valueSet ? enums[column.valueSet.entityName].members.map(v => JSON.stringify(v)).join(' | ') : types[column.dataType];
    if (!type) throw Error('Unknown column type ' + column.dataType);
    fields.push(name + ': ' + type + (column.many ? '[]' : '') + (column.nullable ? ' | null' : ''));
    if (!column.nullable && !column.default && !column.many && name !== policy.generate && name !== policy.touch) inputs.push(JSON.stringify(name));
  }
  required.push(key + ': ' + (inputs.join(' | ') || 'never'));
  rows.push(key + ': { ' + fields.join('; ') + ' }');
  relations[key] = {};
  for (const [field, relation] of Object.entries(models[model].relations)) {
    const alias = policy.rename?.[field] ?? field;
    const target = names.get(relation.to.model);
    if (!target || relation.on.localFields.length !== 1 || Object.hasOwn(relations[key], alias)) throw Error('Unsupported relation ' + field);
    relations[key][alias] = { target, local: relation.on.localFields[0], foreign: relation.on.targetFields[0],
      many: relation.cardinality === '1:N', optional: !!relation.nullable };
  }
}
writeFileSync(new URL('models.ts', directory), [
  'export interface Rows {\n' + rows.join('\n') + '\n}',
  'export interface RequiredFields {\n' + required.join('\n') + '\n}',
  'export const policies = ' + JSON.stringify(policies) + ' as const;',
  'export const relations = ' + JSON.stringify(relations) + ' as const;',
].join('\n'));
