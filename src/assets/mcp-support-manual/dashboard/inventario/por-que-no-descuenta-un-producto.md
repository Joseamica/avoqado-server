---
title: Revisar por qué no bajan las piezas de un producto al venderlo en el panel
description: Vendes y las piezas de tu producto siguen igual: qué revisar en una tienda que cuenta piezas y cómo prender el conteo y corregirlo.
product: dashboard
category: inventario
task: por-que-no-descuenta-un-producto
requiredPermissions:
  - menu:read
  - menu:update
sourceRepo: avoqado-web-dashboard
sourceRef: 26b5de1c3aaf1f864f2163fa06f196537557880e
keywords:
  - el inventario no se descuenta cuando vendo
  - no bajan las piezas
  - las existencias no cambian al vender
  - vendí y el stock sigue igual
  - no resta del inventario
  - mi tienda no descuenta piezas
  - el producto no lleva inventario
  - existencias en negativo
  - stock en negativo
  - rastrear inventario de un producto
  - el conteo de piezas está mal
  - ajustar stock
  - sale más inventario del que tengo
---

## Antes de empezar

Lo más común es que ese producto no esté contando piezas: en el panel lo ves en segundos y se puede prender. Esta guía es para productos que cuentas por pieza o por kilo. Si lleva receta, bajan sus ingredientes y no el producto: eso se revisa aparte, en la receta.

## Pasos

1. En la barra lateral, abre el menú de tu catálogo (*Menú* o *Catálogo*, según tu giro), entra a *Productos* y toca el filtro *Inventario* › *Sin inventario*. Los que salgan no descuentan nada.
2. Para prenderlo, toca el producto, abre *Inventario* y elige *Seguimiento de Cantidad*. Hacerlo aquí en un producto que ya existe es del plan Premium.
3. Escribe *Stock Inicial* (las piezas que tienes hoy) y *Costo por Unidad*, y toca *Guardar*. Lo que ya vendiste no se descuenta hacia atrás.
4. Si el producto ya cuenta piezas (sale en *Por cantidad*), revisa la venta: sólo descuenta cuando la cuenta queda pagada completa.
5. Para corregir el número, en los tres puntos del producto toca *Ajustar Stock*, escribe cuántas sumas o restas y su *Razón*, y toca *Guardar Ajuste*.

## Problemas frecuentes

- ¿Sale «Cambiar aquí el inventario de un producto que ya existe es parte del plan …»? Sin Premium, préndelo en la tableta del punto de venta: *Más* › *Catálogo*, abre el producto y prende *Rastrear inventario*. Guarda y luego pon tus piezas con el paso 5.
- ¿La cobraste con un importe libre o pago rápido, sin elegir el producto? Esa venta no trae producto y no descuenta nada: ajusta las piezas a mano.
- ¿La cuenta sigue abierta o sólo tiene un abono? Todavía no descuenta. Baja sola al terminar de pagarse.
- ¿Las piezas salen en negativo? Vendiste más de las que tenías anotadas; la venta no se frena por eso. Cuenta lo que hay y corrígelo con *Ajustar Stock*.
- ¿Tiene tallas o colores? Cada talla lleva sus propias piezas: revisa la que vendiste.
- ¿Dice *Por receta*? Entonces descuenta ingredientes. Pregúntame «por qué una receta no descuenta».
- ¿No te sale *Ajustar Stock*? Ese producto no cuenta piezas, o a tu usuario le falta el permiso para editar el menú. Para guardar el ajuste también necesitas el permiso para ajustar el inventario.
