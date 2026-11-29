---
title: Pagar una mesa con varias formas de pago en el POS Windows
description: Cobra una parte de la mesa en efectivo, tarjeta u otro método y ve lo que falta desde la misma pantalla del POS Windows.
product: windows
category: mesas
task: pagar-mesa-con-varias-formas
requiredPermissions:
  - tables:read
  - payments:create
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
sourceRepo: avoqado-android
sourceRef: 5028b453012224a9caccf4706113cf919526606a
keywords:
  - pagar mixto
  - efectivo y tarjeta
  - mitad efectivo mitad tarjeta
  - no quiero dividir
  - pagar con dos formas
  - vales y tarjeta
---

## Antes de empezar

Abre la cuenta desde *Mesas*. Para cobrar en partes hace falta internet. Si aún hay productos sin enviar, toca *Enviar* antes de abrir el cobro.

## Pasos

1. En *Mesas*, abre la cuenta y toca *Pagar*. Si aparece la propina, el porcentaje se calcula sobre el total de la cuenta. También puedes ponerla después con *+ Agregar propina*.
2. En *Monto*, escribe cuánto van a pagar ahora. Para cobrar el saldo completo, deja el monto sugerido. El monto de *Tarjeta* u *Otro método* puede ser hasta el importe de *Por pagar*.
3. Elige *Efectivo* (F5), *Tarjeta* (F4) u *Otro método*. Para *Tarjeta*, selecciona la terminal y completa el cobro ahí.
4. Para *Efectivo*, revisa el dinero en *Monto recibido* y el *Cambio*. Puedes confirmar con F5. Para cubrir todo el saldo, también puedes tocar la sugerencia que coincide con lo recibido.
5. Después de cada abono, mira *Pagos* y *Por pagar* en la misma pantalla. Usa el nuevo saldo para registrar la siguiente parte. Si diste cambio, toca *Entendido* en el aviso de *Cambio*.
6. Cuando la cuenta quede pagada, el POS muestra el resultado final. El recibo de la cuenta desglosa los pagos.

## Problemas frecuentes

- Si para cubrir todo el saldo te entregan más efectivo, puedes escribir lo recibido en *Monto* y después elegir *Efectivo*. Si ya elegiste un abono, escribe el dinero entregado en *Monto recibido*. El importe aplicado sigue siendo el del abono.
- Si tu negocio tiene redondeo, los abonos en efectivo van exactos. Para liquidar en efectivo, fíjate en el importe que dice *Efectivo*. El total de la cuenta sigue exacto y el recibo muestra el *Redondeo* en su propio renglón cuando esta caja tiene el dato.
- Si la mesa ya tiene un abono, en esta pantalla elige efectivo, tarjeta bancaria u otro método disponible. El saldo de una tarjeta de regalo no está disponible aquí después de un abono.
- Si el monto o el método elegido no admite toda la propina, usa *Quitar la propina* para continuar sin ella o *Elegir otra forma*.
- Si ves *Esperando que suba el pago anterior*, espera a que se confirme antes de cobrar otro. Si aparece *Revisar*, ábrelo y pide al gerente que revise el cobro.
- Si otra caja abona a la misma cuenta, revisa *Por pagar* antes de cobrar. En *Pagos* verás cuánto se aplicó a la cuenta. El nombre del método puede ser genérico. *Recibió* y *Cambio* aparecen cuando esta caja tiene esos datos.
- Si aparece que un cobro anterior con tarjeta sí pasó, revisa *Pagos*. Si quedó duplicado, pide al gerente revisar el cobro y hacer el reembolso que corresponda.
- Si ya recibiste una transferencia mayor al saldo, revisa lo recibido con el gerente. Una transferencia ya recibida puede quedar registrada por su importe completo.
- Si cierras el POS antes de cobrar la propina, tendrás que capturarla de nuevo.
- El recibo final impreso por el POS desglosa la cuenta. El recibo digital se comparte por pago. Para una tarjeta aprobada, usa *Imprimir comprobante de la tarjeta* mientras el cobro siga abierto en el POS. Si el POS sigue leyendo la cuenta, *Reintentar* vuelve a consultar el saldo. Después puedes revisar qué recibo permite imprimir el historial de la terminal.
- En el carrito de *Cobrar*, el botón para pagar en partes se llama *Dividir importe*.

## Sin internet

Si la cuenta se puede cobrar sin conexión, paga el saldo completo con una sola forma disponible. Si el POS dice que guardó un cobro y falta confirmarlo, espera a que vuelva la conexión y verifica *Pagos* antes de volver a cobrar.
