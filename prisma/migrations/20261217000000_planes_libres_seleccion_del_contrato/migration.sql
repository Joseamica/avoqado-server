-- Planes libres C1 (r7 #10): «quién se queda» viaja en el contrato local que la usa, y se aplica una sola vez.
-- Aditiva: un default vacío y una columna nula no cambian ninguna fila de hoy.
ALTER TABLE "ContratoLocal" ADD COLUMN "keepStaffVenueIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "ContratoLocal" ADD COLUMN "seleccionUsadaEn" TIMESTAMP(3);
