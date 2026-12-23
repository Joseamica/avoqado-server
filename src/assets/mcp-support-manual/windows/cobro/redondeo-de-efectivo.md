---
title: Por qué el efectivo sale redondeado en el POS Windows
description: Explica la línea gris «Redondeo …» al cobrar en efectivo en el POS Windows y por qué el cajón no es igual a la venta.
product: windows
category: cobro
task: redondeo-de-efectivo
requiredPermissions:
  - payments:create
money: true
sourceRepo: avoqado-android
sourceRef: 5799db48ffea56d1972a3f0ea33e4c87bdad70e9
deviceTested: 2026-11-28
keywords:
  - redondeo
  - redondeo de efectivo
  - por qué cobró 40 si eran 39.92
  - cobra de más en efectivo
  - cobra de menos en efectivo
  - la línea gris dice redondeo
  - el cambio no da exacto
  - sobrante de centavos en el corte
  - el corte dice redondeo de efectivo
---

## Antes de empezar

Si el negocio prendió el redondeo de efectivo en el panel, el POS Windows cobra el efectivo redondeado al $0.50, sin preguntar. La venta queda exacta (la factura y los reportes por producto usan el total exacto); sólo cambia el efectivo que entra al cajón. La tarjeta se cobra exacta.

## Pasos

1. En el cobro, la fila *Efectivo* enseña lo que hay que pedir y debajo una línea gris, por ejemplo «Redondeo +$0.08 · al $0.50 más cercano» o «Redondeo −$0.42 · hacia abajo».
2. Toca el monto sugerido o *Personalizado*: ya parten de lo redondeado. El total grande de arriba sigue con los centavos de la venta.
3. Al terminar se ve lo cobrado y debajo «Venta $39.92 · Redondeo +$0.08»; el «Cambio: …» ya va sobre lo redondeado.
4. Si tu puesto tiene «Caja», en el corte de caja salen *Ventas en efectivo* (exactas) y *Redondeo de efectivo* aparte; *Efectivo esperado* ya los suma.

## Problemas frecuentes

- Para cambiar o apagar el redondeo, es en el panel: *Configuración* › *Información de la sucursal* › *Información Básica* › *Redondeo de efectivo*. En la caja no se cambia.
- Un abono que no termina de pagar la cuenta se cobra exacto: sólo se redondea el pago en efectivo que la liquida.
- Si redondear dejaría el cobro en $0, se cobra exacto. Un pedido de Rappi «por cobrar» en efectivo también se cobra exacto, y con la máquina de efectivo tampoco se redondea.
- Si al cobrar el sistema corrige un precio y eso cambia el cambio, sale un aviso con el correcto: «Devuelve $X más de cambio.» o «El cambio correcto es $Y: diste $X de más.».
- *Redondeo de efectivo* sale en el corte sólo si tu rol puede ver el efectivo esperado.
- El redondeo existe desde la versión 2.25.64: una versión anterior cobra exacto aunque esté prendido (actualiza la app).

## Sin internet

Se redondea igual sin internet, con el modo que la computadora tenía guardado: al terminar dice «Se sincronizará cuando haya conexión» con lo cobrado y «Venta … · Redondeo …», y el cobro sube después con ese mismo redondeo.
