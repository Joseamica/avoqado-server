-- Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
-- hz:cf2c4372:D4: `OrderDiscount.beneficiarioCustomerId` guarda el id de una ficha de cliente, así que lleva el mismo disparador que las
-- demás tablas (hz:95925cb6:D13, migración 20261218130000): si esa ficha se juntó con otra, se guarda la que quedó. Una fila sin
-- beneficiaria (toda cuenta que nunca se separó) no cambia.
CREATE TRIGGER "ficha_juntada_OrderDiscount" BEFORE INSERT OR UPDATE OF "beneficiarioCustomerId" ON "OrderDiscount"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('beneficiarioCustomerId');
