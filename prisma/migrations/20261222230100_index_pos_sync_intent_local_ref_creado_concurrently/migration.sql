-- Recovery: inspect pg_index.indisvalid/indisready; if invalid, run a separate
-- DROP INDEX CONCURRENTLY for this exact name, then retry this migration.
CREATE INDEX CONCURRENTLY "PosSyncIntent_venueId_localRefCreado_idx" ON "PosSyncIntent"("venueId", "localRefCreado");
