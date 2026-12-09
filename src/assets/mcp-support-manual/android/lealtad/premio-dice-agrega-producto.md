---
title: El premio de sellos pide un producto o cambia de monto en el POS Android
description: Qué hacer cuando al cobrar con un premio de sellos sale «Agrega … para usar el premio», «Se calcula al cobrar» o «El premio ahora descuenta $X».
product: android
category: lealtad
task: premio-de-sellos-pide-producto
requiredPermissions:
  - loyalty:read
featureCode: LOYALTY_PROGRAM
gateKind: FEATURE
money: true
versionMin: 2.25.70
sourceRepo: avoqado-android
sourceRef: cbb8e3620ece246979440e4ddff1691358fb2e17
deviceTested: 2026-12-04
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
  - tarjeta rechazada con premio combo
  - actualiza la app para canjear este premio
---

## Antes de empezar

Es en *Cobrar*, con un premio de sellos ya aplicado (ver «Aplicar el premio de la tarjeta de sellos al cobrar en el POS Android»). Desde la versión 2.25.70 la caja revisa que la venta traiga lo que el negocio eligió regalar con el premio (un producto, como «Café gratis», o uno de una categoría). Si falta, el premio no se gasta: queda en la tarjeta del cliente.

## Pasos

1. Si el renglón «Premio: …» dice «Agrega … para usar el premio», agrega ese producto a la venta: el descuento aparece solo.
2. Si dice «Se calcula al cobrar», la caja no puede calcular el descuento (por ejemplo, la venta lleva una promoción): el sistema lo confirma al cobrar.
3. Cobra la venta como siempre. Si al cobrar sale «Revisa el premio», lee lo que dice y revisa el total antes de entregar.
4. Con saldo de tarjeta de regalo (*Pagar con saldo*) y «Se calcula al cobrar», el primer toque no cobra: sale «El premio ahora descuenta $X. Revisa el total y vuelve a cobrar.» y la venta regresa con ese monto.
5. Toca *Pagar con saldo* otra vez: ahí sí cobra el monto nuevo.
6. Para no usar el premio en esta venta, toca la X de su renglón (*Quitar premio*).

## Problemas frecuentes

- Si cobras sin agregar el producto, la venta sale a precio completo y al cobrar sale «Revisa el premio» con «No se aplicó el premio: Agrega … para usar el premio. Se cobra el precio completo.»; el premio sigue en la tarjeta del cliente. Si quitas del carrito el producto que regala, el renglón vuelve a pedirlo.
- En «Revisa el premio», «Premio aplicado: −$X.» o «El premio se aplicó por $X, no por $Y.» dicen cuánto descontó al final el sistema.
- Si sale «El premio ahora descuenta $X. No se aplicó a esta venta.», el sistema calculó otro monto y el premio no se gastó: con tarjeta se cobra el precio completo; en efectivo la caja vuelve a *Cómo paga* con el total real («El total es $T: faltan $F.»).
- Si el aviso de la tarjeta dice «…pero esta caja no lo puede leer. Avisa a soporte.», ese premio no se puede aplicar desde esta caja: toca *Listo* y cobra sin él; no se gasta.
- En versiones anteriores a la 2.25.70 la caja nunca dice «Agrega …» y un premio de producto descuenta el artículo más caro de la venta, aunque no sea el que el negocio eligió («me regaló otra cosa»); lo mismo pasa con un «producto gratis» que el negocio no ligó a un producto. Si el negocio quiere que sólo regale su producto, hay que actualizar la app.
- Premio combo (varias partes juntas): si falta una, sale «Agrega … para usar el premio» y no se gasta. Toca *Agregar …* si es un producto. Si el cliente no la quiere, *Usar sin …* regala sólo lo que está y gasta el premio; para compensar, cortesía con PIN de gerente.
- El combo se usa al cobrar y en un solo pago: con *Pagar después* o *Usar puntos* sale «El premio combo se usa al cobrar: cóbralo ahora o guárdalo para otra visita»; con *Dividir* o pago mixto, «El premio combo se cobra en un solo pago».
- Con combo y la tarjeta rechazada o sin respuesta, *Reintentar* con otra tarjeta cobra la misma venta con el premio. Para cobrar en efectivo, *Cancelar*: el premio vuelve a la tarjeta del cliente; escanéala otra vez. Si nadie la cobra, el sistema la cancela sola en unos minutos y el premio vuelve. *Salir* deja el carrito sin el premio.
- Si sale «Actualiza la app para canjear este premio», esta caja no canjea combos: el premio no se gastó.
