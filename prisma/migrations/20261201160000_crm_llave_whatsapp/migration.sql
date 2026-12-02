-- «WhatsApp» (1-dic): quién lee los chats del WhatsApp de ventas. Null = nadie (como hoy, salvo el superadmin real).
ALTER TABLE "PlatformAccess" ADD COLUMN "whatsappScope" TEXT;

-- La columna sólo vive con «Ver negocios» en todos y con la fila activa. Lo cuida la base, no sólo el código: una versión
-- anterior del SERVIDOR (una reversión) no conoce la columna, y al bajarle «Ver» o dar de baja a la persona la dejaría
-- prendida para cuando vuelva esta versión (Codex 1a r3 #1). Con esto, quitarle «Ver en todos» o darla de baja es quitarle
-- «WhatsApp» para siempre: sólo vuelve si alguien que la tiene se la da otra vez.
CREATE OR REPLACE FUNCTION "platformAccessWhatsappSoloConVerTodos"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."whatsappScope" IS NOT NULL AND (NEW."verScope" IS DISTINCT FROM 'todos' OR NOT NEW."active") THEN
    NEW."whatsappScope" := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "PlatformAccess_whatsapp_solo_con_ver_todos" ON "PlatformAccess";
CREATE TRIGGER "PlatformAccess_whatsapp_solo_con_ver_todos"
  BEFORE INSERT OR UPDATE ON "PlatformAccess"
  FOR EACH ROW EXECUTE FUNCTION "platformAccessWhatsappSoloConVerTodos"();
