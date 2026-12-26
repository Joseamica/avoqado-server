---
title: Ver las existencias y los movimientos del inventario en el panel
description: Dónde ver en el panel cuánto tienes de cada producto e ingrediente y qué movimientos lo cambiaron, para revisar por qué no cuadra.
product: dashboard
category: inventario
task: ver-existencias-y-movimientos
requiredPermissions:
  - inventory:read
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 442a081805a89c89dc772473aee29aa44abe72fe
keywords:
  - inventario no cuadra
  - historial de inventario
  - movimientos de inventario
  - existencias
  - cuánto tengo
  - inventario en negativo
  - corrección de costo lo que salió sin existencia
  - el costo de ventas cambió al recibir la compra
  - no supimos si se guardó el ajuste
  - es otro ajuste
  - la existencia se sumó dos veces
  - el recuento quedó mal
  - las existencias cambiaron
  - recibir mercancía regalada sin costo
---

## Antes de empezar

El inventario es para los negocios que tienen incluida la función de inventario. Necesitas permiso para ver el inventario. Para que en *Resumen de existencias* salgan los productos del menú también necesitas permiso para ver el menú.

## Pasos

1. En *Inventario* › *Resumen de existencias*, la pestaña *Productos e insumos* muestra lo que tienes de cada uno. La pestaña *Basados en Receta* muestra los productos basados en receta.
2. En *Inventario* › *Historial*, cada renglón es un movimiento, con su *Fecha*, su *Nombre* y su *Ajuste*.
3. Para encontrar un producto, toca la lupa y escribe su nombre. Toca un movimiento para ver su detalle.
4. Las mermas registradas están en *Inventario* › *Mermas*, y los conteos en *Inventario* › *Conteos de inventario*.

## Problemas frecuentes

- En *Historial*, el filtro *Fecha* filtra los movimientos de la página que tienes abierta, no todo el historial: para buscar un producto, usa la lupa.
- Los conteos se hacen en el POS: en el panel se revisan.
- Un ingrediente en negativo quiere decir que se vendió más de lo registrado: la venta lo descuenta igual. Registra la compra o haz un conteo, y lo que entre cubre primero lo que faltaba.
- ¿Qué es «Corrección de costo: lo que salió sin existencia costó $6.00, no $5.00» en *Historial*? Esa venta se descontó cuando ya no había existencia de ese ingrediente, con el costo que tenía su ficha. Al entrar costó distinto, y la diferencia se suma o se resta al costo de ventas del día en que entró. No cambia cuánto tienes ni lo que cobraste.
- ¿Te salió «No supimos si se guardó el ajuste»? Se perdió la conexión y el panel no sabe si tu ajuste entró. Toca *Reintentar*: si ya había entrado, no se guarda dos veces. Si tocaste *Cerrar*, revisa cuánto tienes antes de volver a ajustar.
- ¿Te preguntó «¿Es otro ajuste?»? Alguien guardó a mano un ajuste igual, del mismo artículo y la misma cantidad, en las últimas 12 horas. Si es el mismo, toca *No, ya estaba* y no se guarda otra vez. Si de verdad es otro, toca *Sí, guardar otro*.
- ¿Te salió «Las existencias cambiaron» al guardar un recuento? Alguien vendió o ajustó ese artículo después de que tu pantalla leyó las existencias, y todavía no se guardó nada. Si tu conteo ya incluye ese cambio, toca *Dejar en* con tu total. Si contaste antes, toca *Volver a contar*.
- ¿Recibiste mercancía regalada? En *Resumen de existencias*, toca la existencia del producto, elige *Existencias recibidas* y escribe 0 en *Costo unitario*. El costo de su ficha no cambia.
