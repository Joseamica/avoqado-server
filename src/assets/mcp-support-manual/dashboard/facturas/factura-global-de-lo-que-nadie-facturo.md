---
title: Que Avoqado haga la factura global de lo que nadie facturó, en el panel
description: Prende la factura global con todas tus terminales, saca una, sepárala por forma de pago o emite a mano un periodo que ya cerró.
product: dashboard
category: facturas
task: factura-global-de-lo-que-nadie-facturo
requiredPermissions:
  - cfdi:configure
featureCode: CFDI
gateKind: FEATURE
money: true
browserTested: 2026-12-31
sourceRepo: avoqado-web-dashboard
sourceRef: e2f22a1cf549a3f3ee3f6278a1aeeaa58791690c
keywords:
  - factura global
  - factura a público en general
  - publico en general
  - incluir en global
  - una terminal no entra a la factura global
  - puse una terminal nueva y no entra a la global
  - faltan ventas en la factura global
  - no salió la factura global del mes
  - generar factura global ahora
  - mi contador hace la factura global
  - quitar la factura global
  - emitir la global de un mes pasado
  - factura global por forma de pago
  - separar la global en crédito, débito y efectivo
  - el contador quiere una factura global de tarjeta y otra de efectivo
---

## Antes de empezar

Junta en una sola factura a «Público en General» las ventas que ningún cliente facturó. Viene apagada. **Pregúntale antes a tu contador:** si él ya la hace, no la prendas, porque esas ventas se declararían dos veces ante el SAT. Tu RFC necesita su CSD vigente (*CSD activo* en *Emisores*). Necesitas permiso para configurar la facturación y que tu plan incluya facturación.

## Pasos

1. En *Facturación* › *Configuración*, baja a *Comercios*.
2. Si tu terminal dice *Configuración propia*, prende su *Incluir en global*. Deja marcada la casilla de las terminales y canales que no has agregado (si viene vacía, márcala) y toca *Sí, que Avoqado la emita*.
3. Si dice *Igual que tu negocio*, toca *Incluirlos en la factura global*, prende *Incluir en la factura global las terminales y canales que no has agregado* y toca *Guardar emisor*.
4. Listo: la del periodo en curso sale sola en la madrugada después de que termine. Las terminales que pongas después entran solas.

## Problemas frecuentes

- ¿Pusiste una terminal y no entra? Si su recuadro dice «lo cobrado con éstos no entra», toca *Incluirlos en la factura global* (paso 3). Si dice *Falta elegir su RFC*, tienes varios RFC: agrégala en *Agregar comercio* con el suyo y prende su *Incluir en global*.
- No salen solos los periodos que cerraron antes de que la prendieras, cambiaras qué ventas entran o renovaras tu sello, por si tu contador ya los hizo. Si nadie los facturó, en *Periodos de la factura global* toca *Emitir* en ese periodo. Se timbra ante el SAT y no se puede deshacer.
- ¿El periodo dice *Sin timbrar*? Debajo sale el motivo. Corrígelo y toca *Emitir*; si dice «Ya no se reintenta sola», pregunta antes a tu contador si ya facturó esas ventas.
- Si tu factura global es semanal y la semana empezó el mes pasado, un aviso te dice qué día prenderla para no declarar esos días dos veces.
- ¿Faltan ventas? Toca *Ver cuáles* en ese periodo: cada una dice por qué no entró. Lo cobrado sin terminal (efectivo, transferencia, vales) tiene su propio interruptor al editar tu RFC: *Incluir en la factura global las ventas cobradas fuera de la terminal*; el efectivo además necesita *Facturar ventas en efectivo*.
- ¿Tu contador quiere separar crédito, débito y efectivo? Al editar tu RFC, en *¿Cómo sale tu factura global?* elige *Una por forma de pago* y toca *Guardar emisor*. Una venta pagada con dos formas va en la que cubrió más. El periodo que ya empezó a salir no cambia. Si una factura no salió, *Emitir* hace sólo la que falta.
- Para que Avoqado deje de hacerla, apaga *Incluir en global* en cada comercio y, en la ventana, marca la casilla de las que no has agregado. Si también incluías lo cobrado fuera de la terminal, apágalo al editar tu RFC.
- Para sacar una sola terminal, apaga su *Incluir en global* y deja la casilla sin marcar. Si dice *Igual que tu negocio*, agrégala primero en *Agregar comercio*.
- Si un cliente pide su factura y su venta ya iba en la global, factúrala como cualquier otra: Avoqado la saca de la global.
- Si no ves *Configuración* en *Facturación*, a tu usuario le falta el permiso; pídeselo al dueño o a un administrador. Si sale con una corona y dice «Incluido en Premium», el plan del negocio no incluye facturación.
