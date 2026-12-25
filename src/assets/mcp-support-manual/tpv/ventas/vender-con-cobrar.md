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
sourceRef: 235babb49ea1ac2cccbdd376026cf9971d99f1c0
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
  - la terminal dice no le cobres completo
  - el cliente trae anticipo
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
- *La terminal dice «No le cobres completo»*. El cliente que elegiste ya pagó en línea un anticipo de su cita de hoy, y en *Cobrar* no se descuenta. Toca el carrito: dice de cuánto es y la hora de su cita.
- Con el anticipo, si tienes tablet o el punto de venta en Windows: pide que marquen su llegada y cobra ahí la cuenta que se abre, ya con el anticipo descontado. Esa cuenta no sale en la terminal.
- Con el anticipo, si sólo tienes la terminal: cóbrale sólo lo que falta (de un servicio de $800 con $300 de anticipo, $500) y pide que en el panel, en su cita, contesten «Le cobramos sólo lo que faltaba».
- El aviso del anticipo no bloquea el cobro: si el cliente sólo compra otra cosa, cóbrasela completa. Si ya le cobraste todo, pide que en el panel, en su cita, contesten «Le cobramos todo»: su anticipo se le regresa a su tarjeta. El aviso sólo sale con internet y en la versión más nueva de la app.
- Si aparece «Registra tu entrada» en *Cobrar*, registra tu entrada en la tarjeta de asistencia del inicio.
