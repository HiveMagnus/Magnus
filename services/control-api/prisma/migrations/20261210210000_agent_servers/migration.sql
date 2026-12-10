CREATE TABLE "agent_servers" (
    "id" TEXT NOT NULL,
    "directory" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "products" TEXT[] NOT NULL,
    "ca" TEXT,
    "linkProtocol" INTEGER,
    "confirmedAt" TIMESTAMP(3),
    CONSTRAINT "agent_servers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "agent_servers_directory_idx" ON "agent_servers"("directory");
ALTER TABLE "nodes" ADD COLUMN "agentServerId" TEXT;
CREATE INDEX "nodes_agentServerId_idx" ON "nodes"("agentServerId");
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_agentServerId_fkey"
    FOREIGN KEY ("agentServerId") REFERENCES "agent_servers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
