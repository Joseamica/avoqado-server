-- Área de reportes en la categoría (hz:5fad4f26:D1, 1-dic-2026).
--
-- Etiqueta opcional, sólo para reportes: junta varias categorías en un total («Panadería» = tres categorías), como la «Sales
-- category» de Toast y la «categoría de informes» de Square. No es la categoría padre: el menú, el POS y los cobros no la leen.
--
-- Columna nueva y opcional, sin valor por default ni relleno: las categorías de hoy quedan en NULL (= sin área) y el reporte
-- «Ventas por categoría» sale igual que antes. En PostgreSQL agregar una columna así no reescribe la tabla.
ALTER TABLE "MenuCategory" ADD COLUMN "reportArea" TEXT;
