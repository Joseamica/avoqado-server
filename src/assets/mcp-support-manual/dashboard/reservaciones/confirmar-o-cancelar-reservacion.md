---
title: Confirmar, registrar la llegada o cancelar una reservación en el panel
description: Cambia el estado de una reservación en el panel: confirmarla, marcar o deshacer la llegada, completarla, marcar que no se presentó o cancelarla.
product: dashboard
category: reservaciones
task: confirmar-o-cancelar-reservacion
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: f6b31b00c7291f81cf48d6b534ea275bab6763e2
browserTested: 2026-12-07
keywords:
  - cancelar reservación
  - confirmar cita
  - check-in de la cita
  - marcar llegada
  - completé la cita y no la cobré
  - no se presentó
  - no show
  - devolución del depósito
  - devolución en proceso
  - la devolución está tardando
  - no supimos si el cambio quedó
  - la cita no aparece
  - ya reservó por la página y no veo su cita
  - el horario sale ocupado pero no hay cita
  - pago obligatorio al reservar
  - cobró los extras por adelantado
  - cuánto se cobra al reservar
  - cita pendiente esperando pago
  - deshacer llegada
  - no me sale el botón cancelar
  - subí el precio y ya había reservado
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. Para cancelar necesitas permiso para cancelarlas; para lo demás, permiso para editar reservaciones. Cada botón sale según tu permiso y el estado.

## Pasos

1. En *Reservaciones* › *Resumen*, toca la reservación para abrirla.
2. Si está pendiente, toca *Confirmar*: sale «Reservación confirmada».
3. Cuando el cliente llegue, toca *Marcar llegada*. Al terminar, toca *Completar*.
4. Si una reservación confirmada no llegó, toca *No se presentó* y otra vez en la ventana que sale: mientras se guarda, el botón dice «Marcando…».
5. Para cancelarla, toca *Cancelar* y luego *Confirmar Cancelación*: mientras se guarda, el botón dice «Cancelando…»; al terminar sale «Reservación cancelada».

## Problemas frecuentes

- *Cancelar* sale mientras la reservación está pendiente o confirmada.
- Al cancelarla, el depósito sigue tus reglas de *Cancelación* y los créditos de un paquete, las de *Reembolso de créditos al cancelar*. No le prometas una devolución al cliente: si pregunta por ella, pide que lo revise una persona del equipo de Avoqado.
- Si se va el internet al tocar *Confirmar Cancelación*, la ventana se cierra, la reservación se vuelve a cargar y sale «No supimos si el cambio quedó; puede tardar unos segundos en verse. Revisa la reserva antes de repetirlo.». Espera unos segundos y vuelve a abrir la reservación: si dice *Cancelada*, sí quedó. Si sigue igual, vuelve a cancelarla: no se devuelve ni se descuenta nada dos veces.
- Si sale otro error, la ventana sigue abierta con su mensaje. Si no se resuelve, pide ayuda al equipo de Avoqado.
- Si el depósito ya estaba pagado y se devuelve, en la reservación, en *Depósito*, sale *Reembolso*: «En proceso: se termina sola» quiere decir que el reembolso ya se pidió y se termina solo. Si dice «No se pudo reembolsar», debajo sale el motivo: pide ayuda al equipo de Avoqado. Si al dueño le llega el aviso «El reembolso del depósito de … está tardando», Avoqado la sigue intentando sola y la reservación dirá «Reembolsado» en cuanto quede: no la devuelvas por otro lado; si en un par de días sigue igual, pide ayuda al equipo de Avoqado. Si las reglas de *Cancelación* lo retienen, en *Estado* sale «Retenido».
- Si el servicio tiene *Pago obligatorio al reservar*, la cita de la página pública NO aparece en *Reservaciones* hasta que la clienta termina de pagar: mientras paga, el horario sale ocupado (35 minutos si no configuraste otra ventana). Al llegar el pago, la cita aparece sola *Confirmada* y con el depósito pagado; si lo deja a medias, no se agenda nada y el horario se libera solo. Si pagó y el horario ya no estaba, la cita sale *Cancelada* y su depósito se le devuelve solo.
- Con *Pago obligatorio al reservar*, la clienta paga en línea el servicio y sus extras, y en la cita ya no debe nada de eso. Lo de un servicio con *Pagar en el local* se paga en el negocio.
- Si cambiaste el precio después de que reservó, al llegar se cobra el más bajo; si ya pagó todo en línea, no debe nada.
- Si ya marcaste la llegada (la reservación dice *Llegó*), antes de cancelar toca *Deshacer llegada*.
- *Completar* no cobra: lo que falte sale en «Falta cobrar $…» y se cobra en el POS, en *Más* › *Cuentas* (o en *Mesas*).
