---
title: Devolver o quedarte con el depósito de quien canceló o no vino en el panel
description: Qué pasa con lo que el cliente pagó al reservar si se cancela su cita, no llega o cancelas la clase, y qué lee él en su página.
product: dashboard
category: reservaciones
task: deposito-de-quien-cancelo-o-no-vino
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: a125e679331d702bbb093079c2b13438a46e6944
browserTested: 2026-12-28
keywords:
  - qué hacemos con sus $300
  - devolver el depósito
  - quedarme con el depósito
  - perder depósito al cancelar
  - canceló tarde y pagó depósito
  - no llegó y ya había pagado
  - cancelé y no sé si le devolvieron su depósito
  - no me sale quedarme con el depósito
  - pide a un gerente que conteste
  - ya habían contestado
  - la cita cambió de hora y no me dejó contestar
  - sí vino pero marqué que no se presentó
  - cancelé la clase se les devuelve a todos
  - cancelé la clase y dice que no se pidió ninguna devolución
  - el depósito dice retenido
  - quedan sin decidir
  - el cliente sabe que puede perder su depósito
  - el negocio puede quedarse con los $300
  - le devolví una parte desde mi stripe
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. Decidir sobre lo que el cliente pagó en línea pide permiso para cancelar reservaciones. Es igual con el anticipo pagado en línea.

## Pasos

1. En *Reservaciones* › *Resumen*, toca la reservación para abrirla. Luego toca *Cancelar* o, si no llegó, *No se presentó*.
2. Si la ventana dice «Se le devuelven $… a su tarjeta.», se le regresa todo al confirmar.
3. Si pregunta «¿Qué hacemos con sus $…?», elige *Se le devuelven* o *El negocio se los queda*. Si la cita ya empezó y la cancelas, también sale *Sí vino: ya se los descontamos*.
4. Toca *Confirmar Cancelación* (o *No se presentó*): se prende al elegir.
5. Si quedó sin decidir, la pregunta sigue arriba de la reservación: elige y toca *Guardar respuesta*.

## Problemas frecuentes

- *No me sale quedármelo*. Al cancelar, sólo sale si la cita ya empezó, o si faltan menos horas que tus *Horas mínimas antes* y *Perder depósito al cancelar* está prendido (en *Ajustes* › *General*). Si cambias tu política de cancelación (desde enero de 2027), a quien ya había reservado le vale la de ese día; la nueva, sólo si le conviene igual o más en todo. Si no, se devuelve. En *No se presentó* puedes elegir, salvo que ya haya pagado todo.
- Si dice «Dejó $… en efectivo en la caja…» (o «por transferencia»), cancela normal: devolvérselo se hace en el punto de venta, desde su cita.
- Si dice «Pide a un gerente que conteste», te falta el permiso para cancelar o el de editar reservaciones.
- *No llegó y no me preguntó nada*: ya había pagado todo al reservar. Sigue «Pagado»; para regresárselo, toca *Devolver depósito*.
- *¿Ya se le devolvió?* Mira *Depósito* en la reservación: «En proceso: se termina sola» es que ya se pidió; «Reembolsado», que ya quedó; «Retenido», que te lo quedaste. Si dice «No se pudo reembolsar», pide ayuda al equipo de Avoqado.
- *Me lo quedé y se lo quiero regresar*: toca *Devolver depósito*; ya no se deshace.
- Mientras nadie conteste, el sistema no se queda con nada ni la marca sola en *No se presentó*.
- Si dice «Ya habían contestado…», vale lo que otra persona ya contestó.
- Si dice «La cita cambió de hora. Revísala antes de decir qué hacemos con su dinero.», no se guardó nada: vuelve a abrirla y contesta con la hora nueva.
- *Sí vino, pero marqué «No se presentó»*: si la pregunta sigue arriba, toca *Sí vino* y di qué pasó en la caja. Si no, toca *Sí llegó*; si ya se le devolvió, cóbrale completo.
- *Cancelé la clase*: se les devuelve solo a quienes pagaron en línea, también a quien no se presentó si no te lo quedaste. A quien ya llegó, no. Al cancelarla dice «Se pidió devolver $… en total de N reservas pagadas en línea.». Si dice «En esta cancelación no se pidió ninguna devolución: revisa cómo quedó cada reserva.», otra persona pudo cancelarla antes. Al quitar a una persona pregunta igual.

## Lo que ve el cliente

- Antes de pagar, su página le dice: «Si cancelas con menos de 2 h o no asistes, el negocio puede quedarse con los $300.». Ya pagado, «Tu Reservación» dice «…puede quedarse con tu pago.», sin cifra. Con *Perder depósito al cancelar* apagado, sólo habla de no asistir.
- Pasado tu plazo no puede cancelar ahí: lo haces tú.
- Después lee «El negocio se quedó con tu depósito.», «Devolución del depósito en proceso» o «El negocio todavía no decide qué pasa con tu depósito.».
- Si se le devuelve o te lo quedas, le llega un correo; si no dejó, avísale tú.
- Si ya le regresaste una parte desde tu Stripe, lee lo mismo, sin decirle cuánto; en tu panel sigue diciendo $300.
