---
title: Saber qué ventas ya tienen factura y de qué ticket es cada una, en el panel
description: Baja las ventas de un mes con el folio de su factura para tu contador, o busca una factura por su número de ticket.
product: dashboard
category: facturas
task: saber-que-ventas-ya-tienen-factura
requiredPermissions:
  - cfdi:view
  - orders:read
featureCode: CFDI
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: ee1e5097a581d2e3ddf3371f02cb801fc5bb0697
browserTested: 2026-12-31
keywords:
  - qué ticket ya fue facturado
  - lista de ventas facturadas
  - de qué ticket es la factura
  - el PDF de la factura no dice el ticket
  - número de ticket de la factura
  - mi contador hace la factura global
  - tickets facturados en excel
  - buscar factura por ticket
---

## Antes de empezar

Necesitas ver facturas y ver ventas en tu puesto.

## Pasos

1. Para la lista de un mes, abre *Ventas* › *Historial de ventas* y toca *Exportar*.
2. Elige las fechas, deja marcada *Factura del cliente*, escoge *Excel* y toca *Exportar*.
3. En el archivo, *Factura del cliente* trae el folio de la factura de cada venta. Vacía: esa venta no tiene factura de un cliente.
4. Para un solo ticket, abre *Facturación* › *Facturas*, toca la lupa y escribe el número del ticket, el nombre, el RFC o el folio de la factura.
5. Si no sale, toca *Buscar en todas las fechas*: la pantalla empieza en el mes actual y va por la fecha de la factura.
6. Debajo del folio de cada factura sale *Ticket #* con su número; tócalo para abrir la venta.

## Problemas frecuentes

- Si tu contador hace la factura global fuera de Avoqado, le sirve más *Descargar para mi contador*, en *Facturación* › *Configuración* › *Factura global*: trae lo que falta facturar por forma de pago, con su IVA. En este otro archivo, las ventas con *Factura del cliente* ya se facturaron y no van otra vez en la global. Bájalo el mismo día que la haga, porque una venta se puede facturar después.
- Si dice «(en cancelación)», se pidió cancelar esa factura y el SAT todavía no contesta. Que tu contador lo revise antes de sumarla a la global.
- La columna no cuenta la factura global de Avoqado: una venta que ya entró en ella sale vacía.
- Si *Factura del cliente* no sale al exportar, tu puesto no puede ver facturas o tu negocio no tiene facturación.
- Si «No encontramos facturas» con un ticket, busca por el nombre o el RFC del cliente: un ticket impreso sin internet puede traer otro número.
- *Exportar* en *Facturas* baja las facturas del filtro con su ticket, su folio fiscal (UUID), subtotal, impuestos y total.
- El PDF de la factura de una venta dice *Ticket #* con su número; el XML no. La factura global, las notas de crédito y las facturas que ya estaban emitidas tampoco lo dicen.
