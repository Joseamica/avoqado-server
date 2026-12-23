---
title: Imprimir y reimprimir el ticket en el POS Windows
description: Imprime el ticket al terminar un cobro, o vuelve a imprimir el de una venta anterior desde Ventas o desde Cuentas, en el POS Windows.
product: windows
category: recibos
task: imprimir-y-reimprimir-recibo
requiredPermissions: []
versionMin: 2.25.32
sourceRepo: avoqado-android
sourceRef: 02776b67be619efa5bb2d06a13aab9499db2dfb6
keywords:
  - imprimir recibo
  - reimprimir ticket
  - ticket
  - recibo
  - comprobante
  - volver a imprimir
  - imprimir ticket
  - ticket desde pedidos
  - ticket desde cuentas
  - pagó en partes
  - ticket completo
  - ticket con todas las formas de pago
  - no sale el ticket final
  - sólo salió una parte en el ticket
  - el ticket dice saldo pendiente
  - el ticket no trae los productos
  - el ticket sólo dice descuento
  - nombre del descuento en el ticket
  - el paquete sale desarmado en el ticket
  - precio del combo en el ticket
---

## Pasos

1. Al terminar un cobro, toca *Imprimir ticket* (en versiones anteriores, *Imprimir recibo*).
2. Para una venta anterior, si tu puesto tiene «Ventas», en *Ventas* toca la venta (si no, desde *Cuentas*, paso 4).
3. Toca el botón de tres puntos (*Más opciones*) y luego *Imprimir*.
4. Desde la 2.25.68 también puedes, en *Más*, tocar *Cuentas*, abrir la cuenta ya cobrada y tocar *Imprimir ticket*.
5. Si se pagó en partes, desde la 2.25.81 toca *Imprimir ticket de la venta*: sale uno solo con los productos y todas las formas de pago.
6. Para imprimir sólo un cobro, toca el suyo («Imprimir ticket 1 · Efectivo $30.00»). En versiones anteriores sólo salen esos botones.

## Problemas frecuentes

- Si *Imprimir ticket* dice *Sin impresora · Configurar*, esta computadora no tiene impresora de tickets: tócalo y luego *Configurar impresora*.
- Si sale «La impresora no tiene papel», pon papel y vuelve a imprimir.
- *Ventas* sale a quien su puesto le da «Entrar a «Ventas» en el punto de venta» y el permiso de ver pagos (de fábrica: cajero, gerente, administrador y dueño): si no la ves o no abre, pide que reimprima el ticket alguien que sí pueda.
- En *Cuentas*, *Imprimir ticket* no sale si la cuenta todavía debe algo ni a quien no tiene el permiso de ver pagos: reimprímelo desde *Ventas* si tu puesto tiene «Ventas», o que lo haga alguien con ese permiso.
- *Imprimir ticket* trae el ticket del servidor: si sale «Sin conexión: el ticket se trae del servidor. Inténtalo cuando vuelva la red.», vuelve a tocarlo cuando regrese el internet.
- Si sale «Este cobro ya es de otra cuenta. Cierra y vuelve a abrir la cuenta.», ese cobro se pasó a otra cuenta: cierra la cuenta, ábrela otra vez y vuelve a tocar.
- Si una cuenta de *Cuentas* o una venta pagada en partes se cobró sin internet o con internet muy lento, su ticket dice «Saldo pendiente» en vez de los productos: cuando regrese el internet, imprímelo otra vez desde *Cuentas* (pasos 4 y 5).
- Antes de la 2.25.81, el ticket de una cuenta cobrada desde *Cuentas* dice «Saldo pendiente» aunque haya internet: actualiza el POS, y mientras tanto imprímelo desde *Cuentas* (paso 4).
- *Imprimir ticket de la venta* no sale si la venta tuvo una devolución o se cobró de más. Si sale «Esta venta cambió después de cobrarse. Imprime el ticket de cada cobro.», usa los botones de cada cobro.
- El ticket completo reimpreso no trae cuánto recibiste ni el cambio: ese dato sólo sale en el que se imprime al cobrar.
- Desde la 2.25.81, el ticket dice el nombre de cada descuento («Buen Fin»), del premio («Premio: Bebida + Flan») o «Cortesía». El cliente lee el nombre que le puso el dueño o, si el descuento se puso a mano, lo que se escribió en «Nombre (opcional)»: no pongas ahí notas internas. El motivo de una cortesía nunca sale. Si dice sólo «Descuento», no tenía nombre, se puso a mano en una venta de antes de mediados de diciembre de 2026 (aunque le hayan escrito nombre) o los importes no sumaban exacto: el total cobrado es el correcto.
- Desde la 2.25.81, un paquete sale en la cuenta impresa de la mesa y en el ticket reimpreso con su nombre y su precio, y debajo sus productos sin precio (el regalado dice «(Cortesía)»). En versiones anteriores cada producto sale con una parte del precio del paquete: el total es el mismo.
