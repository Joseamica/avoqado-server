-- hz:b269897f:D8 · IVA de compra por insumo y por renglón. Reutiliza el enum "IvaTratamiento" (el de ventas); no toca Product.
-- Sin backfill: todo insumo existente queda en IVA_16 (la tasa que las órdenes ya usan) y todo renglón en NULL (modo cabecera).
ALTER TABLE "RawMaterial" ADD COLUMN "ivaCompra" "IvaTratamiento" NOT NULL DEFAULT 'IVA_16';
ALTER TABLE "PurchaseOrderItem" ADD COLUMN "ivaCompra" "IvaTratamiento";

-- En compras sólo existen tres tratamientos (los que ofrece ventas). Prisma no declara CHECKs: se conservan al regenerar.
ALTER TABLE "RawMaterial" ADD CONSTRAINT "RawMaterial_ivaCompra_ofrecido"
  CHECK ("ivaCompra" IN ('IVA_16','IVA_0','EXENTO'));
ALTER TABLE "PurchaseOrderItem" ADD CONSTRAINT "PurchaseOrderItem_ivaCompra_ofrecido"
  CHECK ("ivaCompra" IS NULL OR "ivaCompra" IN ('IVA_16','IVA_0','EXENTO'));
