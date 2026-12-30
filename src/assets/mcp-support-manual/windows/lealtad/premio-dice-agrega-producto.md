---
title: El premio de sellos pide un producto o cambia de monto en el POS Windows
description: Qué hacer cuando al cobrar con un premio de sellos sale «Agrega … para usar el premio», «Se calcula al cobrar» o «El premio ahora descuenta $X».
product: windows
category: lealtad
task: premio-de-sellos-pide-producto
requiredPermissions:
  - loyalty:read
featureCode: LOYALTY_PROGRAM
gateKind: FEATURE
money: true
versionMin: 2.25.70
sourceRepo: avoqado-android
sourceRef: c5958bad1b1de1e6a7fbde3f5d97059960bbedae
deviceTested: 2026-12-15
keywords:
  - me regaló otra cosa
  - no le salió el premio
  - dice agrega
  - agrega para usar el premio
  - el premio no se aplicó
  - el premio descuenta otra cantidad
  - el premio ahora descuenta
  - se calcula al cobrar
  - revisa el premio
  - no se aplicó el premio
  - premio de sellos con saldo de tarjeta de regalo
  - premio combo
  - usar sin
  - el premio combo se usa al cobrar
  - el premio combo se cobra en un solo pago
  - el saldo no alcanza con premio combo
  - el saldo no alcanza para la propina
  - tarjeta rechazada con premio combo
  - actualiza la app para canjear este premio
  - el total ya no es
  - toqué cobrar y no abre el cobro con el premio
  - no se pudo calcular el premio
  - el pago que ya hizo el cliente todavía no se registra
  - ya me transfirió y no se registró la venta con premio
---

## Antes de empezar

Es en *Cobrar*, con un premio de sellos ya aplicado (ver «Aplicar el premio de la tarjeta de sellos al cobrar en el POS Windows»). Desde la versión 2.25.70 la caja revisa que la venta traiga lo que el negocio eligió regalar con el premio (un producto, como «Café gratis», o uno de una categoría). Si falta, el premio no se gasta: queda en la tarjeta del cliente.

## Pasos

1. Si el renglón «Premio: …» dice «Agrega … para usar el premio», agrega ese producto a la venta: el descuento aparece solo (con premio combo, al tocar *Cobrar*).
2. Si dice «Se calcula al cobrar» (premio combo, o venta con promoción), el descuento se confirma al cobrar. Con premio combo, el primer *Cobrar* sólo lo calcula: tócalo otra vez para abrir el cobro.
3. Cobra la venta como siempre. Si al cobrar sale «Revisa el premio», lee lo que dice y revisa el total antes de entregar.
4. Premio de una parte, *Pagar con saldo* y «Se calcula al cobrar»: el primer toque no cobra, sale «El premio ahora descuenta $X. Revisa el total y vuelve a cobrar.»; tócalo otra vez para cobrar el monto nuevo.
5. Para no usar el premio en esta venta, toca la X de su renglón (*Quitar premio*).

## Problemas frecuentes

- Premio de una parte: si cobras sin agregar el producto, la venta sale a precio completo y al cobrar sale «Revisa el premio» con «No se aplicó el premio: Agrega … para usar el premio. Se cobra el precio completo.»; el premio sigue en la tarjeta. Si quitas del carrito el producto que regala, el renglón vuelve a pedirlo.
- En «Revisa el premio», «Premio aplicado: −$X.» o «El premio se aplicó por $X, no por $Y.» dicen cuánto descontó al final.
- Si sale «El premio ahora descuenta $X. No se aplicó a esta venta.», el sistema calculó otro monto y el premio no se gastó: con tarjeta se cobra el precio completo; en efectivo vuelve a *Cómo paga* con el total real («El total es $T: faltan $F.»).
- Si el aviso de la tarjeta dice «…pero esta caja no lo puede leer. Avisa a soporte.», esta caja no puede aplicarlo: toca *Listo* y cobra sin él; no se gasta.
- Antes de la 2.25.70 la caja nunca dice «Agrega …» y un premio de producto descuenta el producto más caro, aunque no sea el que el negocio eligió («me regaló otra cosa»); igual con un «producto gratis» sin producto ligado. Para que regale sólo su producto, actualiza la app.
- Premio combo (varias partes), sólo en la app más nueva (las anteriores no lo enseñan). Al calcular dice «Gratis: …» y cuánto baja: con eso en pantalla, *Cobrar* abre el cobro al primer toque. Si falta una parte, sale «Agrega … para usar el premio» y *Cobrar* no abre el cobro hasta que la agregues, uses *Usar sin …* o quites el premio: si es un producto del menú de esta caja, toca *Agregar …* (si no sale, búscalo con *Buscar*); o, si la venta ya trae al menos una parte del premio, *Usar sin …* («¿El cliente quiere usar su premio sin …?») regala lo que está y gasta el premio (si cambias la venta, vuelve a preguntar). Sin ninguna parte en la venta, no sale: agrégala. «Actualiza la app para canjear este premio»: no se gastó.
- Un solo pago: *Dividir cuenta* sale en gris con «El premio combo se cobra en un solo pago». Con *Pagar después* o *Usar puntos*, «El premio combo se usa al cobrar: cóbralo ahora o guárdalo para otra visita» y sigue sin el premio.
- *Tarjeta de regalo* con premio combo: la tarjeta tiene que cubrir toda la venta. «El saldo no alcanza. El premio combo se cobra en un solo pago: usa otra forma de pago.» o «El saldo alcanza para la venta, pero no para la propina. …»: no se cobró nada; usa otra forma de pago, o toca *Cobrar* otra vez y elige sin propina. «El total cambió. Toca «Cobrar» otra vez.»: cambió un precio o el premio; tampoco se cobró. «No se cobró y el premio sigue en el carrito: cobra otra vez.»: se perdió la conexión a medio cobro y el saldo quedó igual.
- *Ya pagó de otra forma* con premio combo: si sale «El total ya no es $X y el pago que ya hizo el cliente todavía no se registra. …», algo de la venta cambió mientras el cliente pagaba (casi siempre el precio de un producto, y el aviso dice cuál). No se guardó nada y el premio sigue en la venta: toca *Cobrar* otra vez, revisa el total nuevo y registra el pago; con el cliente arregla sólo la diferencia.
- Premio combo sin internet, o «No se pudo calcular el premio»: toca *Reintentar*, o *Cobrar sin el premio* y queda en la tarjeta del cliente.
- Tarjeta rechazada con premio combo: *Reintentar* (o *Reintentar tarjeta*) cobra la misma venta; para efectivo, *Cancelar* (si ya habías cancelado el cobro, el botón dice *Volver al carrito*; antes de la 2.25.88, *Cancelar venta*) y escanea la tarjeta del cliente otra vez (si nadie la cobra, se cancela sola). Sólo si el cobro quedó sin confirmar sale *Salir*: «El premio quedó en la venta sin confirmar: si no se cobró, regresa solo a la tarjeta del cliente.»
