-- hz:e0fc2249:D3: marca durable «falta revisar el equipo» tras apagarse un plan clásico sin Stripe.
ALTER TABLE "Venue" ADD COLUMN "revisarEquipoDesde" TIMESTAMP(3);

CREATE INDEX "Venue_revisarEquipoDesde_id_idx" ON "Venue"("revisarEquipoDesde", "id");
