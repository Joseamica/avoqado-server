---
title: Cambiar una reservación de clase a otra clase en el panel
description:
  Mueve la reservación de una clase a otra clase del mismo servicio con «Reagendar»; a la clienta confirmada le llega el aviso del cambio.
product: dashboard
category: reservaciones
task: cambiar-reserva-de-clase
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 579c812cfab871a0022c871b55bea1f536b74f95
browserTested: 2026-12-07
keywords:
  - cambiar de clase
  - mover a otra clase
  - reagendar clase
  - cambiar el horario de la clase
  - cambiar a otro tipo de clase
  - la reserva cambió
  - revisa y vuelve a intentarlo
  - no supimos si el cambio quedó
  - ese cambio ya se mandó con otros datos
  - no me deja poner la hora de fin al reagendar
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. Para cambiar de clase necesitas permiso para editar reservaciones.
_Reagendar_ sale mientras la reservación está pendiente o confirmada.

## Pasos

1. En _Reservaciones_ › _Resumen_, toca la reservación de la clase para abrirla.
2. Toca _Reagendar_: en una reservación de clase se abre _Cambiar a otra clase_, con las clases del mismo servicio.
3. En _Elige la clase_, toca la clase nueva. Si la clase tiene mapa de lugares, elige los lugares; los grises ya están ocupados.
4. Toca _Cambiar de clase_ (mientras se guarda, el botón dice «Guardando…»): sale «Listo: la reserva quedó en la nueva clase» y se abre
   la reservación nueva, con otro código.

## Problemas frecuentes

- La reservación de antes queda _Cancelada_, con «Esta reserva se cambió a otra clase.» y _Ver la reserva nueva_. No hay multa: sus clases
  del paquete y su depósito pasan a la nueva.
- Con un anticipo pedido y sin pagar no se puede cambiar: que lo pague o toca _Quitar anticipo_. Ya pagado, pasa a la clase nueva; ya
  devuelto, cancela esta reservación y reserva la otra clase.
- Si la reservación ya estaba confirmada, a la clienta le llega por WhatsApp y por correo el aviso del cambio, con su código y su liga
  nuevos. Su liga de antes también abre la reservación nueva.
- Si sale «La reserva cambió: ahora es … Revisa y vuelve a intentarlo.», la clienta u otra persona ya la cambió o la canceló mientras la
  tenías abierta, y no se hizo nada: el panel abre la reservación de hoy. Revísala ahí y, si todavía hace falta, vuelve a hacerlo. Lo mismo
  pasa con _Confirmar_, _Marcar llegada_, _Completar_, _No se presentó_ y _Cancelar_.
- Si se va el internet al tocar _Cambiar de clase_, la ventana se cierra, la reservación se vuelve a cargar y sale «No supimos si el
  cambio quedó; puede tardar unos segundos en verse. Revisa la reserva antes de repetirlo.». Espera unos segundos y vuelve a abrir la
  reservación: si dice «Esta reserva se cambió a otra clase.», el cambio sí quedó: toca _Ver la reserva nueva_. Si sigue igual, vuelve
  a hacerlo. Nunca se cambia dos veces.
- Si sale «Ese cambio ya se mandó con otros datos. Vuelve a elegir la clase y confirma.», se repitió un cambio con otra clase, hora o
  lugares y no se hizo nada nuevo: vuelve a elegir la clase y los lugares y toca _Cambiar de clase_.
- Si quiere pasar a otro tipo de clase (por ejemplo, de Hatha a Yin), no sale en la lista aunque su paquete sirva para las dos:
  _Reagendar_ sólo ofrece clases del mismo servicio. Primero revisa que la otra clase salga en tu página de reservas y tenga lugar. Luego
  cancela la reservación y pídele que reserve la otra ahí, con su cuenta: gasta del mismo total. Si la anotas tú desde el panel, su paquete
  no se descuenta y al llegar sale por cobrar. Al cancelar se aplican tus reglas de _Reembolso de créditos al cancelar_ (en
  _Reservaciones_ › _Ajustes_ › _General_): si ya pasó el plazo (de fábrica, 12 horas antes de la clase), la clase no regresa a su
  paquete; si decides regresársela, súmale 1 por cada lugar con _Ajustar Balance_ en _Paquetes de Créditos_ › _Compras_.
- Si sale «No hay otras clases de … en los próximos 30 días. Créalas en el horario de clases.», primero crea la clase en el horario.
- Si la reservación no es de una clase, _Reagendar_ pide la hora nueva. Si tu negocio agenda por personal (_Personal
  disponible_ en _Capacidad para citas_) o deja que el cliente elija quién lo atiende, en una cita con servicio no se pone la hora de
  fin: la ventana dice «Hora de fin: … (dura lo mismo que antes: … min)». En los demás casos sí sale _Nueva hora de fin_.
