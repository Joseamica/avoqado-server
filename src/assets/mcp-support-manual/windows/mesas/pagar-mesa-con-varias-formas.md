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
versionMin: 2.25.65
sourceRepo: avoqado-android
sourceRef: 7d6ae5220613c443e2a39336672e5baa336ab036
deviceTested: 2026-12-23
keywords:
  - cobrar la mesa de otro mesero
  - la terminal no cobró
  - no aparece dividir cuenta
  - pagar mixto
  - efectivo y tarjeta
  - mitad efectivo mitad tarjeta
  - no quiero dividir
  - pagar con dos formas
  - vales y tarjeta
  - finalizar cobro
  - cobrar abono
  - por pagar
  - saldo de la mesa
  - recibí en efectivo
  - cuánto devuelvo
  - cambio de billete
  - borrar monto
  - quitar pago
  - no me deja cobrar efectivo
  - no me deja pagar la mesa sin internet
  - no se pudo confirmar el saldo
  - otro método
  - otra forma de pago
  - mientras tanto se cobraron
  - son otros pagos
  - otro mesero ya cobró la mesa
  - no me deja cobrar abono
  - pídele que la cobre él
  - me pide código para cobrar una mesa
  - no salen las teclas
  - pagado en línea en la mesa
  - ajustes en el ticket
---

## Antes de empezar

Desde *Mesas*, abre la cuenta y toca *Pagar*. Si aún hay productos sin enviar, toca *Enviar*. Si el cliente deja propina, puedes agregarla antes de elegir cómo se paga. En una PC o tablet ancha la pantalla tiene tres columnas: a la izquierda la *Orden* y los *Pagos*, al centro el teclado y a la derecha *¿Cómo paga?*. En pantallas angostas abajo salen *Efectivo*, *Tarjeta* y *Otra forma de pago* (en versiones anteriores, *Otro método*), y las formas de pago de tu negocio están dentro de *Otra forma de pago*.

## Pasos

1. Escribe en *Monto de este pago* la parte que paga el cliente (también con el teclado de la PC) o toca *Todo lo que falta*. *C* limpia lo que escribes y Retroceso quita el último dígito.
2. Si te dan un billete mayor, toca el billete en la cuarta columna del teclado (por ejemplo *Recibí $50*) o la casilla *Recibí en efectivo* y escribe cuánto te dieron. La casilla dice *Devuelve* o *Falta*.
3. Toca *Efectivo* (F5), o *Tarjeta* (F4) y la terminal, o el método de tu negocio en *¿Cómo paga?*. El pago queda en *Pagos* con un lápiz, todavía sin cobrar, y *Por pagar* baja.
4. Para cobrar sólo esa parte y dejar la mesa abierta, toca *Cobrar abono* debajo de *Por pagar*. Si fue efectivo con cambio, la pantalla dice *Entrega el cambio*: entrégalo y toca *Listo*.
5. Para cobrar todo junto, agrega los demás pagos hasta que *Por pagar* diga $0.00 y toca *Finalizar cobro* (F12). Espera mientras dice *Cobrando…*; si hay tarjeta, la terminal la pedirá.
6. Al terminar se abre el ticket. Si varias personas pagaron en efectivo, sale el cambio de cada pago, por ejemplo *$10.00 a quien pagó $40.00 con $50.00*. Entrégalos y toca *Listo*.

## Problemas frecuentes

