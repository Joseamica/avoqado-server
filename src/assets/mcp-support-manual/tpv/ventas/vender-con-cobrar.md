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
sourceRef: 89c05dfbb493983286f308ef9b60c99b750e38c8
keywords:
  - vender productos
  - carrito
  - agregar producto
  - cobrar
  - se borró la venta
  - descartar y salir
  - la terminal dice no le cobres completo
  - el cliente trae anticipo
  - bajó de precio
  - se puso un descuento solo
  - no se puso la hora feliz
  - catálogo
  - teclado
  - turnos de caja
  - botón de atrás
  - la cuenta no cuadra con la terminal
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
- *Se puso un descuento solo*, como «Hora feliz (20 %) −$10.00»: lo marcó el dueño. En el carrito, toca *Quitar* junto al descuento (desde la versión 2.25.4). El bote de basura quita el producto.
- *No se puso la hora feliz*: entra al agregar el producto en su día y hora, desde la versión 2.25.4. Si es nueva, toca ⟳.
- *La terminal dice «… bajó de precio: ahora cuesta …»*. Lo cambiaron en el panel con el producto ya en la cuenta: el total ya trae el precio de hoy; revísalo y toca *Cobrar* otra vez. Si subió no avisa: se cobra el precio que ya veías. En versiones anteriores sale «La cuenta no cuadra con la terminal»: vuelve a armarla y actualiza la app.
- *La terminal dice «No le cobres completo»*. El cliente que elegiste ya pagó en línea un anticipo de su cita de hoy (o su depósito al reservar: en ese caso dice «depósito», y se hace lo mismo), y en *Cobrar* no se descuenta. Toca el carrito: dice de cuánto es, la hora de su cita y qué hacer.
- Con el anticipo, pide que marquen su llegada y cobra su cuenta en *Cuentas por cobrar*, en el inicio de la terminal, ya con el anticipo descontado. Si tu terminal no la tiene, actualiza la app o cóbrala en la tablet o en Windows.
- *La terminal dice «No cobres aquí la cita de …»*. Su cuenta ya está abierta, con el anticipo descontado: cóbrala en *Cuentas por cobrar* (o en *Mesas*, si es de una mesa; sin ese botón, donde atienden las mesas).
- *La terminal dice «La cita de … de hoy ya se cobró.»*. Su cuenta ya está pagada: si es la que estás cobrando, quítala de esta venta. Si se la reembolsaron, cobra sólo lo que le devolvieron.
- En restaurantes, bares y cafeterías, desde la versión 2.25.4, estos avisos dicen «reserva» en vez de «cita»: son los mismos y se hace lo mismo.
- Con el anticipo, si nadie puede marcar su llegada: cóbrale lo que falta (de un servicio de $800 con $300 de anticipo, $500) y pide que en el panel, en su cita, contesten «Le cobramos sólo lo que faltaba».
- El aviso del anticipo no bloquea el cobro: si el cliente sólo compra otra cosa, cóbrasela completa. Si ya le cobraste todo, pide que en el panel, en su cita, contesten «Le cobramos todo»: su anticipo se le regresa a su tarjeta. El aviso sólo sale con internet y en la versión más nueva de la app.
- Si aparece «Registra tu entrada» en *Cobrar*, registra tu entrada en la tarjeta de asistencia del inicio.
