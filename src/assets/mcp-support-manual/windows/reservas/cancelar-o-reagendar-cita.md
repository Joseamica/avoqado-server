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
sourceRef: 73dd321c273c87eee51568679098a5d808ae01dd
keywords:
  - cancelar cita
  - cancelé una cita que pagó depósito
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
  - no me sale cancelar la cita
  - no me sale reagendar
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

- *Reagendar* y *Cancelar* sólo salen antes de marcar la llegada del cliente, y si tienes el permiso (en una versión anterior a la 2.25.85 salen en gris). Si la cita ya cambió en otro aparato (otra recepción la canceló o ya marcó la llegada), el botón ya no sale. Si la llegada se marcó por error, toca *Deshacer llegada* (desde la versión 2.25.85) y vuelven a salir.
- Una cita cancelada no se puede volver a abrir.
- Si el cliente pagó en línea, aquí no se pregunta qué hacer con ese dinero. A tiempo, se le devuelve solo. Si es tarde según tus reglas, o la cita ya empezó, su depósito queda sin decidir: un gerente contesta «¿Qué hacemos con sus $…?» en el panel, en esa reservación. No le prometas el dinero antes.
- Si dice «… de anticipo y su cita ya empezó. Primero di qué pasó en la caja», no se canceló: contesta esa pregunta arriba de la cita, o cancélala en el panel.
- Si sale «Sin número de teléfono», el cliente no recibirá aviso por WhatsApp ni SMS.
- Si en *Editar* cambias cuántas personas son o el servicio y sale «Esta reserva ya tiene su cuenta…», no se guardó nada: esa cuenta seguiría cobrando lo de antes. Para sumar a alguien, crea otra cita para esa persona. Si es menos gente u otro servicio, la cita se queda como está y el cambio va en la cuenta que dice el aviso: si todavía no tiene ningún pago, corrígela ahí; si ya tiene uno, primero se devuelve ese pago (o la parte que toque).

## Sin internet

- Desde la versión 2.25.76, cancelar, reagendar (también arrastrando la cita en *Calendario*) y *Editar* necesitan internet: sin conexión sale «Sin conexión: para cancelar la reserva necesitas internet. Inténtalo cuando regrese.» (o «… para reagendar…»). La cita no cambia y no se guarda nada en la computadora: hazlo otra vez cuando vuelva el internet.
- Desde la versión 2.25.76, si abres *Editar* sin conexión sale «Sin conexión: para editar necesitas internet. Inténtalo cuando regrese.» con *Reintentar*, y *Guardar* sale apagado hasta que se lea la cita.
- Mientras espera la respuesta, el botón (*Reprogramar cita*, *Confirmar cancelación* o *Guardar*) dice «Guardando…» y los demás salen apagados. No se repite solo: aunque la app tenga que volver a mandarlo por dentro (por ejemplo, al renovar la sesión), Avoqado lo guarda una sola vez.
- Si la conexión falla justo en ese momento, sale «Sin conexión: no sabemos si se guardó. Revisa la reserva.» y la cita como está en ese momento. Cuando vuelva el internet, abre la cita y, si no cambió, toca el mismo botón otra vez: si el primero sí había llegado, no se aplica dos veces.
- Si al reagendar sale «La cita ya está cancelada.» o «La cita no quedó en ese horario: así está ahora.», alguien más la cambió mientras tanto (otra tablet o la computadora): revisa la cita como se ve ahora antes de volver a tocar algo.
- En *Editar*, si sale «Sin conexión: no sabemos si se guardó. Aquí ves la reserva como está guardada ahora.», el formulario ya muestra la cita como la tiene Avoqado: revisa si tu cambio quedó; si no, cámbialo otra vez y toca *Guardar* cuando regrese el internet.
- Si al arrastrar la cita en *Calendario* no se pudo guardar, la ventana para confirmar el cambio se queda abierta con el aviso, el canal y el mensaje que elegiste: toca *Reprogramar cita* otra vez cuando vuelva el internet. Si la cita ya cambió (por ejemplo, ya llegó), *Reprogramar cita* sale apagado.
- En una versión anterior a la 2.25.76, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en la computadora para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa la reserva y repítelo si hace falta.» (o «Pudo haber llegado al servidor: revisa la reserva antes de repetirla.»). Abre la cita en *Calendario*, hazlo otra vez sólo si no quedó, y descarta la fila.
