---
title: Corregir una propina mal puesta en el POS Android
description: Qué hacer si la propina se cobró de más, de menos o faltó: antes de cobrar se cambia; ya cobrada se arregla con un reembolso, en el POS Android.
product: android
category: cobro
task: corregir-la-propina
requiredPermissions:
  - payments:pos-section
  - payments:refund
money: true
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - corregir la propina
  - pusieron mal la propina
  - me cobraron propina de mas
  - quitar la propina ya cobrada
  - cambiar la propina de una venta
  - editar propina
  - devolver la propina
  - reembolsar solo la propina
  - se les fue un cero en la propina
  - falto poner la propina
  - agregar propina despues de cobrar
  - propina equivocada
---

## Antes de empezar

No se puede cambiar la propina de un cobro ya hecho, ni en el POS ni en el panel, y tampoco reembolsar sólo la propina. Si se cobró de más, devuelves la diferencia con un reembolso.

## Pasos

1. En *Ventas*, abre la venta, mira cuánto se cobró de propina y calcula la diferencia.
2. Toca *Emitir reembolso* y mira si dice *Este cobro fue con tarjeta*. Si lo dice, brinca al paso 5.
3. Si no lo dice, elige *Reembolsos por importe* y escribe sólo la diferencia, no el total.
4. Deja marcado *Incluir propina en el reembolso*, elige el *Motivo del reembolso*, toca *Reembolsar* y entrégale el dinero al cliente. Aquí terminas.
5. Con tarjeta de la terminal, toca *Abrir en la terminal*. Ahí sale el total: en la PAX, toca *Reembolsar*, activa *Reembolso parcial* y escribe la diferencia en *Monto*.
6. Revisa que el botón *Reembolsar* de la terminal diga sólo la diferencia, tócalo y pide la tarjeta con la que pagó.

## Cuidado con la tarjeta

- La caja no le pasa a la terminal el importe que escribiste. Si no activas *Reembolso parcial*, se devuelve todo.
- La Nexgo sólo devuelve el cobro completo. Ahí toca devolver todo y cobrar otra vez con la propina correcta, con el cliente presente.
- No uses el botón *Reembolsar* de la caja para una tarjeta de la terminal: el dinero no regresa a la tarjeta.

## Cómo queda en tus reportes

El reembolso se reparte entre la venta y la propina: el cliente recibe lo correcto, pero la propina no queda exacta. Para que quede exacta, devuelve la venta completa y cóbrala otra vez, sólo cuando el reembolso ya haya quedado.

## Si todavía no cobras

En la pantalla de pago, toca *Propina ✎*, elige otra o *Sin propina* y luego cobra.

## Problemas frecuentes

- Faltó la propina o quedó de menos: no se puede agregar después. No cobres otra vez la venta: el cliente pagaría dos veces.
- «Este cobro ya se hizo: su importe, propina, estado y forma de pago no se corrigen aquí. Para devolver dinero usa Reembolso.»: sale en el panel al editarlo. Usa estos pasos.
- No ves *Emitir reembolso*: pídeselo a un gerente.
- «No se pudo confirmar el reembolso. Antes de repetirlo, revisa en Ventas si ya aparece.»: revisa la venta antes de hacer otro o entregar dinero.
