---
title: Ver lo que llegó después de cerrar una caja en el panel
description: En Cortes de caja › Caja, el corte firmado no cambia; lo que entró a esa caja después se ve debajo, en Llegó después de cerrar, con su total.
product: dashboard
category: caja
task: llego-despues-de-cerrar
requiredPermissions:
  - shifts:read
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 152d895b45f752d57ebc0d25656cb698422e66aa
browserTested: 2026-12-09
keywords:
  - mi corte no cuadra
  - me llegó una venta después de cerrar
  - la tablet estaba sin internet
  - no veo lo que llegó tarde
  - llegó después de cerrar
  - aviso de movimiento después del corte
  - ver el corte
  - caja física
  - turnos de caja
  - cortes de caja
---

## Antes de empezar

*Cortes de caja* sale en *Ventas* si tu negocio usa la caja y tienes permiso para ver cortes de caja. Si una tablet cobra en efectivo sin internet y la caja se cierra antes de que ese cobro llegue, el corte firmado no se toca: el cobro sale aparte, debajo del corte.

## Pasos

1. En *Ventas* › *Cortes de caja*, baja a *Caja*.
2. En *Historial de cajas*, cada fila es un corte con *Fondo inicial*, *Ventas en efectivo*, *Esperado*, *Contado* y *Resultado*. Son los números firmados y no cambian.
3. Debajo de un corte cerrado puede salir *Llegó después de cerrar*: cada renglón dice qué fue (*Venta en efectivo*, *Reembolso en efectivo*, *Entrada de efectivo* o *Retiro de efectivo*), la hora, el aparato y el importe.
4. Si sale *Ver más*, tócalo para cargar los siguientes renglones.
5. Abajo salen *Total que llegó después* y «Con lo que llegó después: sobrante $…» (o faltante): así quedaría la caja sumando eso.
6. En la campana, el aviso «Llegó un movimiento después de firmar el corte» (o «… de cerrar la caja») trae *Ver el corte*: abre esta pantalla con ese corte arriba, en *Corte del aviso*.

## Problemas frecuentes

- También sale al abrir el detalle de un turno ya cerrado. Si un renglón no dice el aparato, es que no se sabe desde cuál se hizo.
- Si el corte no cuadra y luego llegó efectivo cobrado sin internet, el *Resultado* firmado no se corrige solo: revisa la línea «Con lo que llegó después: …», que dice cómo quedaría con ese dinero.
- El aviso de la campana les llega al dueño, al administrador y a quien cerró esa caja. Si al abrirlo sale «Acceso denegado», tu puesto no tiene permiso para ver cortes de caja: pídeselo al dueño o al administrador.
- Si sale «No se pudo cargar el corte del aviso.», toca *Reintentar*.
- En la tablet, *Llegó después* sólo sale en los cortes más recientes (unos 20). En un corte firmado más viejo, la tablet dice «Si a este corte le llegó algo después, se ve en el panel: Cortes de caja › Caja.» (en versiones anteriores, «… Turnos › Caja física.»): se ve aquí, pasando de página en *Historial de cajas*.
- Los cortes de antes de la actualización: si un corte se firmó antes de que existiera *Llegó después de cerrar* y en la primera semana tras la actualización llega tarde un cobro de ese corte, su *Desglose por forma de pago* (en versiones anteriores, *Desglose por método de pago*) en la tablet puede cambiar. Su *Esperado*, *Contado* y *Resultado* no cambian.
