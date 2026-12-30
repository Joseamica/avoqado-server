---
title: Revisar por qué una receta no descuenta sus ingredientes en el panel
description: Qué revisar en el panel cuando vendes un producto con receta y no bajan sus ingredientes en el inventario.
product: dashboard
category: inventario
task: por-que-una-receta-no-descuenta
requiredPermissions:
  - menu:read
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 553e2c1be6ee5916e91dd386955b5d36455dd351
keywords:
  - receta no descuenta
  - no baja el inventario
  - no se descuentan los ingredientes
  - rastrear por receta
  - ingrediente en negativo
  - inventario en negativo
  - el extra no baja su ingrediente
  - el modificador no descuenta el ingrediente
  - el modificador no cambia el ingrediente de la receta
  - baja la leche normal aunque eligen otra
---

## Antes de empezar

El inventario es para los negocios que tienen incluida la función de inventario. Necesitas permiso para ver el menú: de ahí salen los productos. Para *Recetas* también necesitas permiso para ver el inventario, y para crear la receta, permiso para crear en él. Para cambiar el producto necesitas permiso para editar el menú.

## Pasos

1. En *Inventario* › *Recetas*, busca el producto. Si en su renglón sale *Agregar Receta* en lugar de *Editar*, todavía no tiene receta: créala.
2. Abre el producto en *Productos*, dentro del menú de tu catálogo (su nombre cambia según tu giro, por ejemplo *Menú*, *Catálogo* o *Productos/Servicios*), y entra a la pestaña *Inventario*.
3. En *Seguimiento de Inventario*, elige *Rastrear por receta* y toca *Guardar*.

## Problemas frecuentes

- Con *No rastrear inventario*, las ventas del producto no descuentan su receta.
- Con *Rastrear por cantidad*, la venta descuenta las piezas del producto, no los ingredientes de su receta.
- Si el producto llevaba *Rastrear por cantidad*, al tocar *Agregar Receta* sale «¿Cambiar a Receta?»: con *Sí, cambiar* deja de contarse por piezas (su historial se conserva) y luego se abre la receta. Para eso necesitas permiso para editar el inventario.
- Si no encuentras el producto en *Recetas*, revisa directo su pestaña *Inventario* (pasos 2 y 3).
- Si un ingrediente no alcanzaba, la venta lo descuenta igual y el ingrediente queda en negativo (por ejemplo, −200 g). No es un error: falta registrar lo que entró. Registra la compra o haz un conteo, y lo que entre cubre primero lo que faltaba.
- Si lo que no baja es el ingrediente de un extra (modificador), abre ese extra en su grupo de modificadores. Si junto a *Unidad* sale en rojo que «no se convierte a la del ingrediente», está en otro tipo de medida (por ejemplo, mililitros de algo que se guarda en kilos) y por eso no descuenta: elige otra unidad, revisa la cantidad y guarda.
- Si un modificador cambia un ingrediente por otro (por ejemplo, leche de almendra en lugar de la normal) y sigue bajando el de la receta: en *Recetas*, toca *Editar*, quita ese ingrediente y agrégalo otra vez con *Ingrediente Variable* prendido y su *Grupo de Modificadores Vinculado*. Ahí sólo salen los grupos con un modificador en modo *Sustitución* y su ingrediente.
