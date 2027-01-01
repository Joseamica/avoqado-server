-- Descuento de un grupo de clientes (hz:2eb4740a:D14): lo que recuerda cada producto de una cuenta, para decidir otra vez su descuento si
-- cambia el cliente. No reescribe la tabla: el valor por omisión es constante. El servidor anterior sigue escribiendo sin nombrarlas.
ALTER TABLE "OrderItem" ADD COLUMN "automaticosQuitados" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "agregadoEn" TIMESTAMP(3);
