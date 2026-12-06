---
title: Configurar la tarjeta de sellos en el panel
description: Prende la tarjeta de sellos y elige qué compras dan sello, cuántos sellos llenan la cartilla y qué se regala, en Clientes › Tarjeta digital.
product: dashboard
category: clientes
task: configurar-tarjeta-de-sellos
requiredPermissions:
  - loyalty:read
  - loyalty:update
featureCode: LOYALTY_PROGRAM
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: ff7c1b7f22c272dbf8b8ae9120edf35ececd5ca2
keywords:
  - tarjeta de sellos
  - cartilla de sellos
  - programa de sellos
  - premio por visitas
  - qué da sello
  - solo ciertos productos dan sello
  - todas las compras dan sello
  - qué se regala
  - premio de una categoría
  - la caja regala el producto más caro
  - elige qué se regala
  - la caja dice que suma sello y no suma
  - cajas todavía no aplican esta regla
  - el premio ya no se vende
---

## Antes de empezar

El programa de lealtad es para los negocios que lo tienen incluido en su plan. Necesitas permiso para ver y para editar la lealtad.

## Pasos

1. En *Clientes* › *Tarjeta digital*, en *Tu programa de sellos*, prende *Tarjeta de sellos activa*.
2. Escribe los *Sellos para llenar la cartilla* y, en *Cómo se lee el premio*, el nombre del premio.
3. En *¿Qué da sello?*, busca en *Productos, servicios o clases* y elige en *Categorías* lo que da sello. Si dejas las dos vacías, toda venta con cliente da sello.
4. En *Qué se gana*, elige *Un producto gratis*, *Un porcentaje* o *Un monto fijo*. Con porcentaje o monto, escribe cuánto.
5. Con *Un producto gratis*, en *¿Qué se regala?* toca *Un producto* y búscalo, o *1 de una categoría* y elige la categoría.
6. Toca *Guardar programa*: sale «Programa de sellos guardado».

## Problemas frecuentes

- *Guardar cambios*, arriba de la pantalla, guarda el diseño de la tarjeta, no el programa: el programa se guarda con *Guardar programa*.
- La tarjeta de sellos no depende de los puntos: con *Tarjeta de sellos activa* prendida, las ventas con cliente suman sello (hasta las *Visitas con sello por cliente al día*) aunque en *Clientes* › *Programa de Lealtad* el *Programa de Puntos* esté en *Inactivo*, siempre que cumplan *¿Qué da sello?*.
- Con las dos listas de *¿Qué da sello?* vacías, debajo dice «Todas las compras dan sello». Si eliges algo, dice «Sólo dan sello las compras que traen alguno de estos productos o categorías.»: basta con que la venta traiga uno.
- Con *Un producto gratis* sin elegir qué se regala, sale «Elige qué se regala: hoy se descuenta el artículo más caro de la cuenta». Con la tarjeta prendida, *Guardar programa* no guarda hasta que lo elijas.
- Con *1 de una categoría* se regala una pieza de esa categoría: la más cara que venga en la cuenta. Lo que se vende por peso no se puede elegir como premio.
- Si el premio ya no se vende o ya no existe, sale «Ese producto ya no se vende: elige otro para que el premio se pueda canjear.» (o «Esa categoría ya no existe: …»). Elige otro y toca *Guardar programa*.
- Con la tarjeta prendida y algo elegido en *¿Qué da sello?* o en *¿Qué se regala?*, puede salir «N cajas todavía no aplican esta regla» con el nombre, la app y la versión de cada caja. Esas cajas todavía regalan el artículo más caro de la cuenta y pueden decirle al cliente que su compra suma un sello aunque no lo sume. Actualiza las de Android y Windows a la 2.25.70 o más nueva; en iPad o iPhone todavía no hay una versión que la aplique.
- Si el sistema no sabe cuáles cajas son, sale un aviso general: las de Android o Windows anteriores a la 2.25.70 y las de iPad o iPhone todavía no aplican esta regla. Si todas están al día, no sale nada.
- Si sale «No se pudo guardar», revisa el texto que trae debajo: ahí viene la razón cuando el sistema la da.
