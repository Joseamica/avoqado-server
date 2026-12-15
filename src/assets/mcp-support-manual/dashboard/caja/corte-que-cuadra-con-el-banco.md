---
title: Prender el corte que cuadra con el banco en el panel
description: Haz que el corte de caja separe lo que te deposita Avoqado de lo que se registró a mano, para compararlo con tu banco.
product: dashboard
category: caja
task: corte-que-cuadra-con-el-banco
requiredPermissions:
  - venues:update
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: c1496d157bb199a6654ccdcac3b2dbaafdb1d005
browserTested: 2026-12-15
keywords:
  - el corte no cuadra con el depósito
  - el corte no cuadra con el banco
  - me depositaron menos que el corte
  - tarjeta contada dos veces
  - tarjeta de crédito duplicada en el corte
  - separar la terminal de avoqado en el corte
  - otra terminal en el corte
  - uber eats sale como otros en el corte
  - corte que cuadra
---

## Antes de empezar

Cambia cómo sale el corte de caja en el POS de Android y Windows: en *Efectivo*, *Lo deposita Avoqado* y *Otras formas de pago*, cada una con su nombre. Las ventas, los cobros y los reportes del panel no cambian. Viene apagado y está en todos los planes. Para moverlo necesitas permiso para editar la configuración del local; sin él, la tarjeta dice «Necesitas permiso para actualizar la configuración del local.».

## Pasos

1. En *Configuración*, en *Esta sucursal*, entra a *Información de la sucursal* › *Información Básica*. La tarjeta *Corte que cuadra con el banco* está debajo de *PIN de gerente*.
2. Prende el interruptor; se guarda solo. Si sale «Corte que cuadra activado», ya quedó.
3. En la caja, saca el corte en *Más* › *Caja*: el *Desglose por forma de pago* ya sale separado.
4. Compara *Lo deposita Avoqado* con tu banco: es lo cobrado con tus terminales de Avoqado y en línea, antes de comisiones; el depósito llega menor por la comisión.

## Qué va en cada parte

- *Efectivo*: lo cobrado en efectivo, igual que antes. El *Efectivo esperado* se calcula igual.
- *Lo deposita Avoqado*: lo que cobró la terminal de Avoqado o un cobro en línea. Llega a tu banco después, ya sin la comisión.
- *Otras formas de pago*: lo que la caja registró a mano, como *Tarjeta (otra terminal)*, Uber Eats o vales. Ese dinero no lo deposita Avoqado.
- Las propinas salen separadas en las mismas tres partes.

## Problemas frecuentes

- Si una venta se cobró con *Pago rápido* en la terminal y se cerró otra vez en la caja con *Tarjeta de crédito*, sale en las dos partes: la que llega al banco es la de *Lo deposita Avoqado*. Para que no se repita, cobra esa cuenta una sola vez.
- Un corte ya cerrado sale siempre como se cerró, aunque después muevas el interruptor.
- El POS de Android o Windows separa el corte desde la versión 2.25.81; uno anterior lo saca como antes hasta que se actualice. El POS del iPad todavía no lo separa.
- Sin conexión, el corte sólo enseña el efectivo: vuelve a abrirlo con conexión para ver las otras partes.
- Si sale «No se guardó el cambio», el interruptor regresa a como estaba: vuelve a intentarlo.
- Si sale «No pudimos confirmar el cambio», se perdió la conexión: cuando vuelva, recarga la página y revisa cómo quedó.
