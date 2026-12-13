---
title: Imprimir y reimprimir el ticket en el POS Windows
description: Imprime el ticket al terminar un cobro, o vuelve a imprimir el de una venta anterior desde Ventas o desde Pedidos, en el POS Windows.
product: windows
category: recibos
task: imprimir-y-reimprimir-recibo
requiredPermissions: []
versionMin: 2.25.32
sourceRepo: avoqado-android
sourceRef: b0243e9a0b15204991e59d5b6e55528a9628e128
keywords:
  - imprimir recibo
  - reimprimir ticket
  - ticket
  - recibo
  - comprobante
  - volver a imprimir
  - imprimir ticket
  - ticket desde pedidos
  - pagó en partes
---

## Pasos

1. Al terminar un cobro, toca *Imprimir ticket* (en versiones anteriores, *Imprimir recibo*).
2. Para una venta anterior, en *Ventas* toca la venta.
3. Toca el botón de tres puntos (*Más opciones*) y luego *Imprimir*.
4. Desde la 2.25.68 también puedes, en *Más*, tocar *Pedidos*, abrir el pedido ya cobrado y tocar *Imprimir ticket*.
5. Si se pagó en partes, sale un botón por cobro («Imprimir ticket 1 · Efectivo $30.00»): toca el del cobro que quieres; cada uno imprime sólo esa parte.

## Problemas frecuentes

- Si *Imprimir ticket* dice *Sin impresora · Configurar*, esta computadora no tiene impresora de tickets: tócalo y luego *Configurar impresora*.
- Si sale «La impresora no tiene papel», pon papel y vuelve a imprimir.
- *Ventas* les sale a cajero, gerente, administrador y dueño, y abrir una venta pide el permiso de ver pagos: si no la ves o no abre, pide que reimprima el ticket alguien que sí pueda.
- En *Pedidos*, *Imprimir ticket* no sale si el pedido todavía debe algo ni a quien no tiene el permiso de ver pagos: reimprímelo desde *Ventas* o que lo haga alguien con ese permiso.
- *Imprimir ticket* trae el ticket del servidor: si sale «Sin conexión: el ticket se trae del servidor. Inténtalo cuando vuelva la red.», vuelve a tocarlo cuando regrese el internet.
- Si sale «Este cobro ya es de otra venta. Cierra y vuelve a abrir el pedido.», ese cobro se pasó a otra cuenta: cierra el pedido, ábrelo otra vez y vuelve a tocar.
