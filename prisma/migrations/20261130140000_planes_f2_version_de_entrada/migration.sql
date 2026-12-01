-- Planes editables F2 (Task 9): con qué versión de la oferta entró la suscripción de Stripe de cada fila de plan.
--
-- Columna nueva y opcional, sin valor por default: las filas de hoy quedan en NULL, que equivale a la v1 (y a la v2, que no trae
-- listas de funciones). La llena el ligado de la fila con cada aviso de Stripe; `scripts/planes/rellenar-version-de-entrada.ts`
-- repara las que ya existen desde la metadata de su suscripción. Agregar una columna NULL sin default no reescribe la tabla.
ALTER TABLE "VenueFeature" ADD COLUMN "planOfferVersionNumber" INTEGER;
