-- hz:ddfcd1d0:D4 «la concha con receta»: aditiva, con default; no reescribe filas (Postgres guarda el default en el catálogo).
ALTER TABLE "Product" ADD COLUMN "deductRecipeOnSale" BOOLEAN NOT NULL DEFAULT false;
