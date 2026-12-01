-- Planes editables F2 (Task 8): una versión PUBLICADA de la oferta no cambia su definición ni su número.
--
-- El acceso de cada negocio lee el reparto de funciones de cada versión publicada (`repartosPublicados`): si alguien editara
-- una ya publicada, cambiaría en silencio lo que se vendió con ella. Mismo patrón que "HybridOfferPublication_immutable".
-- Los escritores legítimos siguen: el publicador toca la definición sólo mientras la versión está PREPARING, la publica
-- (PREPARING → PUBLISHED con su número) y la reemplaza (PUBLISHED → SUPERSEDED, sólo el estado).
CREATE FUNCTION "protectPlanOfferVersion"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" IN ('PUBLISHED', 'SUPERSEDED') AND
     (OLD."definition" IS DISTINCT FROM NEW."definition" OR OLD."number" IS DISTINCT FROM NEW."number") THEN
    RAISE EXCEPTION 'Published plan offer versions cannot change their definition or number';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PlanOfferVersion_immutable" BEFORE UPDATE ON "PlanOfferVersion"
  FOR EACH ROW EXECUTE FUNCTION "protectPlanOfferVersion"();
