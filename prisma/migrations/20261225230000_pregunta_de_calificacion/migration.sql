-- La pregunta que el negocio le hace a su cliente al terminar de pagar. NULL = la de fábrica de cada pantalla.
ALTER TABLE "VenueSettings" ADD COLUMN "reviewQuestion" TEXT;
