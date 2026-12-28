---
title: Aviso de que una impresora de cocina no imprime en el panel
description: Qué quiere decir «Cocina · no imprime desde las …» en el panel web, qué revisar y cuándo se quita.
product: dashboard
category: impresoras
task: aviso-de-impresora-que-no-imprime
requiredPermissions:
  - printers:read
sourceRepo: avoqado-web-dashboard
sourceRef: ef000af211e2267aed6334728a7d12f207590b07
browserTested: 2026-12-22
keywords:
  - aviso rojo en el panel
  - aviso rojo de la impresora
  - no imprime desde las
  - la impresora de cocina no imprime
  - faltan comandas
  - falta 1 comanda
  - no llegó la comanda a cocina
  - lo último que se supo de
  - no sabemos si ya salieron
  - cómo quito el aviso de la impresora
  - el aviso de la impresora no se quita
  - ver comandas
---

## Antes de empezar

El aviso sale arriba de cualquier página del panel cuando una caja mandó comandas y la impresora no las sacó, por ejemplo: «Cocina · no imprime desde las 2:32 p.m.: faltan 2 comandas». No cancela ninguna venta: sólo falta la hoja en cocina. Está en todos los planes y lo ve quien tiene el permiso de ver impresoras (gerentes, administradores y propietarios). Lo reportan las cajas Android y Windows desde la versión 2.25.85.

## Pasos

1. Lee el aviso: dice qué estación no imprime, desde qué hora, cuántas comandas faltan y qué aparato lo reporta.
2. Toca *Ver comandas* para ver el folio, la mesa, la hora y los productos que faltan, y avísale a la cocina.
3. Pide que alguien revise que la impresora esté prendida y con papel, y que ese aparato esté en la misma red.
4. Cuando la impresora responde, las comandas salen solas y el aviso se quita solo en uno o dos minutos. También se quita si en la caja tocan *Ya la canté*.
5. Para ver cómo están configuradas las impresoras, toca *Ver impresoras*.

## Problemas frecuentes

- El aviso rojo no trae botón para quitarlo: se va cuando salen las comandas o cuando en la caja tocan *Ya la canté*. La caja las intenta durante 8 horas; después el aviso se va y hay que reimprimirlas desde la caja.
- Si dice «Lo último que se supo de …», hace más de 10 minutos que ese aparato no manda noticias: lo apagaron, cerraron sesión o no tiene internet, o la computadora donde ves el panel se quedó sin internet (ahí se corrige solo al volver). Pregunta en esa estación si ya salieron y toca *Quitar*.
- Si la impresora sí imprime lo de otras cajas, lo que falla es la red del aparato que lo reporta: revisa que esté en la misma red del local.
- Si la caja no tiene internet, el aviso llega al panel cuando vuelve la red, con la hora en que falló.
- La lista puede incluir algo que ya cancelaron: confírmalo en la caja antes de cantarlo.
- Si la cocina no imprime y el panel no avisa, no quiere decir que todo esté bien: no reportan el POS de iPad ni una caja sin actualizar, y tampoco se avisa de pedidos en línea ni de reparto, de vales de área, de reimpresiones a mano ni de estaciones sin impresora.
