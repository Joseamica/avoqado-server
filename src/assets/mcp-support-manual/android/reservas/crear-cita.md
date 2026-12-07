---
title: Crear una cita en el POS Android
description: Agenda una cita con su cliente, servicio, fecha y hora desde el Calendario del POS Android.
product: android
category: reservas
task: crear-cita
requiredPermissions:
  - reservations:read
  - reservations:create
  - customers:read
  - menu:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: b3d0fe4c33bdd8d543f4a2f337b198ba0219dff3
keywords:
  - crear cita
  - agendar cita
  - nueva reserva
  - reservar
  - apartar horario
  - crear cita sin internet
---

## Antes de empezar

*Calendario* sólo sale cuando en este aparato se activaron las reservas (en *Más*, *Reservaciones* y luego *Activar reservas*) y el plan las incluye.

## Pasos

1. En *Calendario*, toca el botón *Crear* (el +) o un horario libre, y luego *Crear cita*.
2. Toca *Seleccionar cliente* y elige al cliente.
3. Toca *Seleccionar servicio* y elige el servicio.
4. En *Fecha y hora*, elige el día y un horario disponible; si hace falta, completa los *Detalles*.
5. Toca *Crear*: sale «¡Reserva creada!».

## Problemas frecuentes

- Si *Crear* no se prende, arriba dice qué falta, por ejemplo «Elige el cliente y el servicio para crear la cita».
- Si sale «Horario lleno», *Sobre-agendar* la agenda de todos modos.
- Si aparece «Este servicio no tiene profesionistas configurados…», asígnalos desde el panel antes de crear la cita.

## Sin internet

- Desde la versión 2.25.74, crear una cita necesita internet: sin conexión, arriba sale «Sin conexión: para cambiar o crear una reserva necesitas internet. Llegadas, confirmar y cancelar sí funcionan sin conexión.» y *Crear* sale apagado; espera a que vuelva el internet.
- Si la conexión se cae justo al tocar *Crear*, sale «Sin confirmar · No pudimos confirmar si la reserva se creó. Revisa el calendario antes de tocar «Crear» otra vez…»: lo que escribiste sigue ahí. Busca la cita en *Calendario*; si ya aparece, no la vuelvas a crear.
- En una versión anterior, sin internet sale «Guardado sin conexión»: la cita quedó guardada en el aparato, pero todavía no está creada. La app la manda sola cuando el aparato se vuelve a conectar a la red o se reinicia la app (desde la 2.25.74, también cuando sólo vuelve el internet); si sólo se cayó el internet, en esa versión puede quedarse esperando. El servidor todavía puede rechazarla (por ejemplo, si ese horario ya se ocupó): cuando vuelva el internet, revisa en *Calendario* que aparezca.
- Si una cita guardada así por una versión anterior sale en *Operaciones por revisar* con «Sin confirmar: se cortó la conexión mientras se creaba esta reserva. Revisa el calendario: si no aparece, créala otra vez.», la app no supo si se creó y no la vuelve a mandar sola: búscala en *Calendario*; si no aparece, créala otra vez. Después descarta la fila.
