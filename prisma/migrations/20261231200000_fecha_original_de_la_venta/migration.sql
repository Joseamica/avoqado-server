-- La primera fecha de una venta cuya fecha se reinició porque quien vendió la volvió a subir. Nula = nunca se reinició.
ALTER TABLE "SaleVerification" ADD COLUMN "originalCreatedAt" TIMESTAMP(3);
