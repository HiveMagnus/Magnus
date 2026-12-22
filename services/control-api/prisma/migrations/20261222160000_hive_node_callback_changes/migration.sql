-- New table only. Preserve the review and rollback chain even when a node is retired.
CREATE TABLE "hive_node_callback_changes" (
    "sequence" BIGSERIAL PRIMARY KEY,
    "nodeId" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "plan" VARCHAR(64) NOT NULL UNIQUE,
    "previous" VARCHAR(64),
    "binding" VARCHAR(64) NOT NULL,
    "origin" TEXT NOT NULL,
    "fromPort" INTEGER NOT NULL,
    "toPort" INTEGER NOT NULL,
    "rollback" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "hive_node_callback_changes_nodeId_sequence_idx" ON "hive_node_callback_changes" ("nodeId","sequence");
