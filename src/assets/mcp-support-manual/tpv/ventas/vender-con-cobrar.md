---
title: Vender productos con Cobrar en la terminal
description: Arma una venta en Cobrar con productos del catálogo o con un monto escrito, revisa el carrito y pasa al cobro desde la terminal.
product: tpv
category: ventas
task: vender-con-cobrar
requiredPermissions:
  - payments:create
versionMin: 2.7.1
sourceRepo: avoqado-tpv
sourceRef: 7810f438f2fdbe991f425903b941e67a7db20449
keywords:
  - vender productos
  - carrito
  - agregar producto
  - catálogo
  - cobrar
  - teclado
  - turnos de caja
  - se borró la venta
  - botón de atrás
  - descartar y salir
---

## Antes de empezar

*Cobrar* sale en el inicio salvo que el negocio lo apague para la terminal.

## Pasos

1. En el inicio, toca *Cobrar*.
2. Para vender productos, abre *Todos los productos* y toca cada uno. Si el producto pide opciones, elígelas y toca *Agregar al carrito*.
3. Para cobrar un monto suelto, en *Teclado* escribe el monto con centavos (para $50.00 teclea 5000) o toca un monto rápido, y toca *+*.
4. Toca *Cobrar* abajo (dice el total): se abre el carrito, donde cambias cantidades o quitas productos.
5. En el carrito, toca *Cobrar* con el total y sigue con el cobro.

## Problemas frecuentes

- Si aparece «Abre la caja primero» en *Cobrar*, abre la caja en *Caja* (en versiones anteriores, *Turnos de caja*).
- *Salí de Cobrar y se borró la venta*. Con productos en el carrito, la flecha y el botón de atrás del aparato preguntan antes de salir: toca *Volver al carrito* para seguir o *Descartar y salir* para borrar esa venta. En versiones anteriores, el botón de atrás del aparato salía sin preguntar y la venta se perdía: vuelve a agregar los productos y actualiza la app.
- Si aparece «Registra tu entrada» en *Cobrar*, registra tu entrada en la tarjeta de asistencia del inicio.
