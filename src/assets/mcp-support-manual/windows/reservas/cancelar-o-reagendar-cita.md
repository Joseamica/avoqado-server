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
sourceRef: da84a4f7d7a857ce4390d8402c2c1f62ce92a147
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
  - no me deja cambiar el número de personas de la cita
  - esta reserva ya tiene su cuenta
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
- Si en *Editar* cambias cuántas personas son o el servicio y sale «Esta reserva ya tiene su cuenta…» o «Esta reserva ya se cobró en la cuenta…», no se guardó nada: la cuenta seguiría cobrando lo de antes. Para sumar a alguien, crea otra cita para esa persona. Si la cuenta sigue sin cobrar y de todos modos hay que cambiar la cita, cancela esa cuenta, vuelve a *Editar* y, al marcar la llegada, se abre otra cuenta con lo nuevo. Si ya se cobró y hay que quitar a alguien, reembolsa su parte en esa cuenta.

## Sin internet

- Desde la versión 2.25.76, cancelar, reagendar (también arrastrando la cita en *Calendario*) y *Editar* necesitan internet: sin conexión sale «Sin conexión: para cancelar la reserva necesitas internet. Inténtalo cuando regrese.» (o «… para reagendar…»). La cita no cambia y no se guarda nada en la computadora: hazlo otra vez cuando vuelva el internet.
- Desde la versión 2.25.76, si abres *Editar* sin conexión sale «Sin conexión: para editar necesitas internet. Inténtalo cuando regrese.» con *Reintentar*, y *Guardar* sale apagado hasta que se lea la cita.
- Mientras espera la respuesta, el botón (*Reprogramar cita*, *Confirmar cancelación* o *Guardar*) dice «Guardando…» y los demás salen apagados. No se repite solo: aunque la app tenga que volver a mandarlo por dentro (por ejemplo, al renovar la sesión), Avoqado lo guarda una sola vez.
- Si la conexión falla justo en ese momento, sale «Sin conexión: no sabemos si se guardó. Revisa la reserva.» y la cita como está en ese momento. Cuando vuelva el internet, abre la cita y, si no cambió, toca el mismo botón otra vez: si el primero sí había llegado, no se aplica dos veces.
- Si al reagendar sale «La cita ya está cancelada.» o «La cita no quedó en ese horario: así está ahora.», alguien más la cambió mientras tanto (otra tablet o la computadora): revisa la cita como se ve ahora antes de volver a tocar algo.
- En *Editar*, si sale «Sin conexión: no sabemos si se guardó. Aquí ves la reserva como está guardada ahora.», el formulario ya muestra la cita como la tiene Avoqado: revisa si tu cambio quedó; si no, cámbialo otra vez y toca *Guardar* cuando regrese el internet.
- Si al arrastrar la cita en *Calendario* no se pudo guardar, la ventana para confirmar el cambio se queda abierta con el aviso, el canal y el mensaje que elegiste: toca *Reprogramar cita* otra vez cuando vuelva el internet. Si la cita ya cambió (por ejemplo, ya llegó), *Reprogramar cita* sale apagado.
- En una versión anterior a la 2.25.76, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en el computadora para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa la reserva y repítelo si hace falta.» (o «Pudo haber llegado al servidor: revisa la reserva antes de repetirla.»). Abre la cita en *Calendario*, hazlo otra vez sólo si no quedó, y descarta la fila.
