---
title: Ver el efectivo que no entró a ninguna caja en el panel
description: Efectivo sin corte lista, por día, los cobros y reembolsos en efectivo que no entraron a ninguna caja, con su total.
product: dashboard
category: caja
task: efectivo-sin-corte
requiredPermissions:
  - shifts:read
  - payments:read
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 152d895b45f752d57ebc0d25656cb698422e66aa
browserTested: 2026-12-09
keywords:
  - qué es Efectivo sin corte
  - efectivo sin corte
  - un cobro en efectivo no quedó en ningún corte
  - efectivo que no entró a ninguna caja
  - sin caja
  - caja ninguna
  - ver el efectivo sin corte
  - mi corte no cuadra
  - me llegó el aviso y ya no veo ese cobro
  - el cobro ya no sale en la lista
  - turnos de caja
  - caja física
---

## Antes de empezar

*Efectivo sin corte* sale en *Ventas* › *Cortes de caja*, al final de *Caja*, si además tienes permiso para ver pagos. Son cobros y reembolsos en efectivo que no entraron a ninguna caja, por ejemplo de un punto de venta que en su ficha tiene la caja «Ninguna». Como no están en ningún corte, no cambian el *Esperado* de ninguna caja.

## Pasos

1. En *Ventas* › *Cortes de caja*, baja hasta *Efectivo sin corte*.
2. En *Día*, elige la fecha. Cada día va de las 4:00 a. m. a las 4:00 a. m. del día siguiente, en la hora de tu negocio.
3. Arriba sale cuántos movimientos hubo ese día y su total.
4. Cada renglón trae *Hora del cobro*, *Tipo*, *Venta* (con su folio y *Ver venta*), *Importe*, *Aparato* y *Cobró*.
5. Si sale *Ver más*, tócalo para cargar los siguientes renglones.
6. En la campana, el aviso «Un cobro en efectivo no quedó en ningún corte» (o «Un reembolso…») trae *Ver el efectivo sin corte*: abre esta lista en el día de ese cobro.

## Problemas frecuentes

- El aviso dice «… no entró a ninguna caja. Revísalo en «Efectivo sin corte», en Cortes de caja. Si después se abre la caja ese mismo día, puede sumarse sola a esa apertura y ya no salir en esa lista.»: esa lista está en *Ventas* › *Cortes de caja*, al final de *Caja*. El botón *Ver el efectivo sin corte* te lleva directo.
- Si te llegó el aviso y ya no ves ese cobro en la lista (con el *Día* del cobro), es que después se abrió la caja ese mismo día y el cobro se sumó solo a esa apertura: ya cuenta en esa caja, no se perdió. Al abrirla en la tablet, la hoja *Abrir caja* lo dice: «Hoy ya se cobraron $… en efectivo en esta caja antes de abrir… Se suman solos».
- En la tablet, en *Más* › *Cierre del día*, ese efectivo se suma en la fila «Sin caja» de la tabla *Cajas*.
- Los avisos les llegan al dueño y al administrador, uno por cobro, sólo si la sucursal ya ha usado caja alguna vez.
- Si no ves *Efectivo sin corte*, tu puesto no tiene permiso para ver pagos; si al abrir el aviso sale «Acceso denegado», no tiene permiso para ver cortes de caja. Pídeselo al dueño o al administrador.
- Si sale «No hay efectivo sin corte en este día.», ese día todo el efectivo entró a alguna caja.
