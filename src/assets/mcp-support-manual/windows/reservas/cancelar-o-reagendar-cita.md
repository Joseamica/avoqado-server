---
title: Cancelar o reagendar una cita en el POS Windows
description: Cambia la fecha y hora de una cita o cancélala desde el Calendario del POS Windows.
product: windows
category: reservas
task: cancelar-o-reagendar-cita
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 83525013ed077b4bf3c4437068a94f996d5aa6cf
keywords:
  - cancelar cita
  - reagendar cita
  - cambiar la hora de la cita
  - reprogramar
  - mover cita
  - editar cita
  - no puedo cancelar la cita sin internet
  - no me deja reagendar sin internet
  - no sabemos si se guardó
  - editar cita sin internet
  - guardando
  - no me deja cancelar una cita que ya llegó
---

## Antes de empezar

*Calendario* sólo sale cuando en esta computadora se activaron las reservas (en *Más*, *Reservaciones* y luego *Activar reservas*) y el plan las incluye.

## Pasos

1. En *Calendario*, toca la cita.
2. Para cambiarla (necesitas el permiso de editar reservaciones), toca *Reagendar*, elige la *Fecha*, el *Inicio* y el *Fin*, y toca *Continuar*.
3. Elige el *Tipo de notificación* para avisarle al cliente (puedes escribir un *Mensaje de notificación*) y toca *Reprogramar cita*.
4. Para cancelarla (necesitas el permiso de cancelar reservaciones), toca *Cancelar*, escribe el *Motivo (opcional)* y toca *Confirmar cancelación*.

## Problemas frecuentes

- *Reagendar* y *Cancelar* sólo se prenden antes de marcar la llegada del cliente. Si la cita ya cambió en otro aparato (otra recepción la canceló o ya marcó la llegada), el botón sale apagado.
- Una cita cancelada no se puede volver a abrir.
- Si sale «Sin número de teléfono», el cliente no recibirá aviso por WhatsApp ni SMS.

## Sin internet

- Desde la versión 2.25.75, cancelar, reagendar (también arrastrando la cita en *Calendario*) y *Editar* necesitan internet: sin conexión sale «Sin conexión: para cancelar la reserva necesitas internet. Inténtalo cuando regrese.» (o «… para reagendar…»). La cita no cambia y no se guarda nada en la computadora: hazlo otra vez cuando vuelva el internet.
- Desde la versión 2.25.75, si abres *Editar* sin conexión sale «Sin conexión: para editar necesitas internet. Inténtalo cuando regrese.» con *Reintentar*, y *Guardar* sale apagado hasta que se lea la cita.
- Mientras espera la respuesta, el botón (*Reprogramar cita*, *Confirmar cancelación* o *Guardar*) dice «Guardando…» y los demás salen apagados. Si la conexión falla justo en ese momento, la app lo vuelve a mandar sola durante unos segundos, sin repetirlo: aunque el primero sí hubiera llegado, la cita cambia una sola vez.
- Si sigue sin respuesta (unos 20 segundos), sale «Sin conexión: no sabemos si se guardó. Si hace falta, vuelve a tocarlo cuando regrese el internet: no se repite.» y la cita como está en ese momento. Cuando vuelva el internet, abre la cita y, si no cambió, toca el mismo botón otra vez: si el primero sí había llegado, no se aplica dos veces.
- Si al arrastrar la cita en *Calendario* no se pudo guardar, la ventana para confirmar el cambio se queda abierta con el aviso, el canal y el mensaje que elegiste: toca *Reprogramar cita* otra vez cuando vuelva el internet.
- En una versión anterior a la 2.25.75, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en el computadora para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa la reserva y repítelo si hace falta.» (o «Pudo haber llegado al servidor: revisa la reserva antes de repetirla.»). Abre la cita en *Calendario*, hazlo otra vez sólo si no quedó, y descarta la fila.
