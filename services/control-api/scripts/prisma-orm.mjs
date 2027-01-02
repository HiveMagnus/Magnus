// The ORM entry point omits the platform CLI's cloud build and packaging tools.
import { runOrmBin } from '@prisma/orm-toolchain/cli';

await runOrmBin();
