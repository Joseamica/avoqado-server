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
sourceRef: 00d34218848b80d4bb0a3f4751a02c88b67fd761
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
  - no le cayó el sello al llegar
  - sello por clase de paquete
  - check-in no suma sello
  - premio combo
  - regalar varias cosas juntas
  - actualiza estas cajas antes de guardar un combo
  - el combo no sale en la tienda en línea
  - este premio se canjea en la caja al cobrar
  - los combos todavía no están disponibles
---

## Antes de empezar

El programa de lealtad es para los negocios que lo tienen incluido en su plan. Necesitas permiso para ver y para editar la lealtad.

## Pasos

1. En *Clientes* › *Tarjeta digital*, en *Tu programa de sellos*, prende *Tarjeta de sellos activa*.
2. Escribe los *Sellos para llenar la cartilla* y, en *Cómo se lee el premio*, el nombre del premio.
3. En *¿Qué da sello?*, busca en *Productos, servicios o clases* y elige en *Categorías* lo que da sello. Vacías, toda venta con cliente da sello.
4. En *Qué se gana*, elige *Un producto gratis*, *Un porcentaje* o *Un monto fijo*. Con porcentaje o monto, escribe cuánto.
5. Con *Un producto gratis*, en *¿Qué se regala?* toca *Un producto* y búscalo, o *1 de una categoría* y elige la categoría.
6. Toca *Guardar programa*: sale «Programa de sellos guardado».

## Problemas frecuentes

- *Guardar cambios*, arriba, guarda el diseño de la tarjeta; el programa se guarda con *Guardar programa*.
- Los sellos no dependen de los puntos: con *Tarjeta de sellos activa* prendida, las ventas con cliente suman sello (hasta las *Visitas con sello por cliente al día*) aunque en *Clientes* › *Programa de Lealtad* el *Programa de Puntos* esté en *Inactivo*, siempre que cumplan *¿Qué da sello?*.
- Con las dos listas de *¿Qué da sello?* vacías, debajo dice «Todas las compras dan sello». Si eliges algo, dice «Sólo dan sello las compras que traen alguno de estos productos o categorías.» Si vendes paquetes, también dice «Las clases con paquete no suman al llegar. Para eso, elige aquí las clases o su categoría.» o «Si una clase o servicio de esta lista lo pagó uno de sus paquetes, la clienta también suma al llegar, con el mismo tope por día.» El sello de la llegada se ve en su tarjeta unos minutos después; con tope de 1 sello por día, la clase con paquete y un producto de la lista cobrado ese día suman uno.
- Con *Un producto gratis* sin elegir qué se regala, sale «Elige qué se regala: hoy se descuenta el artículo más caro de la cuenta» y, con la tarjeta prendida, *Guardar programa* no guarda hasta que lo elijas.
- Con *1 de una categoría* se regala la pieza más cara de esa categoría que venga en la cuenta. Lo que se vende por peso no se elige como premio.
- Si el premio ya no se vende o no existe, sale «Ese producto ya no se vende: elige otro para que el premio se pueda canjear.» (o «Esa categoría ya no existe: …»). Elige otro y guarda.
- Con algo elegido en *¿Qué da sello?* o *¿Qué se regala?* puede salir «N cajas todavía no aplican esta regla» con cada caja y su versión: regalan lo más caro y pueden anunciar un sello que no suma. Actualiza Android y Windows a la 2.25.70 o más nueva (iPad o iPhone aún no). Si no sabe cuáles, sale un aviso general.
- Con «No se pudo guardar», la razón va debajo.
- *Combo (varias partes)*: de 2 a 5 partes juntas. Si al guardar sale «Los combos todavía no están disponibles», aún no se pueden guardar en ningún negocio (actualizar las cajas no lo cambia): deja por ahora un premio de una parte. Si sale «Actualiza estas cajas antes de guardar un combo:», actualízalas (iPad o iPhone aún no); una caja sin actualizar no enseña el combo. Se canjea sólo en la caja al cobrar; la tienda en línea todavía no ofrece combos.
