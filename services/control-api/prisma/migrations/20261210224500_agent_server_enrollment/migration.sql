ALTER TABLE "node_enrollment_tokens" ADD COLUMN "agentServerId" TEXT;
CREATE INDEX "node_enrollment_tokens_agentServerId_idx" ON "node_enrollment_tokens"("agentServerId");
ALTER TABLE "node_enrollment_tokens" ADD CONSTRAINT "node_enrollment_tokens_agentServerId_fkey"
    FOREIGN KEY ("agentServerId") REFERENCES "agent_servers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
