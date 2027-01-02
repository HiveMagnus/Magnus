import { defineConfig as ormConfig, postgres15, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from '@prisma/cli-engine';

export default definePrismaConfig({
  orm: ormConfig({
    contract: {
      path: './prisma/contract.prisma',
      requiredCapabilities: [...postgres15, ...postgresDriver],
    },
    output: 'src/db/contract',
    db: {
      connection: process.env['DATABASE_URL']!,
    },
  }),
});
