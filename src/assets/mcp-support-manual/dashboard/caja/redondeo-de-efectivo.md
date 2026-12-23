---
title: Prender el redondeo de efectivo en el panel
description: Elige si el POS redondea al $0.50 los cobros en efectivo (hacia abajo, al más cercano o hacia arriba) y qué cambia en la caja y en los reportes.
product: dashboard
category: caja
task: redondeo-de-efectivo
requiredPermissions:
  - venues:update
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: c1496d157bb199a6654ccdcac3b2dbaafdb1d005
browserTested: 2026-11-28
keywords:
  - redondeo
  - redondeo de efectivo
  - redondear centavos
  - no tengo monedas de centavos
  - quiero cobrar sin centavos
  - por qué cobró 40 si eran 39.92
  - cobra de más en efectivo
  - cobra de menos en efectivo
  - sobrante de centavos en el corte
  - faltante de centavos en el corte
  - el efectivo no cuadra con la venta
---

## Antes de empezar

El redondeo sólo cambia lo que se cobra **en efectivo** en el POS (Android y Windows), al $0.50. La venta, la factura y los reportes por producto quedan exactos; la diferencia se anota aparte como *Redondeo de efectivo*. La tarjeta y la terminal de cobro cobran exacto. Viene apagado y está en todos los planes. Para cambiarlo necesitas permiso para editar la configuración del local; sin él, la tarjeta dice «Necesitas permiso para actualizar la configuración del local.».

## Pasos

1. En *Configuración*, en *Esta sucursal*, entra a *Información de la sucursal* › *Información Básica*. La tarjeta *Redondeo de efectivo* está debajo de *Corte que cuadra con el banco*.
2. Elige una opción: *Apagado* (se cobra exacto), *Hacia abajo* ($39.92 → $39.50), *Al más cercano* ($39.92 → $40.00) o *Hacia arriba* ($39.92 → $40.00).
3. Revisa la vista previa: dice cuántos de tus cobros en efectivo de los últimos 30 días tenían centavos y cuánto habría sido la diferencia con esa opción. Es aproximada.
4. Toca el *Guardar* de la tarjeta (no el de arriba de la página). Si sale «Redondeo de efectivo guardado», ya quedó; el POS lo toma solo al actualizar su configuración.

## Cómo se ve después

- En el POS, debajo de *Efectivo* sale una línea gris como «Redondeo +$0.08 · al $0.50 más cercano», y al terminar «Venta $39.92 · Redondeo +$0.08».
- En el corte de caja del POS, en el turno de caja del panel, en el detalle del pago y en el *Resumen de ventas* sale *Redondeo de efectivo* aparte: el cajón tiene la venta más ese ajuste.
- El ticket digital trae el total exacto, el renglón *Redondeo* y lo pagado en efectivo.

## Problemas frecuentes

- *Hacia arriba* enseña el aviso «Subir el cobro sin preguntarle al cliente puede causar quejas ante Profeco.». La decisión es del negocio.
- *Guardar* sale apagado mientras la opción elegida sea la que ya está guardada.
- Si sale «No se guardó el cambio», la tarjeta regresa a la opción que estaba guardada: vuelve a elegir y toca *Guardar*.
- Si la vista previa dice «No se pudo calcular con tus cobros.», toca *Reintentar*; puedes guardar aunque no salga.
- Un abono que no termina de pagar la cuenta se cobra exacto: sólo se redondea el pago en efectivo que la liquida.
- Si redondear dejaría el cobro en $0, se cobra exacto.
- El POS de Android o Windows redondea desde la versión 2.25.64; uno anterior cobra exacto hasta que se actualice. El POS del iPad todavía no redondea: cobra exacto. Conviene prenderlo cuando todas las cajas del negocio tengan la 2.25.64 o más nueva.
