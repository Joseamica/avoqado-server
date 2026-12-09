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
sourceRef: f8ab99cfc47f9c94d2baebbe677669d5464e187b
keywords:
  - crear cita
  - agendar cita
  - nueva reserva
  - reservar
  - apartar horario
  - crear cita sin internet
  - no me deja crear la cita sin internet
  - no sabemos si se creó
  - ya se había mandado con otros datos
  - la cita salió dos veces
  - puede que esta cita ya exista
  - cita duplicada
  - ya hay una cita
  - crear otra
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
- Desde la versión 2.25.76, si esa persona (el mismo cliente, o el mismo teléfono aunque esté escrito con espacios) ya tiene una cita pendiente, confirmada o en curso a esa misma hora y con ese mismo servicio, sale «Puede que esta cita ya exista» con «Ya hay una cita de <nombre> el <día> a las <hora> (<folio>).» y no se crea otra. *Ver la cita* abre la que ya existe; si venías de *Promover* en la lista de espera, esa entrada se queda «Esperando»: si es la misma persona, toca *Quitar* en su fila. *Crear otra* la crea de todos modos (por ejemplo, para otra persona que usa la misma ficha).

## Sin internet

- Desde la versión 2.25.76, crear una cita necesita internet: sin conexión, al tocar *Crear* sale «Sin conexión: para crear una reserva necesitas internet. Inténtalo cuando regrese.»; lo que escribiste sigue ahí y no se guarda nada en el aparato. Tócalo otra vez cuando vuelva el internet.
- Mientras espera la respuesta, el botón dice «Guardando…» y el formulario no se puede cerrar. No se repite solo: aunque la app tenga que volver a mandarlo por dentro (por ejemplo, al renovar la sesión), Avoqado lo guarda una sola vez.
- Si la conexión falla justo en ese momento, sale «No sabemos si se creó» con «Sin conexión: no sabemos si se creó. Toca «Crear» otra vez cuando regrese el internet: no se duplica.». Al tocar *Entendido*, el formulario se queda con todo lo que escribiste: cuando vuelva el internet toca *Crear* otra vez; si la primera sí se había creado, sale la misma cita y no una segunda.
- Si cambiaste algo del formulario antes de volver a tocar *Crear* y la primera sí se había creado, sale «Revisa la agenda» con «Ya se había mandado con otros datos: revisa la agenda antes de crearla otra vez.»: búscala en *Calendario* y corrígela ahí en vez de crear otra.
- Mientras ese formulario siga abierto, *Crear* vuelve a decir «Ya se había mandado con otros datos…»: para hacer otra cita distinta, cierra el formulario y abre uno nuevo.
- En una versión anterior a la 2.25.76, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en el aparato para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa la reserva y repítelo si hace falta.»; si era una cita nueva, dice «Era para <nombre> · <día/mes hora>» y «Pudo haberse creado: búscala en la agenda y, si no aparece, agéndala de nuevo.». Búscala en *Calendario*, créala otra vez sólo si no aparece, y descarta la fila.
