---
title: Confirmar, registrar la llegada o completar una cita en el POS Android
description: Abre una cita del Calendario y márcala como confirmada, llegada, completada o no presentada en el POS Android.
product: android
category: reservas
task: atender-una-cita
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 83525013ed077b4bf3c4437068a94f996d5aa6cf
keywords:
  - confirmar cita
  - check-in
  - registrar llegada
  - completar cita
  - no se presentó
  - no show
  - no me deja marcar llegada sin internet
  - no puedo confirmar la cita sin internet
  - no sabemos si se guardó
  - ya estaba así
  - check-in sin internet
  - guardando
  - no salió la comanda de la llegada
---

## Antes de empezar

*Calendario* sólo sale cuando en este aparato se activaron las reservas (en *Más*, *Reservaciones* y luego *Activar reservas*) y el plan las incluye.

## Pasos

1. En *Calendario*, toca la cita.
2. Si el cliente confirmó que viene, toca *Confirmar*.
3. Cuando llegue, toca *Check-in*.
4. Al terminar el servicio, toca *Completar*.
5. Si no llegó, toca *No se presentó*.

## Problemas frecuentes

- Cada botón se prende sólo en su momento: *Confirmar* en una cita pendiente, *Check-in* y *No se presentó* antes de la llegada, y *Completar* después del *Check-in*.
- Sin el permiso de editar reservaciones, los botones salen apagados.

## Sin internet

- Desde la versión 2.25.75, confirmar, registrar la llegada (*Check-in*), completar y marcar *No se presentó* necesitan internet: sin conexión sale, por ejemplo, «Sin conexión: para marcar la llegada necesitas internet. Inténtalo cuando regrese.» (o «… para confirmar la reserva…», «… para completar la reserva…», «… para marcar «No se presentó»…»). La cita no cambia y no se guarda nada en el aparato: hazlo otra vez cuando vuelva el internet.
- Mientras espera la respuesta, el botón dice «Guardando…» y los demás salen apagados. Si la conexión falla justo en ese momento, la app lo vuelve a mandar sola durante unos segundos, sin repetirlo: aunque el primero sí hubiera llegado, la cita cambia una sola vez y la comanda de la llegada sale una sola vez.
- Si sigue sin respuesta (unos 20 segundos), sale «Sin conexión: no sabemos si se guardó. Si hace falta, vuelve a tocarlo cuando regrese el internet: no se repite.» y la cita como está en ese momento. Cuando vuelva el internet, abre la cita y, si no cambió, toca el mismo botón otra vez: si el primero sí había llegado, no se aplica dos veces.
- Si al marcar la llegada sale «Ya estaba así: no se cambió nada.», alguien más (otra tablet, la computadora o el kiosco) ya la había marcado: no hace falta hacer nada y no sale otra comanda.
- En una versión anterior a la 2.25.75, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en el aparato para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa la reserva y repítelo si hace falta.» (o «Pudo haber llegado al servidor: revisa la reserva antes de repetirla.»). Abre la cita en *Calendario*, hazlo otra vez sólo si no quedó, y descarta la fila.
