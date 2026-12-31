---
title: Ver cuánto vendiste por canal y por tipo de pedido en el panel
description: En el Resumen de Ventas, cuánto entró por mostrador, mesas, tienda en línea, ligas, Rappi o Uber, y lo cobrado por adelantado que no es venta.
product: dashboard
category: reportes
task: ver-ventas-por-canal
requiredPermissions:
  - reports:read
sourceRepo: avoqado-web-dashboard
sourceRef: 96774286b4980dc67afd95cc987c081fd354d397
keywords:
  - cuánto vendí por rappi
  - cuánto vendí en línea
  - ventas por canal
  - ventas de la tienda en línea
  - ventas de uber eats
  - para llevar
  - a domicilio
  - ventas de entrega
  - ventas para recoger
  - paquetes vendidos en línea
  - depósitos de reservas
  - no aparecen los paquetes
  - pagado en línea
  - ya lo habías recibido
  - el neto cobrado no cuadra con las ventas
---

## Antes de empezar

Necesitas permiso para ver reportes. *Ventas por canal* viene en todos los planes; con el plan Gratis el reporte enseña sólo el día de hoy. Sólo sale sin filtros: con un *Comercio* elegido o un método en *Filtrar por*, el reporte cuenta cobros y no cuentas.

## Pasos

1. En *Reportes* › *Resumen de Ventas*, baja a *Ventas por canal*.
2. En *Por canal* ves cuánto entró por *Mostrador*, *Mesas*, *Tienda en línea*, *Ligas de pago*, *Rappi*, *Uber Eats* y los demás, con ventas netas, propinas, comisiones y *Neto cobrado*.
3. Toca *Por tipo de pedido* para verlo como *En el local*, *Para llevar*, *Entrega*, *Recoger*, *Registro directo* o *Cobro de un monto*.
4. La fila *Total* da lo mismo que el resumen de arriba.
5. Debajo de *Ganancia neta*, *Paquetes vendidos en línea* y *Depósitos de reservas* dicen lo que cobraste por adelantado. No son venta ni entran a *Neto cobrado*.

## Problemas frecuentes

- *Mesas* son las cuentas que tenían mesa; las demás de la caja, la terminal o la tablet salen en *Mostrador*.
- Un cobro rápido (un monto tecleado en la terminal) sale en *Cobro de un monto*, no en *Para llevar*.
- Un paquete que vendiste en la caja ya está en tus ventas; *Paquetes vendidos en línea* sólo cuenta los que se compraron en línea.
- *Depósitos de reservas* junta los que pagaron en línea y los anticipos que dejaron en la caja; resta los que devolviste en el periodo y dice cuántos se cobraron.
- Cuando la clienta llega y su cuenta se abre con el depósito ya puesto («Pagado en línea»), esa cuenta es venta de su canal ese día, pero lo pagado en línea no entra a su *Neto cobrado*: ya salió en *Depósitos de reservas* el día que se pagó. Lo dice una nota debajo de la tabla y, en el resumen de arriba, el renglón *Ya lo habías recibido*.
