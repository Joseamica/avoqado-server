---
title: Crear una orden de compra en el POS Android
description: Arma en el POS Android un pedido al proveedor con el costo de cada producto o insumo, y qué hacer si sale «Sin conexión» o «No pudimos confirmar la orden».
product: android
category: inventario
task: crear-orden-de-compra
requiredPermissions:
  - inventory:read
  - inventory:create
  - inventory:pos-section
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: fda9d3a07e68e18e653d62801880fd78d56e3a81
versionMin: 2.25.81
keywords:
  - crear orden de compra
  - nueva orden de compra
  - hacer un pedido al proveedor
  - pedir mercancía
  - pedir insumos
  - la orden sale en cero
  - la orden sale sin precio
  - no me deja crear la orden
  - escribe el costo
  - costo del proveedor
  - no pudimos confirmar la orden
  - la orden no se creó
  - se creó dos veces
---

## Antes de empezar

*Inventario* sale si tu puesto tiene «Inventario». *Órdenes de compra* depende del plan: sin él sale con candado. Para crear la orden hace falta el permiso de crear en el inventario. El proveedor y su precio se dan de alta en el panel de Avoqado.

## Pasos

1. En *Inventario*, abre *Órdenes de compra* y toca el botón *+* (si todavía no hay ninguna, *Crear orden de compra*).
2. En *Nueva orden de compra*, toca *Proveedor* y elige uno.
3. Toca *+ Agregar producto o insumo* y elige lo que vas a pedir: insumos o productos que compras ya hechos.
4. En cada renglón escribe la *Cantidad*. El *Costo* ya viene escrito con el precio de ese proveedor o, si no tiene, con su costo en el inventario; cámbialo si esta vez cuesta otro.
5. Revisa *Subtotal*, *IVA estimado* y *Total estimado*. Si quieres, pon la *Fecha esperada de entrega* y *Notas (opcional)*.
6. Toca *Crear orden*. Si sale «¡Orden creada!», queda como borrador: el proveedor todavía no se entera. Para mandársela, abre la orden y toca *Enviar orden*.

## Problemas frecuentes

- *Crear orden* no hace nada mientras falte algo: debajo del renglón dice qué («La cantidad es un número entero mayor que cero», «Escribe el costo (hasta 2 decimales)»). Un costo vacío o en 0 no se acepta. Si dice «Para decimales usa punto (1.5); los miles van sin coma (1500)», el costo trae una coma de miles («1,500»): escríbelo sin coma.
- Si un renglón dice «No encontramos este producto o insumo: quítalo de la orden», quítalo con la X y vuelve a agregarlo.
- Si un renglón dice que se prepara con receta, ese producto no se compra hecho: pide sus insumos.
- Si sale «No pudimos confirmar la orden. Toca «Reintentar»: no se va a repetir», toca *Reintentar*: aunque la primera sí haya llegado, no se crea dos veces.
- Si el servidor no acepta la orden, el motivo sale arriba de *Crear orden* (por ejemplo, que no tienes permiso para crear en el inventario) y lo capturado se queda en la hoja. Si el motivo empieza con «No pudimos confirmar tu primer intento», esa orden pudo haberse creado: con el permiso de vuelta toca *Reintentar*, o revisa la lista antes de armarla otra vez.

## Sin internet

- Crear una orden necesita internet y no queda en cola. Si la red se cayó antes de mandarla sale «Sin conexión: la orden no se creó» y lo capturado se queda en la hoja: vuelve a tocar *Crear orden* cuando regrese la red. Si se cayó a medio camino sale «Sin conexión. Toca «Reintentar» cuando vuelva la red: no se va a repetir».
