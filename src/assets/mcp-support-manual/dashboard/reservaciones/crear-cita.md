---
title: Crear una cita en el panel
description: Agenda una cita para un cliente desde Reservaciones en el panel, con su servicio, fecha y hora.
product: dashboard
category: reservaciones
task: crear-cita
requiredPermissions:
  - reservations:read
  - reservations:create
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: ffbab0a16cf10c9d9144c97a3b99fa952fe3ce10
keywords:
  - agendar cita
  - nueva reservación
  - apartar una cita
  - reservar a un cliente
  - la cita se quedó guardando
  - no sé si se guardó la cita
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. Necesitas permiso para ver y para crear reservaciones. Para elegir el
servicio necesitas permiso para ver el menú; para buscar al cliente, permiso para ver clientes, y para darlo de alta ahí mismo, permiso para
crear clientes.

## Pasos

1. En _Reservaciones_ › _Resumen_, toca _Crear_ y elige _Cita_.
2. En _Cliente_, busca al cliente y elígelo. Si no existe, elige _+ Crear cliente_ y, al terminar, búscalo y elígelo. Si no lo vas a
   registrar, escribe su _Nombre del invitado_.
3. En _Servicios y productos_, busca el servicio y elígelo. Si el servicio tiene duración, la _Duración_ se llena sola.
4. En _Fecha y hora_, elige el día y la hora. Si salen _Horarios disponibles_, puedes tocar uno; los que dicen «Lleno» ya no tienen lugar.
5. Toca _Guardar_: sale «Reservación creada exitosamente».

## Problemas frecuentes

- Si sale «El nombre es requerido», elige al cliente en _Cliente_ o escribe el _Nombre del invitado_. Ese aviso sale antes de mandar la
  cita.
- Si sale «Este servicio no tiene profesionistas configurados…», asígnale personal al servicio en la configuración de reservaciones. Ese
  aviso también sale antes de mandar la cita.
- Mientras se guarda, el botón dice «Guardando…» y no se puede tocar otra vez. Espera: con internet lento puede tardar unos segundos.
- Si sale «No sabemos si la reserva se guardó», se cortó la conexión. Vuelve a tocar _Guardar_ sin cambiar nada: si ya se había guardado, no
  se crea otra.
- Si sale «Tu reserva anterior quizá ya se guardó», cambiaste algo después de un corte. Búscala en _Reservaciones_ › _Resumen_; si no está,
  cierra la ventana y créala de nuevo.
- Si después de tocar _Guardar_ sale cualquier otro aviso o error en lugar de «Reservación creada exitosamente», por ejemplo «¿Sobre-agendar
  este horario?» o «Cambió la duración del servicio», no la guardes otra vez ni confirmes el sobre-agendado: la cita pudo quedar creada en
  un primer intento. Pide que lo revise una persona del equipo de Avoqado.
- Si al crear el cliente sale un error, no lo crees otra vez: pudo quedar creado. Pide que lo revise una persona del equipo de Avoqado.
