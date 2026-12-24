-- En qué ocurrencia del proveedor reservó el socio (hz:a9278bba:D13). Sólo agrega: vacía en lo viejo, que siempre fue de la ligada; el servidor anterior no la lee.
ALTER TABLE "AggregatorBooking" ADD COLUMN IF NOT EXISTS "externalOccurrenceId" TEXT;
