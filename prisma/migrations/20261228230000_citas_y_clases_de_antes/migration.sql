-- hz:0e9fdf20:D8 y D4 · Lo que el SERVIDOR anterior no anotaba en las reservas de antes. Sólo datos; se puede volver a correr.

-- D8. A las citas que les cambiaron el servicio no les quedó cuándo, y al llegar se les cobraría lo que el servicio NUEVO costaba el día en
-- que reservaron el otro. La bitácora dice que se editó, no qué: cuenta la última edición, cuando seguro ya tenía el servicio de hoy. Si sólo
-- le editaron otra cosa, paga el precio de ese día. Quien conserva lo que aceptó en línea (`cobroAceptado`, que se borraba al cambiarle el
-- servicio) sigue con el que reservó. Una clase no cambia de servicio.
UPDATE "Reservation" r
   SET "servicesChangedAt" = e.ultima
  FROM (SELECT "entityId" AS id, "venueId", max("createdAt") AS ultima
          FROM "ActivityLog"
         WHERE entity = 'Reservation' AND action = 'RESERVATION_UPDATED'
         GROUP BY "entityId", "venueId") e
 WHERE r.id = e.id
   AND r."venueId" = e."venueId"
   AND r."classSessionId" IS NULL
   AND r."servicesChangedAt" IS NULL
   AND r."cobroAceptado" IS NULL;

-- D4. Una clase que se cobra en línea siempre se cobró completa, pero no quedó escrito, y se leería como un depósito sin decidir. La de «paga
-- en el estudio» no trae `depositStatus`; el anticipo que pide el personal trae `depositRequestedAt`. La que editaron se queda sin anotar
-- (pudo sumar personas que no han pagado): a ésa se le pregunta al personal.
UPDATE "Reservation" r
   SET "cobroAceptado" = jsonb_build_object('v', 1, 'total', r."depositAmount"::text, 'hoy', r."depositAmount"::text,
                                            'enLaCita', '0.00', 'precioVariable', false)
 WHERE r."classSessionId" IS NOT NULL
   AND r."depositStatus" IS NOT NULL
   AND r."depositAmount" IS NOT NULL
   AND r."depositRequestedAt" IS NULL
   AND r."cobroAceptado" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "ActivityLog" a
                    WHERE a.entity = 'Reservation' AND a."entityId" = r.id AND a.action = 'RESERVATION_UPDATED');
