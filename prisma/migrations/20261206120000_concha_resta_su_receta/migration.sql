-- hz:ddfcd1d0:D4 «la concha con receta»: aditiva, con default; no reescribe filas (Postgres guarda el default en el catálogo).
ALTER TABLE "Product" ADD COLUMN "deductRecipeOnSale" BOOLEAN NOT NULL DEFAULT false;

-- Regla 2 del spec: la casilla sólo vive en un producto por pieza, con inventario y no por kilo. Cualquier escritor que lo deje de
-- ser (la ficha, el PATCH móvil, pasar a receta, el chatbot, el MCP, SQL a mano) la apaga aquí, en la misma fila: así no revive sin
-- validar al volver a pieza. Sólo apaga; prenderla la valida el servidor con el producto bloqueado.
CREATE OR REPLACE FUNCTION "Product_casilla_solo_pieza"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."deductRecipeOnSale"
     AND (NEW."inventoryMethod" IS DISTINCT FROM 'QUANTITY' OR NEW."soldByWeight" OR NOT NEW."trackInventory") THEN
    NEW."deductRecipeOnSale" := false;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "Product_casilla_solo_pieza"
BEFORE INSERT OR UPDATE OF "deductRecipeOnSale", "inventoryMethod", "soldByWeight", "trackInventory" ON "Product"
FOR EACH ROW EXECUTE FUNCTION "Product_casilla_solo_pieza"();
