-- Reportes de fallas del MCP (hz:ef2024dc:D1): la IA del negocio los manda con el «sí» del usuario.
CREATE TABLE "mcp_feedback" (
    "id" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "orgId" TEXT,
    "venueId" TEXT,
    "clientId" TEXT,
    "toolName" TEXT,
    "errorRef" TEXT,
    "goal" TEXT NOT NULL,
    "expected" TEXT,
    "happened" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_feedback_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "mcp_feedback_createdAt_idx" ON "mcp_feedback"("createdAt");
CREATE INDEX "mcp_feedback_staffId_createdAt_idx" ON "mcp_feedback"("staffId", "createdAt");
