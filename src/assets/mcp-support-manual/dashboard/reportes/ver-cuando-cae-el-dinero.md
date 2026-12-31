---
title: Ver cuándo se estima que te depositan los cobros con tarjeta en el panel
description: En Reportes › Saldo Disponible ves una estimación, no un depósito confirmado, de cuánto y qué día te caen tus cobros con tarjeta.
product: dashboard
category: reportes
task: ver-cuando-cae-el-dinero
requiredPermissions:
  - settlements:read
featureCode: ADVANCED_REPORTS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: f40f157b4e8665ca85f3cac996e3b8e850918677
keywords:
  - cuándo me cae el dinero
  - cuándo me depositan
  - en cuántos días me pagan
  - depósito
  - liquidación
  - saldo disponible
  - depósito negativo
  - devolví una venta y sigue en camino
  - por qué me depositan menos
  - faltan por descontar
---

## Antes de empezar

*Saldo Disponible* sale en *Reportes* si tienes permiso para ver liquidaciones, y se abre cuando tu negocio ya tiene aprobada su verificación. Si tu plan no lo incluye, la pantalla sale borrosa con «Esta función es parte del plan …». Todo lo que muestra es estimado: ninguna fecha es un depósito confirmado por el banco.

## Pasos

1. En *Reportes* › *Saldo Disponible*, mira *Tu próximo depósito*: cuánto se estima que te cae y qué día. Si sale *En camino*, es lo que todavía falta por depositarte.
2. En *Cuándo cae (semana)* cada día dice cuánto cae en tu banco. Cambia de semana con las flechas y toca un día para ver la comisión y lo que recibes.
3. En *Desglose por Tipo de Tarjeta*, *Liquidación* dice los días (hábiles o naturales) que tarda cada tarjeta; el efectivo dice *Inmediato*. En el teléfono sale bajo el nombre: «Llega en 1 día háb.».
4. Para un cobro en particular, toca *Simular Transacción*, llena *Monto de Transacción*, *Tipo de Tarjeta* y *Fecha de Transacción*, y toca *Calcular Liquidación*.
5. Para bajar el detalle, toca *Descargar reporte*, elige *Transacciones* o *Dispersiones* (un renglón por día de depósito), las fechas y el formato, y toca *Descargar*.

## Problemas frecuentes

- El efectivo no sale en *Cuándo cae (semana)*: ya está en tu mano. Lo ves en la pestaña *Efectivo*.
- *Tu próximo depósito* sólo cuenta cobros con tarjeta que procesó Avoqado: una venta con la terminal de otro banco o por transferencia no sale ahí.
- Si devolviste un cobro con tarjeta, se descuenta del depósito del día en que lo devolviste, no del de la venta. Si ese día devolviste más de lo que vendiste, sale en negativo en *Cuándo cae (semana)*.
- «Ya trae descontados … de devoluciones o comisiones anteriores»: el importe que ves arriba ya lleva esa resta; no la vuelvas a hacer.
- «Faltan por descontar … de devoluciones o comisiones. Se restarán de tu próximo depósito»: devolviste más de lo que te iba a caer y todavía no hay otro depósito de dónde restarlo. Ya cuenta los cobros que ves en la semana.
- Un pago en línea (liga de pago o tu tienda) cuenta en *En camino* 7 días y luego sale solo. Es un estimado, puede caerte antes o después: Stripe o Mercado Pago te lo deposita directo, por eso aquí no trae día. La fecha exacta está en tu cuenta de Stripe o Mercado Pago.
- Si debajo del desglose dice «No incluye … transacciones (por ejemplo, pagos en línea)…», la tabla no las reparte por tipo de tarjeta, pero sí cuentan en tu saldo.
- Las *Comisiones Estimadas* del simulador son un porcentaje aproximado, no tu tarifa; la comisión de tus cobros sale en la columna *Comisiones* de *Desglose por Tipo de Tarjeta*, en pantalla ancha.
- Si el simulador dice «No se encontró configuración de liquidación para este tipo de tarjeta…», no hay reglas de depósito cargadas para ese tipo de tarjeta o para el negocio.
