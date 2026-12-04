---
title: Aplicar el premio de la tarjeta de sellos al cobrar en el POS Android
description: Escanea en Cobrar la tarjeta digital del cliente; si tiene un premio de sellos por cobrar, aplícalo a la venta y cóbrala con el descuento.
product: android
category: lealtad
task: aplicar-premio-de-sellos
requiredPermissions:
  - loyalty:read
featureCode: LOYALTY_PROGRAM
gateKind: FEATURE
money: true
versionMin: 2.20.0
sourceRepo: avoqado-android
sourceRef: cbb8e3620ece246979440e4ddff1691358fb2e17
deviceTested: 2026-12-04
keywords:
  - aplicar premio de sellos
  - canjear premio de lealtad
  - tiene un premio por cobrar
  - escanear tarjeta digital del cliente
  - tarjeta de sellos llena
  - producto gratis por sellos
  - producto no encontrado al escanear la tarjeta del cliente
  - tarjeta no encontrada
  - escanear tarjeta del cliente sin internet
  - me regaló otra cosa
  - no le salió el premio
  - dice agrega
  - agrega para usar el premio
  - el premio no se aplicó
  - el premio descuenta otra cantidad
  - el premio ahora descuenta
  - se calcula al cobrar
---

## Antes de empezar

Es en *Cobrar*, con la venta en el carrito. El cliente enseña la tarjeta digital de sellos de su celular. Al escanearla, la venta queda ligada a ese cliente y, al cobrar, la compra le suma su sello (salvo que el negocio limite los sellos por día y ya haya llegado a su tope, o que la venta no traiga nada de lo que el negocio eligió que da sello). El premio necesita internet. El negocio elige qué regala el premio: un producto («Café gratis»), uno de una categoría, o un descuento.

## Pasos

1. Escanea el código de la tarjeta digital del cliente con el lector.
2. Sale un aviso con su nombre y cuántos sellos tiene. Si dice «🎁 Tiene un premio por cobrar: …», toca *Aplicar …* (si debajo dice «Agrega … para usar el premio», falta ese producto en la venta).
3. En el carrito sale «Premio: …» con el descuento. Si dice «Agrega … para usar el premio», agrega ese producto y el descuento aparece. Si dice «Se calcula al cobrar», el monto se confirma al cobrar.
4. Cobra la venta como siempre: el total ya trae el premio.
5. Para no usarlo en esta venta, toca la X de ese renglón (*Quitar premio*) antes de cobrar.

## Problemas frecuentes

