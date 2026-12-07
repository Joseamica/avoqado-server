---
title: Cancelar o reagendar una cita en el POS Android
description: Cambia la fecha y hora de una cita o cancélala desde el Calendario del POS Android.
product: android
category: reservas
task: cancelar-o-reagendar-cita
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: b3d0fe4c33bdd8d543f4a2f337b198ba0219dff3
keywords:
  - cancelar cita
  - reagendar cita
  - cambiar la hora de la cita
  - reprogramar
  - mover cita
  - editar cita
---

## Antes de empezar

*Calendario* sólo sale cuando en este aparato se activaron las reservas (en *Más*, *Reservaciones* y luego *Activar reservas*) y el plan las incluye.

## Pasos

1. En *Calendario*, toca la cita.
2. Para cambiarla (necesitas el permiso de editar reservaciones), toca *Reagendar*, elige la *Fecha*, el *Inicio* y el *Fin*, y toca *Continuar*.
3. Elige el *Tipo de notificación* para avisarle al cliente (puedes escribir un *Mensaje de notificación*) y toca *Reprogramar cita*.
4. Para cancelarla (necesitas el permiso de cancelar reservaciones), toca *Cancelar*, escribe el *Motivo (opcional)* y toca *Confirmar cancelación*.

## Problemas frecuentes

- *Reagendar* sólo se prende antes de la llegada del cliente; *Cancelar*, hasta antes de completarla.
- Una cita cancelada no se puede volver a abrir.
- Si sale «Sin número de teléfono», el cliente no recibirá aviso por WhatsApp ni SMS.

## Sin internet

- Desde la versión 2.25.74, *Reagendar* necesita internet, porque sin conexión no se sabe si el nuevo horario sigue libre: sin conexión, arriba de *Reagendar reserva* sale «Sin conexión: para cambiar o crear una reserva necesitas internet. Llegadas, confirmar y cancelar sí funcionan sin conexión.» y *Continuar* sale apagado; si arrastras la cita en *Calendario*, sale ese mismo aviso abajo y no se mueve. Espera a que vuelva el internet.
- Si aparece «Sin conexión: se cancelará al volver el internet.» (o, en una versión anterior, «Sin conexión: se reagendará al volver el internet.»), el cambio quedó guardado en el aparato: la app la manda sola cuando vuelve el internet. Desde la versión 2.25.74 también cuando el aparato siguió conectado a su red y sólo volvió el internet (lo revisa cada 10 segundos); en una versión anterior, en ese caso puede quedarse esperando hasta que el aparato se vuelva a conectar a la red o se reinicie la app. Cuando vuelva el internet, revisa la cita en *Calendario*.
- Desde la versión 2.25.74, si el servidor todavía no acepta un cambio guardado (por ejemplo, está ocupado), la app lo vuelve a intentar sola, cada vez más espaciado (a los 30 segundos, al minuto, a los 2 y luego cada 5 minutos), y *Calendario* sigue diciendo «1 cambio por subir»: no lo repitas. Si en 24 horas no entra, pasa a *Operaciones por revisar* con «Lleva más de 24 horas sin poder subirse…»: revisa la cita y hazlo otra vez si hace falta.
- Desde la versión 2.25.74, *Editar* (cambiar personas, servicio, notas u otros datos de la cita) necesita internet: sin conexión, arriba sale «Sin conexión: para cambiar o crear una reserva necesitas internet. Llegadas, confirmar y cancelar sí funcionan sin conexión.» y *Guardar* sale apagado. Si la conexión se cae justo al tocar *Guardar*, sale «Sin confirmar»: lo que escribiste sigue ahí; toca *Guardar* otra vez cuando vuelva el internet (guardarlo dos veces no lo duplica). En una versión anterior, *Editar* sin internet sale «Guardado sin conexión» y el cambio se manda solo como los de arriba; el servidor todavía puede rechazarlo: revisa la cita en *Calendario*.
- Desde la versión 2.25.74, si al cancelar o reagendar con internet sale «Primero tiene que subir un cambio de esta reserva que se guardó sin conexión. Inténtalo otra vez en un momento.», esa cita tiene un cambio que se guardó en el aparato sin internet y todavía no se manda: no se hizo nada. Toca otra vez en un momento: la app manda primero ese cambio y después lo que tocaste.
