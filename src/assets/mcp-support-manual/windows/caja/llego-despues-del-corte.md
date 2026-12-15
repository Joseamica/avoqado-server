---
title: Ver lo que llegó después de cerrar la caja en el POS Windows
description: Un cobro que llega después del corte firmado no lo cambia; se ve aparte, en Llegó después, con su total y cómo quedaría la caja.
product: windows
category: caja
task: llego-despues-del-corte
requiredPermissions:
  - payments:read
  - cash-drawer:pos-section
  - payments:create
money: true
versionMin: 2.25.77
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
deviceTested: 2026-12-10
keywords:
  - mi corte no cuadra
  - me llegó una venta después de cerrar
  - la tablet estaba sin internet
  - no veo lo que llegó tarde
  - llegó después
  - el corte cambió
  - cobro sin internet después del corte
  - última actividad
  - me dice que lo vea en el panel
  - corte viejo
  - el total del cierre del día no cuadra
  - turnos caja física
---

## Antes de empezar

*Caja* en *Más* sale a quien su puesto le da «Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño), y no sale si el aparato tiene la caja «Ninguna» en el panel. Si un punto de venta cobra en efectivo sin internet y la caja se cierra antes de que ese cobro llegue, el corte firmado no se toca: el cobro sale aparte, en *Llegó después*.

## Pasos

1. En *Más*, toca *Caja* y luego *Historial*.
2. Toca el corte que quieres revisar para abrir su *Corte de caja*. Si ya lo firmó el servidor, dice «Este corte ya no cambia, aunque después lleguen cobros hechos sin internet.»
3. Baja a *Llegó después*: cada renglón dice qué fue (*Venta en efectivo*, *Entrada de efectivo*, *Retiro de efectivo* o *Reembolso en efectivo*), el importe, la hora y el aparato.
4. Si sale *Ver más*, tócalo para ver los siguientes renglones.
5. Abajo salen el *Total* y «Con lo que llegó después: sobrante $…», «faltante $…» o «sin diferencia»: así quedaría la caja sumando eso.
6. Toca *Imprimir corte*: el papel trae el bloque «LLEGÓ DESPUÉS»; si hay más renglones, dice «Hay más: velos en la pantalla.»

## Problemas frecuentes

- Si el corte no cuadra y luego llegó efectivo cobrado sin internet, el *Sobrante* o *Faltante* firmado no se corrige solo: revisa la línea «Con lo que llegó después: …», que dice cómo quedaría con ese dinero.
- Al cerrar la caja, si otro punto de venta de la sucursal lleva más de un minuto sin conectarse, la hoja dice «Última actividad de …» con el nombre de ese aparato y la hora: lo que ese aparato cobró sin internet puede llegar después del corte.
- El POS trae *Llegó después* sólo de los cortes más recientes del *Historial* (unos 20). En un corte firmado más viejo, debajo de la frase del corte sale «Si a este corte le llegó algo después, se ve en el panel: Cortes de caja › Caja.» (en versiones anteriores: «… Turnos › Caja física.»): lo que le llegue tarde ya no baja al POS. Ábrelo en el panel, en *Ventas* › *Cortes de caja*, sección *Caja*. En los cortes abiertos, parciales o recientes esa línea no sale.
- Los cortes de antes de la actualización: si un corte se firmó antes de que llegara *Llegó después* y en la primera semana tras la actualización llega tarde un cobro de ese corte, su *Desglose por forma de pago* puede cambiar. El *Efectivo esperado*, el *Conteo real* y la diferencia firmados no cambian.
- El efectivo que no entró a ninguna caja (por ejemplo, de un aparato con la caja «Ninguna») no sale en ningún corte: en *Más* › *Cierre del día*, la tabla *Cajas* lo suma en la fila «Sin caja».
- En *Más* › *Cierre del día*, si algo llegó después de cerrar, el *Debe haber* del *Total* es mayor que la suma de las cajas: cada renglón de caja deja su corte como se firmó y el *Total* sí suma lo que llegó después. Para ver qué fue, abre ese corte en *Más* › *Caja* › *Historial*.

## Sin internet

Si cierras la caja sin conexión, el corte no dice *Sobrante* ni *Faltante*: si tu conteo no cuadra con lo cobrado en este aparato dice «Diferencia por confirmar», y si cuadra, *Diferencia* en $0.00. Abajo avisa que sólo cuenta lo cobrado en este aparato; al volver la conexión se calcula sola. *Llegó después* tampoco se actualiza sin conexión: lo nuevo aparece al volver. *Ver más* también necesita conexión.
