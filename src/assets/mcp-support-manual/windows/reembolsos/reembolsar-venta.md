---
title: Reembolsar una venta en el POS Windows
description: Reembolsa una venta cobrada desde Ventas en el POS Windows, por productos o por importe.
product: windows
category: reembolsos
task: reembolsar-venta
requiredPermissions:
  - payments:pos-section
  - payments:refund
money: true
versionMin: 2.25.32
sourceRepo: avoqado-android
sourceRef: 47370de614b7b633f72a993cbb69b37137c57c1b
deviceTested: 2026-11-18
keywords:
  - reembolso
  - reembolsar
  - devolver dinero
  - devolución
  - emitir reembolso
  - reembolsar el cobro por servicio
  - cancelar cobro
  - devolver con
  - reembolso sin confirmar
  - confirmar estado
  - la app ya ajustó este pedido
  - cobré de más
  - devolver una parte
  - la terminal no confirmó el importe
  - propina de más
  - el producto no regresó al inventario
  - no regresaron las existencias
---

## Antes de empezar

*Emitir reembolso* sale si tienes permiso para reembolsar. Si no, y el negocio usa PIN de gerente, al tocarlo lo pide.

## Pasos

1. En *Ventas*, toca la venta y luego *Emitir reembolso*.
2. Elige *Reembolsar productos* y marca los productos (si uno tiene varias piezas, se marcan todas; ajústalas con *Menos* y *Más*), o *Reembolsos por importe* y escríbelo.
3. Si sale *Reabastecer existencias*, marca sólo los productos que sí regresaron al inventario. Vale al reembolsar aquí; si lo terminas en la terminal, lee abajo.
4. Si sale *Incluir propina en el reembolso*, revísala: marcada, también se devuelve propina, y puede venir ya marcada. En *Motivo del reembolso*, elige el motivo.
5. Si sale *Reembolsar con*, elige el medio. Si dice *Este cobro fue con tarjeta*, toca *Abrir en la terminal* y termínalo ahí. Si es sólo una parte, revisa que la terminal abra con ese importe: lee cómo, abajo.
6. Si no, toca *Reembolsar* con el importe. Ya quedó cuando la venta lo muestra en *Reembolsos*. Si sale «Reembolso completado» o «registrado», toca *Listo*.

## Problemas frecuentes

- El importe del producto ya trae su parte del cobro por servicio en porcentaje. El de monto fijo se devuelve por importe; y si ya regresaste servicio por importe, lo demás también. Si sale «El importe supera lo disponible», escribe uno menor.
- Si la cuenta se pagó con varios cobros, elige el producto desde cualquiera: un solo reembolso dice cuánto sale de cada uno. Lo de una tarjeta de la terminal se reembolsa allá, completo y con su propina: toca *Abrir en la terminal*, una a la vez. Aquí se descuenta solo; si pregunta «¿Fue por este producto?», contesta, y toca *Reembolsar* por lo que falta. Si sale «Lo elegido suma…», ya no queda tanto por devolver: quita productos o, si tu versión no reparte, actualiza la app.
- Para devolver una parte a la tarjeta, elige aquí el importe o los productos y toca *Abrir en la terminal*. Si la caja dice «Abierta en la terminal con» tu importe, la PAX ya lo trae puesto. Si no dice importe, o dice «Ojo: la terminal no confirmó el importe», la caja o la terminal es una versión anterior: en la PAX, si ves ese cobro, activa *Reembolso parcial*, borra el importe que ya aparece en *Monto*, escribe el correcto y revisa que *Reembolsar* diga eso. Si dice «No confirmes nada ahí», actualiza la app de la terminal y vuelve a intentarlo. La Nexgo sólo devuelve todo, en el mismo equipo y antes del corte de las 11 pm (hora del centro); después, con soporte de AngelPay.
- Si reembolsaste en la terminal y el producto no regresó al inventario: al devolver sólo una parte, lo que marcaste en *Reabastecer existencias* no se suma: si tu puesto tiene «Inventario», súmalo en *Inventario*; si no, pídeselo a un gerente. Al devolver toda la venta regresa solo, lo marques o no; si algo no volvió, descuéntalo ahí.
- Si la terminal dice «Solo administradores pueden procesar reembolsos», pídeselo a un gerente.
- Si dice «Esto sólo lo registra…» o «…aquí sólo queda registrado.», el dinero lo devuelves tú por ese medio. Lo pagado en Uber Eats, Rappi u otra app lo devuelve la app, no tú: si no lo hace, que el cliente lo pida ahí.
- Un pedido en línea con tarjeta se reembolsa en el panel, en *Ventas* › *Historial de ventas*.
- En un pedido de Uber Eats, si sale «La app ya ajustó este pedido…» o «Ese producto ya lo retiró la app…», ese descuento entra solo, no lo repitas. Si al día siguiente no aparece, reintenta. Si descontó otro producto, elígelo en *Reembolsar productos*; si no se puede, escribe *persona*.
- Reembolsar en efectivo lo que no se pagó así pide otro permiso: debajo de *Reembolsar con* dice cómo lo autoriza un gerente.

## Sin internet o si no contesta

«Reembolsando…» no deja salir hasta saber cómo quedó: con internet lento, hasta un minuto.

- «El reembolso no se hizo»: lee por qué. Sin internet, espera a que vuelva y repítelo.
- «Reembolso sin confirmar»: quizá sí se hizo. No entregues el dinero ni hagas otro. Con internet, toca *Confirmar estado* en esa venta; puede otra persona con permiso. Mientras, *Emitir reembolso* y *Cambio* están en gris.
- «…la venta ya tiene otro»: revísala, alguien ya reembolsó.
- «…se abrió en la terminal y todavía puede salir»: termínalo allá. Si lo cancelaron, espera 3 minutos.
