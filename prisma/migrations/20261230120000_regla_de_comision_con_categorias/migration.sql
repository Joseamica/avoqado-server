-- hz:15ec4b14:D10: «sólo unas categorías» sin ninguna elegida se calcula como regla general y paga comisión de TODO. La API ya lo
-- rechaza al guardar; esto cierra lo que ella no ve: dos ediciones a la vez, copiar o reactivar una regla vieja.
-- NOT VALID: no revisa lo ya guardado (medido el 30-dic: ninguna regla así en producción), para no frenar una base de pruebas vieja.
ALTER TABLE "CommissionConfig" ADD CONSTRAINT "CommissionConfig_filtro_con_categorias"
  CHECK (NOT "filterByCategories" OR COALESCE(cardinality(array_remove("categoryIds", '')), 0) > 0) NOT VALID;