- Si el aviso no trae premio, sólo dice su avance: toca *Listo*. Desde la versión 2.25.60, el aviso también dice si ESTA compra suma sello: «esta compra le suma otro», «ya recibió su sello de hoy» (el negocio limita los sellos por día y el cliente ya llegó a su tope), «la tarjeta de sellos está apagada» o «esta compra no suma sello». Si no pudo comprobarlo en 1 segundo, sólo enseña el avance, sin esa frase; y en una venta que ya se cobra por partes tampoco la lleva. En versiones anteriores a la 2.25.60 el aviso siempre dice «esta compra le suma otro» y no revisa el tope del día: si el cliente ya llegó a su tope, al cobrar no suma sello aunque el aviso lo prometa.
- Desde la versión 2.25.70, el aviso del escaneo también dice «esta compra no suma sello» cuando la venta no trae nada de lo que el negocio eligió que da sello, y no promete «le suma otro» si el premio regala lo único que da sello. Si escaneas antes de agregar productos, todavía no puede saberlo.
- Desde la versión 2.25.70, si el premio regala un producto («Café gratis») y la venta no lo trae, el aviso del escaneo y el renglón del carrito dicen «Agrega Café para usar el premio», sin descuento, y el total es el completo. El premio no se gasta: al agregar el producto el descuento aparece solo, y si lo quitas vuelve a pedirlo.
- Si cobras sin agregarlo, la venta sale a precio completo y al cobrar sale «Revisa el premio» con «No se aplicó el premio: Agrega … para usar el premio. Se cobra el precio completo.» El premio sigue disponible en la tarjeta del cliente.
- «Se calcula al cobrar» quiere decir que la caja no puede calcular el descuento (por ejemplo, la venta lleva una promoción o el premio es de una categoría muy grande): lo calcula el sistema al cobrar y el total puede cambiar. Entonces sale «Revisa el premio» con «Premio aplicado: −$X.» o «El premio se aplicó por $X, no por $Y.»: revisa el total antes de entregar.
- Si sale «El premio ahora descuenta $X. No se aplicó a esta venta.», el sistema calculó otro monto que la caja y el premio no se gastó. Con tarjeta se cobra el precio completo; en efectivo la caja vuelve a *Cómo paga* con el total real («El total es $T: faltan $F.»).
- Con saldo de tarjeta de regalo (*Pagar con saldo*), si el renglón decía «Se calcula al cobrar», el primer toque no cobra: sale «El premio ahora descuenta $X. Revisa el total y vuelve a cobrar.», la venta regresa al carrito con ese monto y no se debita nada. Toca *Pagar con saldo* otra vez y ahí sí cobra.
- Si el renglón dice «No aplica a esta venta», el premio no corresponde a lo que lleva el carrito (por ejemplo, sólo un importe libre): no se descuenta ni se gasta.
- Si el aviso dice «🎁 Tiene un premio por cobrar, pero esta caja no lo puede leer. Avisa a soporte.», ese premio no se puede aplicar desde esta caja: toca *Listo* y cobra sin premio. El premio no se gasta.
- La primera vez que se usa un lector nuevo puede perderse un carácter y salir «Producto no encontrado» con el código casi completo: cierra el aviso y vuelve a escanear.
- Si dice «Esta venta ya se está cobrando por partes: su premio no se puede cambiar.», el premio ya no se cambia en esa venta.
- Si al escanear sale «Tarjeta no encontrada» («Esa tarjeta no es de un cliente de este negocio. Puedes elegir al cliente a mano desde el carrito.»), la tarjeta es de otro negocio o ya no sirve: toca *Entendido* y elige al cliente desde el carrito (*Agregar cliente*, o *Cambiar cliente* si ya hay uno). Si sale «No se pudo leer la tarjeta», vuelve a escanearla o elígelo desde el carrito. Ninguno de los dos ofrece crear un producto: no des de alta el código de una tarjeta como producto.
- Si al cobrar sale «Revisa el premio», el premio no quedó como lo anunció el carrito: lee lo que dice debajo y revisa el total antes de entregar.
- En versiones anteriores a la 2.25.70 la caja no revisa que esté el producto del premio: nunca dice «Agrega …» y descuenta el artículo más caro de la venta, aunque no sea el que el negocio eligió («me regaló otra cosa»). Un premio de «producto gratis» que el negocio no ligó a un producto o categoría también regala siempre lo más caro. Si el negocio quiere que sólo regale su producto, hay que actualizar la app.

## Sin internet

- Si al escanear la tarjeta sale «Sin conexión» («La tarjeta del cliente se lee cuando vuelva la red. Mientras, puedes elegir al cliente a mano desde el carrito.»), toca *Entendido* y elige al cliente desde el carrito (*Agregar cliente*; sin internet busca entre los clientes guardados en la tablet). La venta queda a su nombre y se cobra en efectivo como siempre. El premio no se aplica sin internet. En versiones anteriores sale «Producto no encontrado» con *Crear nuevo*: ciérralo con la X y no crees el producto.
- Si al cobrar sale «Sin conexión: el premio necesita internet. Reintenta cuando vuelva la conexión, o quita el premio para cobrar sin él.», la venta no se cobró (tampoco en efectivo): reintenta con red o toca *Quitar premio*.