- *¿Qué es Saldo de la mesa?* Si preparas $20 de una mesa de $120, *Por pagar* dice $100 y arriba aparece *Saldo de la mesa* con los $120 que la mesa debe todavía, hasta que cobres.
- *Cobré un abono y el cliente se fue*. La mesa queda abierta con lo que falta y el pago dice ✓ *Pagado*. Puedes salir y volver a *Pagar*; si no tocaste *Listo*, el aviso del cambio sigue ahí.
- *En Pagos dice «Pagado en línea» y yo no lo cobré*. La mesa es de una cita y el cliente ya pagó esa parte en línea. *Por pagar* ya la trae descontada: cobra sólo lo que falta. También sale así en la pantalla final y en el ticket. En una versión anterior a la 2.25.88 dice *Aún no hay pagos.* y, al final, *Ajustes*; lo que se cobra es lo mismo.
- *Quiero poner $20 pero la cuenta trae $20 de propina*. En una cuenta de $100 de consumo más $20 de propina, puedes preparar $20 en efectivo y $100 con tarjeta. La tarjeta cubre los $80 de consumo restantes y los $20 de propina. Revisa los pagos antes de finalizar.
- *No me deja tocar Efectivo*. Revisa la casilla *Recibí en efectivo*: si dice *Falta*, lo que escribiste es menos que el pago. Corrígelo o toca otro billete. Para cobrar el importe exacto, toca la casilla y bórrala con *C*.
- *Dos personas pagaron en efectivo y no sé a quién le toca el cambio*. *Entrega el cambio de cada pago* lista un cambio por persona con lo que pagó y con cuánto pagó. Entrega cada uno y toca *Listo*.
- *Me equivoqué en un pago*. Si tiene el lápiz, tócalo para cambiar el monto o quitarlo. Si ya dice *Pagado*, toca la fila para abrir su detalle. Quien tenga permiso para reembolsar puede tramitar la devolución desde el detalle del pago.
- *No salen las teclas para poner otro pago*. Si en la pantalla dice *Entrega el cambio*, entrega ese cambio y toca *Listo*: las teclas y *Todo lo que falta* vuelven.
- *No aparece Dividir cuenta*. Si en la pantalla dice *Entrega el cambio*, entrega ese cambio y toca *Listo*: mientras hay un cambio por entregar, *Dividir cuenta* no se ofrece.
- *La terminal no cobró la tarjeta y no sé por qué*. Debajo del monto queda en rojo lo que contestó la terminal, por ejemplo *En la terminal: Abre la caja antes de iniciar otra venta.*, hasta que toques *Entendido*. Los pagos que preparaste siguen en *Pagos*: resuelve lo que dice y vuelve a tocar *Finalizar cobro* (F12).
- *La terminal rechazó la tarjeta después de cobrar el efectivo*. Revisa los pagos y *Por pagar*. El efectivo que ya dice *Pagado* cuenta como abono. Elige cómo cubrir lo que todavía debe la mesa.
- *Otra caja ya recibió dinero de esta mesa*, o debajo de *Por pagar* sale *Mientras tanto se cobraron $20.00 de esta cuenta. Revisa que no sea uno de estos pagos.* Desde que preparaste tus pagos, otra persona u otra caja cobró de esta mesa, y *Cobrar abono* y *Finalizar cobro* se ven apagados para que no se cobre dos veces. Revisa en *Pagos* lo que ya dice *Pagado*: si alguno es el que tú preparaste, quita tu pago con el lápiz. Si son pagos distintos, toca *Son otros pagos* y cobra lo tuyo.
- Si tu negocio tiene redondeo, los abonos parciales en efectivo van exactos. Al liquidar en efectivo, revisa la línea de *Redondeo* y el importe que debes recibir; la casilla *Recibí* calcula el cambio contra ese importe.
- Si la mesa ya tiene abonos, usa una de las formas habilitadas para el saldo restante. Una tarjeta de regalo se canjea desde *Otra forma de pago* cuando esté disponible.
- Para una tarjeta aprobada, *Imprimir comprobante de la tarjeta* imprime su comprobante individual. El ticket final impreso desglosa los pagos de la cuenta. El recibo digital se comparte por pago.
- *Al tocar Pagar dice «Mesa de … — pídele que la cobre él»*. La mesa es de otro mesero y el negocio sólo deja moverla a quien la atiende. Si el negocio tiene prendido el PIN de gerente, en lugar de ese aviso sale «Se necesita autorización · Cobrar la cuenta de la Mesa 5 (de …): $…»: un gerente pone su PIN y puedes cobrar toda la cuenta, también en varios pagos con ese mismo PIN. No sirve para agregar ni quitar productos. Si sales de la mesa y vuelves a tocar *Pagar*, pide otro PIN. En versiones anteriores del POS siempre sale el aviso: actualízalo.
- *El teclado dice «Ese PIN no autoriza «cobrar la mesa de otro mesero»»*. Ese PIN es de alguien que tampoco puede cobrar mesas de otros: que lo ponga un gerente.

## Sin internet

Si al tocar *Pagar* o *Dividir la cuenta* en una mesa sale *No se pudo confirmar el saldo de esta cuenta con el servidor. Revisa que haya internet y vuelve a intentarlo.* (en versiones anteriores, *No se pudo confirmar el saldo actual de esta cuenta: intenta de nuevo en un momento.*), el POS no pudo leer la cuenta del servidor; lo más común es que no haya internet. Cuando vuelva, toca el botón otra vez: el POS vuelve a leer la cuenta y, en cuanto la lee, el siguiente toque entra al cobro.

El POS conserva en este aparato los pagos que agregaste. Para cobrar varias partes o enviar una tarjeta a la terminal, espera a que vuelva la conexión: el botón *Tarjeta* se ve apagado (en pantallas anchas dice *Necesita internet*). Si esta mesa admite efectivo sin red, puedes cobrar todo el saldo en un solo pago en efectivo y tocar *Finalizar cobro*.

Si el POS indica que el pago quedó guardado y falta confirmar el saldo, espera la confirmación. *Volver a consultar* revisa el saldo de la mesa. Si aparece *Revisar*, abre el aviso y pide al gerente revisar ese pago antes de volver a cobrarlo.

Para cobrar la mesa de otro mesero, el PIN del gerente necesita internet: sin él sale «Necesitas conexión para pedir autorización». Si el gerente ya lo puso y después se va el internet, cobra en efectivo: se guarda en la computadora y sube solo.
