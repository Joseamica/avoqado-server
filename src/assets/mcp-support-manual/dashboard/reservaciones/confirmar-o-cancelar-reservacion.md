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
sourceRef: 8f05d36681478d5ab11a4d3c81976390c35f5c65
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
  - cambié la política de cancelación y ya había reservado
  - puse que no se devuelve y a una clienta sí le regresó su clase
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
- Al cancelarla, el depósito sigue tus reglas de *Cancelación* y los créditos de un paquete, las de *Reembolso de créditos al cancelar*. No le prometas una devolución al cliente: la ventana dice si se le devuelve o te pregunta «¿Qué hacemos con sus $…?».
- Si cambias tu política de cancelación (desde enero de 2027), quien ya había reservado conserva la de ese día. La nueva le aplica sólo si le conviene igual o más en todo.
- Si se va el internet al tocar *Confirmar Cancelación*, la ventana se cierra, la reservación se vuelve a cargar y sale «No supimos si el cambio quedó; puede tardar unos segundos en verse. Revisa la reserva antes de repetirlo.». Espera unos segundos y vuelve a abrir la reservación: si dice *Cancelada*, sí quedó. Si sigue igual, vuelve a cancelarla: no se devuelve ni se descuenta nada dos veces.
- Si sale otro error, la ventana sigue abierta con su mensaje. Si no se resuelve, pide ayuda al equipo de Avoqado.
- Si se devuelve un depósito pagado, en *Depósito* sale *Reembolso*: «En proceso: se termina sola» quiere decir que ya se pidió. Si dice «No se pudo reembolsar», debajo sale el motivo: pide ayuda al equipo de Avoqado. Si al dueño le llega el aviso «El reembolso del depósito de … está tardando», Avoqado la sigue intentando sola y la reservación dirá «Reembolsado» en cuanto quede: no la devuelvas por otro lado; si en un par de días sigue igual, pide ayuda al equipo de Avoqado. Si el negocio se lo quedó, en *Estado* sale «Retenido».
- Si el servicio tiene *Pago obligatorio al reservar*, la cita de la página pública NO aparece en *Reservaciones* hasta que el cliente termina de pagar: mientras paga, el horario sale ocupado (35 minutos si no configuraste otra ventana). Al pagar, la cita aparece *Confirmada* y con el depósito pagado; si lo deja a medias, no se agenda y el horario se libera solo. Si pagó y el horario ya no estaba, la cita sale *Cancelada* y su depósito se le devuelve solo.
- Con *Pago obligatorio al reservar*, el cliente paga en línea el servicio y sus extras, y en la cita ya no debe nada de eso. Lo de un servicio con *Pagar en el local* se paga en el negocio.
- Si cambiaste el precio después de que reservó, al llegar se cobra el más bajo; si ya pagó todo en línea, no debe nada.
- Si ya dice *Llegó*, antes de cancelar toca *Deshacer llegada*.
- Si arriba pregunta «¿Qué pasó en la caja?», el cliente ya pagó en línea: contéstala.
- *Completar* no cobra: lo que falte («Falta cobrar $…») se cobra en el POS (*Más* › *Cuentas* o *Mesas*) o la terminal (*Cuentas por cobrar*).
