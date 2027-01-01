-- Existing installers take a rollback backup and run the target server's
-- migrate command only for pending SQL. Reserve the contract namespace here
-- so adoption also runs when automatic startup migrations are disabled.
CREATE SCHEMA IF NOT EXISTS prisma;
