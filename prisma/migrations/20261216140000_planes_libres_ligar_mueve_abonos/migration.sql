-- Planes libres C5: al ligar un aviso sin instrucción a su intento (R16, r13 #4), sus abonos SIN_APLICAR pasan a ese intento, donde
-- «No llegó» y «Confirmar» los ven (C6). La regla de C2 («el aviso donde se registró no se reemplaza») se queda, con UNA excepción:
-- hacia el intento al que ese aviso quedó LIGADO, en el mismo negocio. Sólo cambia ese bloque; el resto de la función es la de C2.
CREATE OR REPLACE FUNCTION deposito_recibido_inmutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: un depósito no se borra (%)', OLD.id;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW."registradoPorId" IS DISTINCT FROM OLD."registradoPorId"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: su identidad no cambia (%)', OLD.id;
  END IF;
  IF NEW.revision <= OLD.revision THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: cada cambio sube la revisión (%)', OLD.id;
  END IF;

  IF OLD.destino = 'SIN_APLICAR' AND NEW.destino = 'SIN_APLICAR' THEN
    -- Sin destino: sus datos y su negocio se corrigen; dónde se registró sólo se llena si estaba vacío, o se suelta al cambiar de negocio.
    IF NEW."registradoEnIntentoId" IS DISTINCT FROM OLD."registradoEnIntentoId"
       AND NOT (OLD."registradoEnIntentoId" IS NULL OR (NEW."registradoEnIntentoId" IS NULL AND NEW."venueId" IS DISTINCT FROM OLD."venueId")
            -- C5: al ligar, hacia el intento al que el aviso quedó LIGADO (mismo negocio, en la misma transacción).
            OR (NEW."registradoEnIntentoId" IS NOT NULL AND NEW."venueId" IS NOT DISTINCT FROM OLD."venueId" AND EXISTS (
                 SELECT 1 FROM "IntentoDePago" i
                 WHERE i.id = OLD."registradoEnIntentoId" AND i.estado = 'LIGADO' AND i."ligadoAId" = NEW."registradoEnIntentoId"
                   AND i."venueId" = OLD."venueId"))) THEN
      RAISE EXCEPTION 'DEPOSITO_INMUTABLE: el aviso donde se registró no se reemplaza (%)', OLD.id;
    END IF;
    IF NEW."registradoEnPedidoId" IS DISTINCT FROM OLD."registradoEnPedidoId"
       AND NOT (OLD."registradoEnPedidoId" IS NULL OR (NEW."registradoEnPedidoId" IS NULL AND NEW."venueId" IS DISTINCT FROM OLD."venueId")) THEN
      RAISE EXCEPTION 'DEPOSITO_INMUTABLE: el pedido donde se registró no se reemplaza (%)', OLD.id;
    END IF;
    IF NEW."devolucionTomadaPor" IS NOT NULL OR NEW.motivo IS NOT NULL OR NEW."motivoDiferencia" IS NOT NULL
       OR NEW."aplicadoPorId" IS NOT NULL THEN
      RAISE EXCEPTION 'DEPOSITO_INMUTABLE: un abono sin destino no se toma ni se aplica (%)', OLD.id;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.destino = 'SIN_APLICAR' THEN
    -- Recibe su destino, una sola vez, sin cambiar de negocio ni sus datos.
    IF NEW."venueId" IS DISTINCT FROM OLD."venueId" OR NEW."bancoEmisor" IS DISTINCT FROM OLD."bancoEmisor"
       OR NEW."fechaOperacion" IS DISTINCT FROM OLD."fechaOperacion" OR NEW.clave IS DISTINCT FROM OLD.clave
       OR NEW."montoCents" IS DISTINCT FROM OLD."montoCents"
       OR NEW."registradoEnIntentoId" IS DISTINCT FROM OLD."registradoEnIntentoId"
       OR NEW."registradoEnPedidoId" IS DISTINCT FROM OLD."registradoEnPedidoId"
       OR NEW."devueltoCents" <> OLD."devueltoCents" OR NEW."explicadoCents" <> OLD."explicadoCents" THEN
      RAISE EXCEPTION 'DEPOSITO_INMUTABLE: al recibir destino sólo cambia su destino (%)', OLD.id;
    END IF;
    RETURN NEW;
  END IF;

  -- Con destino: llave, monto, negocio, destino y referencias fijos; sólo se resuelve lo pendiente.
  IF NEW.destino IS DISTINCT FROM OLD.destino OR NEW."venueId" IS DISTINCT FROM OLD."venueId"
     OR NEW."bancoEmisor" IS DISTINCT FROM OLD."bancoEmisor" OR NEW."fechaOperacion" IS DISTINCT FROM OLD."fechaOperacion"
     OR NEW.clave IS DISTINCT FROM OLD.clave OR NEW."montoCents" IS DISTINCT FROM OLD."montoCents"
     OR NEW."intentoId" IS DISTINCT FROM OLD."intentoId" OR NEW."terminalOrderId" IS DISTINCT FROM OLD."terminalOrderId"
     OR NEW."pedidoDeLaDevolucionId" IS DISTINCT FROM OLD."pedidoDeLaDevolucionId"
     OR NEW."registradoEnIntentoId" IS DISTINCT FROM OLD."registradoEnIntentoId"
     OR NEW."registradoEnPedidoId" IS DISTINCT FROM OLD."registradoEnPedidoId"
     OR NEW.motivo IS DISTINCT FROM OLD.motivo OR NEW."aplicadoEn" IS DISTINCT FROM OLD."aplicadoEn"
     OR NEW."aplicadoPorId" IS DISTINCT FROM OLD."aplicadoPorId" THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: un depósito con destino no cambia (%)', OLD.id;
  END IF;
  IF NEW."aplicadoCents" > OLD."aplicadoCents" OR NEW."devueltoCents" < OLD."devueltoCents"
     OR NEW."explicadoCents" < OLD."explicadoCents" THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: lo aplicado sólo baja y lo devuelto o explicado sólo sube (%)', OLD.id;
  END IF;
  IF NEW."motivoDiferencia" IS DISTINCT FROM OLD."motivoDiferencia" AND NEW."explicadoCents" = OLD."explicadoCents" THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: el motivo sólo cambia al explicar el sobrante (%)', OLD.id;
  END IF;
  IF OLD."devolucionTomadaPor" IS NOT NULL AND (NEW."devolucionTomadaPor" IS DISTINCT FROM OLD."devolucionTomadaPor"
     OR NEW."devolucionTomadaEn" IS DISTINCT FROM OLD."devolucionTomadaEn") THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: la devolución ya la tomó otra persona (%)', OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
