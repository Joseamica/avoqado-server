---
title: Le cobraron doble a un cliente con tarjeta: cómo comprobarlo en el panel
description: Comprueba si de verdad hay dos cobros antes de devolver nada, y qué hacer si hay dos o si sólo sale uno.
product: dashboard
category: reembolsos
task: le-cobraron-doble
requiredPermissions:
  - payments:read
  - orders:read
  - payments:refund
money: true
browserTested: 2026-12-30
sourceRepo: avoqado-web-dashboard
sourceRef: 680ca4ca190ae36d82312b12a98d99ec8bc74ce9
keywords:
  - le cobraron doble a un cliente con tarjeta
  - cobro doble
  - le cobraron dos veces
  - cobro duplicado
  - me cobraron doble
  - le llegaron dos cargos
  - la tarjeta pasó dos veces
  - cargo duplicado
  - le salen dos cobros en su banco
  - cobré dos veces la misma cuenta
  - el cliente dice que pagó dos veces
  - devolver un cobro doble
  - se cobró doble en la terminal
---

## Antes de empezar

No devuelvas nada hasta ver en Avoqado dos cobros completos de la misma cuenta y ningún reembolso. Si es así, una sola persona devuelve uno solo, en la terminal donde se cobró. Si ya se devolvió algo, aunque sea una parte, o no estás seguro, no devuelvas: escribe *persona* en este chat. Necesitas permiso para ver pagos y ventas y, para devolver, el de reembolsar.

## Pasos

1. En *Ventas* › *Transacciones*, toca las fechas y elige el día del cobro, a la hora de la sucursal. Si fue antes de las 4 a. m., búscalo en el día anterior.
2. En la pestaña *Completadas*, busca los cobros de esa tarjeta: compara la hora, el *Total* y las cuatro últimas cifras, en *Forma de pago*.
3. Abre la venta en *Ventas* › *Historial de ventas* y lee todo lo que sale en *Pagos*: tarjeta, efectivo, abonos y cualquier *Reembolso*.
4. Al *Total* de la venta réstale la *Propina*. Si los *Subtotal* de los cobros, en *Transacciones*, juntos lo suman, se dividió. Si son sólo dos y cada uno lo cubre, sobra uno. Si no, no devuelvas: escribe *persona*.
5. ¿Sobra uno y no hay ningún *Reembolso*? Pregunta si alguien ya lo devolvió o lo intentó. Si nadie, una sola persona lo devuelve en la terminal donde se cobró; ahí se anota solo. Si ya hay uno, no devuelvas más.
6. Abre la venta otra vez: debe salir un solo *Reembolso*, por ese importe. Si la terminal dijo que ya lo devolvió y aquí no sale, no lo repitas: escribe *persona* en este chat.

## Si en Avoqado hay un solo cobro

No vuelvas a cobrar ni devuelvas nada. Es lo que Avoqado tiene anotado hasta ahora: no dice qué es el otro cargo que ve el cliente en su banco, ni prueba que la cuenta quedó pagada. Revisa si el total cuadra con todos sus pagos. Pídele la fecha, la hora, el importe y el número de autorización de los dos cargos y escribe *persona* en este chat para que lo revise el equipo. Si tu cobro trae *Autorización*, sale en *Pagos* › *Mostrar más*.

## Problemas frecuentes

- ¿No sale *Propina* en la venta? No hubo: usa el *Total* tal cual.
- ¿Los dos cobros traen distinta propina? Sólo si en el paso 4 viste que cada uno cubre toda la cuenta, pregúntale al cliente qué importe autorizó, con propina: el del paso 5 es el otro. Si la cuenta se dividió, no devuelvas nada.
- ¿Los dos cobros son de ventas distintas? Abre las dos y compara los productos: pudo comprar dos veces. Si no estás seguro, no devuelvas nada y pregunta a quien cobró.
- En la terminal Nexgo sólo se puede antes de las 11 pm del día de la venta; si cobraste a las 11 pm o después, antes de las 11 pm del día siguiente (hora del centro de México). Pasada esa hora, escribe *persona* en este chat.
- En la PAX, el cliente tiene que acercar o insertar la misma tarjeta.
- ¿La terminal no te deja o te dice que no lo repitas? No lo intentes en otra ni le des efectivo: escribe *persona* en este chat.
- En el panel, *Emitir reembolso* de un cobro de la terminal sólo lo anota: «Aquí sólo se anota el reembolso: a tu cliente no le llega dinero.»
- ¿Ya lo devolviste y arriba de la venta dice «Reembolso parcial»? Puede ser normal: se devolvió uno de los dos cobros. Comprueba en *Pagos* que haya un solo *Reembolso*, por el importe del cobro repetido.
- ¿El cliente se quedó con el producto? Tus existencias no cambian al devolver en la terminal sólo el cobro repetido. Las piezas regresan solas si después devuelves ahí también el otro cobro completo.
- ¿El cliente junta puntos o sellos? Al devolver sólo el cobro repetido, conserva los de su compra. Se le quitan si después devuelves también el otro cobro.
- ¿Pagó en línea y no en la terminal? Sigue la guía para reembolsar un pago en el panel.
