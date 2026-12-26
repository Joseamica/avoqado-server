-- hz:39ee10e9:D4: una confirmación del asistente (`/mcp`) se aplica una sola vez. Tabla nueva, vacía y sin llaves foráneas: no toca ninguna
-- existente. La restricción única de `tokenHash` es el candado; las filas viven 7 días (`mcp-retention.job.ts`).
CREATE TABLE "mcp_confirmation_receipts" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "changeHash" TEXT NOT NULL,
    "targetHash" TEXT,
    "outcome" TEXT,
    "response" BYTEA,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_confirmation_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_confirmation_receipts_tokenHash_key" ON "mcp_confirmation_receipts"("tokenHash");

-- CreateIndex
CREATE INDEX "mcp_confirmation_receipts_createdAt_idx" ON "mcp_confirmation_receipts"("createdAt");

-- CreateIndex
CREATE INDEX "mcp_confirmation_receipts_changeHash_createdAt_idx" ON "mcp_confirmation_receipts"("changeHash", "createdAt");
