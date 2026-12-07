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
sourceRef: b3d0fe4c33bdd8d543f4a2f337b198ba0219dff3
keywords:
  - cancelar cita
  - reagendar cita
  - cambiar la hora de la cita
  - reprogramar
  - mover cita
---

## Antes de empezar

*Calendario* sólo sale cuando en esta computadora se activaron las reservas (en *Más*, *Reservaciones* y luego *Activar reservas*) y el plan las incluye.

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
- Si aparece «Sin conexión: se cancelará al volver el internet.» (o, en una versión anterior, «Sin conexión: se reagendará al volver el internet.»), el cambio quedó guardado en la computadora: no lo repitas. Desde la versión 2.25.74 la app lo manda solo cuando vuelve el internet (lo revisa cada 10 segundos); en una versión anterior no siempre se manda solo. Cuando regrese, revisa la cita en *Calendario*; si sigue igual, una persona de soporte tiene que revisarlo.
- Desde la versión 2.25.74, si el servidor todavía no acepta un cambio guardado (por ejemplo, está ocupado), la app lo vuelve a intentar sola, cada vez más espaciado (a los 30 segundos, al minuto, a los 2 y luego cada 5 minutos), y *Calendario* sigue diciendo «1 cambio por subir»: no lo repitas. Si en 24 horas no entra, pasa a *Operaciones por revisar* con «Lleva más de 24 horas sin poder subirse…»: revisa la cita y hazlo otra vez si hace falta.
- Desde la versión 2.25.74, si al cancelar o reagendar con internet sale «Primero tiene que subir un cambio de esta reserva que se guardó sin conexión. Inténtalo otra vez en un momento.», esa cita tiene un cambio que se guardó en la computadora sin internet y todavía no se manda: no se hizo nada. Toca otra vez en un momento: la app manda primero ese cambio y después lo que tocaste.
