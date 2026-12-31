---
title: Corregir una propina mal puesta en el POS Windows
description: Qué hacer si la propina se cobró de más, de menos o faltó: antes de cobrar se cambia; ya cobrada se arregla con un reembolso, en el POS Windows.
product: windows
category: cobro
task: corregir-la-propina
requiredPermissions:
  - payments:pos-section
  - payments:refund
money: true
deviceTested: 2026-12-30
sourceRepo: avoqado-android
sourceRef: 47370de614b7b633f72a993cbb69b37137c57c1b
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
2. Toca *Emitir reembolso*, elige *Reembolsos por importe* y escribe sólo la diferencia, no el total. Si el cliente pagó con tarjeta en la terminal, brinca al paso 5.
3. Deja marcado *Incluir propina en el reembolso* y elige el *Motivo del reembolso*. Si sale *Reembolsar con*, mira qué dice: «Saldo a favor» y «Regresar a la tarjeta» (la de regalo) se abonan solos.
4. Toca *Reembolsar*. Con «Saldo a favor» o «Regresar a la tarjeta» no entregues dinero. Si no, cuando la venta ya muestre el reembolso, dáselo por el medio con que pagó o el que elegiste. Aquí terminas.
5. Si cobró una Nexgo, no sigas: sólo devuelve todo (lee abajo). Si fue una PAX, toca *Abrir en la terminal* y elige la que cobró. Si ahí no sale la diferencia, lee abajo cómo ponerla.
6. Antes de tocarlo, comprueba que el botón *Reembolsar* de la terminal diga exactamente la diferencia. Luego pide la tarjeta con la que pagó.

## Cuidado con la tarjeta

- Si la caja dice «Abierta en la terminal con» la diferencia, la PAX ya la trae puesta. Si no dice importe, o dice «Ojo: la terminal no confirmó el importe», la caja o la terminal es una versión anterior: en la PAX, si ves ese cobro, toca *Reembolsar*, activa *Reembolso parcial* y en *Monto* deja sólo la diferencia. Si no lo cambias, se devuelve todo.
- La Nexgo sólo devuelve el cobro completo, en la misma terminal que cobró, con permiso para reembolsar y antes del corte de las 11 de la noche (hora del centro). Después, la devolución se gestiona con soporte de AngelPay.
- Si en la terminal sale «Solo administradores pueden procesar reembolsos», te falta el permiso ahí: pídeselo a un gerente.
- Si en la Nexgo devolviste todo, no cobres otra vez hasta confirmar que la devolución quedó y acordar con el cliente el nuevo importe.
- No uses el botón *Reembolsar* de la caja para una tarjeta de la terminal: el dinero no regresa a la tarjeta.
- ¿Pagó con tarjeta en la terminal y no sale *Abrir en la terminal*? En *Motivo del reembolso* elige *Cargo accidental* y en *Reembolsar con* cambia *Saldo a favor* por la tarjeta.

## Cómo queda en tus reportes

El reembolso se reparte entre la venta y la propina: el cliente recibe lo correcto, pero la propina no queda exacta. No devuelvas toda la venta para cobrarla otra vez sólo por ese dato: tus existencias podrían bajar dos veces.

## Si todavía no cobras

En la cuenta de una mesa, toca *Propina ✎* o *+ Agregar propina*, elige otra o *Sin propina* y luego cobra. En *Cobrar* ese botón no sale: cierra la pantalla de pago con la ✕, toca *Cobrar* otra vez y elige otra propina.

## Problemas frecuentes

- Faltó la propina o quedó de menos: no se puede agregar después. No cobres otra vez la venta: el cliente pagaría dos veces.
- «Este cobro ya se hizo: su importe, propina, estado y forma de pago no se corrigen aquí. Para devolver dinero usa Reembolso.»: sale en el panel al editarlo. Usa estos pasos.
- No ves *Emitir reembolso*: pídeselo a un gerente.
- «No se pudo confirmar el reembolso. Antes de repetirlo, revisa en Ventas si ya aparece.»: no entregues dinero ni hagas otro hasta revisar la venta. Si sale *Confirmar estado*, tócalo.
