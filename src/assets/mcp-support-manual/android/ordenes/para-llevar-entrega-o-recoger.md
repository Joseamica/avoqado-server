---
title: Marcar una venta «Para llevar», «Entrega» o «Recoger» en el POS Android
description: Di en el POS Android si la venta es para llevar, para entrega o para recoger, en Cobrar o en una mesa, y que la cocina lo lea.
product: android
category: ordenes
task: para-llevar-entrega-o-recoger
requiredPermissions: []
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: f4c9b65eb9c7e5f59cf5c7b57fd92b56f7da5e5d
deviceTested: 2026-12-27
keywords:
  - para llevar
  - pedido para recoger
  - pickup
  - entrega a domicilio
  - comer aquí o llevar
  - cómo pongo que es para llevar
  - tipo de orden
  - tipo de pedido
  - cumplimiento
  - la comanda no dice para llevar
  - la cocina no sabe que es para llevar
  - la mesa pidió para llevar
  - un solo producto para llevar
  - pedido por teléfono para recoger
---

## Antes de empezar

Cada venta trae uno de cuatro tipos: *En el local* (el que viene puesto), *Para llevar*, *Entrega* o *Recoger*. No cambia el precio.

## Pasos

1. En *Cobrar*, toca *En el local*, arriba del carrito (en el teléfono, debajo del buscador). En una mesa, tócalo junto a su nombre, o ve a *Acciones* › *Tipo de pedido*.
2. Elige *Para llevar*, *Entrega* o *Recoger*. En una mesa, toca *Guardar*.
3. En *Cobrar*, cobra como siempre. En una mesa, toca *Enviar*. La comanda dice el tipo, por ejemplo «Mesa 5 · Para llevar».

En una mesa, elígelo **antes** de *Enviar*: lo que ya se mandó no se imprime otra vez. Si lo cambiaste después, avísale a la cocina.

## Sólo un producto para llevar

- En una mesa, toca *+ Para llevar* en el renglón del producto que todavía no envías. En *Cobrar*, toca el producto del carrito y luego *+ Para llevar*.
- Se guarda en su nota y la cocina lo lee debajo del producto. Para quitarlo, tócalo otra vez.

## Un pedido con nombre, sin mesa

- En *Mesas*, toca *+ Abrir cuenta*, escribe el nombre y elige el *Tipo de pedido*. Si no es *En el local*, no pide comensales.
- Toca *Abrir*, agrega los productos y toca *Enviar*.

## Problemas frecuentes

- No aparece *Tipo de pedido* ni *Para llevar* en el producto, o la comanda dice sólo «Mesa 5» aunque elegiste otro tipo: actualiza el POS. Antes, el botón de *Acciones* se llamaba *Cumplimiento*.
- *+ Para llevar* no sale en un producto: la cuenta ya es para llevar, entrega o recoger; o ese producto ya se envió, es parte de un paquete o viene de un vale.
- En una estética, un consultorio o una tienda no se ofrece por producto ni antes del primero: ahí casi siempre estorba. Con productos en el carrito sí se puede elegir el tipo.
- *Tipo de pedido* sale en gris: la cuenta todavía se está leyendo. Espera un momento.
- Al tocar *Pagar* dice que no se pudo confirmar el saldo: otra caja cambió la cuenta y no hay internet. Espera a que vuelva; así no se cobra dos veces.
- No pide dirección ni hora: escríbelas en la nota. Los pedidos de la tienda en línea, Uber Eats o Rappi ya traen su tipo.

## Sin internet

Funciona igual: la comanda sale con el tipo que elegiste y se guarda en el aparato hasta que vuelva la red.
