---
title: Contar la existencia del inventario en el POS Windows
description: Haz un conteo completo o de algunos artículos en el POS Windows, revisa las diferencias y confírmalo para ajustar el inventario.
product: windows
category: inventario
task: contar-existencia
requiredPermissions:
  - inventory:read
  - inventory:create
  - inventory:update
  - inventory:adjust
  - inventory:pos-section
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
keywords:
  - conteo de inventario
  - contar existencia
  - inventario físico
  - conteo cíclico
  - conteo completo
  - ajustar inventario
  - no deja agregar artículos al conteo
  - no me deja empezar otro conteo
  - el conteo cambió en el servidor
  - no me salen los conteos
  - no aparecen los artículos del inventario
  - dice que no hay artículos
---

## Antes de empezar

*Inventario* sale a quien su puesto le da «Entrar a «Inventario» en el punto de venta» y «Ver inventario» (de fábrica: gerente, administrador y dueño; antes de la 2.25.81, sólo por puesto). Los conteos dependen del plan: sin él, *Conteos* sale con candado.

## Pasos

1. En *Inventario*, abre *Conteos* y toca *Contar existencia*.
2. En *Tipo de conteo*, elige *Conteo completo* o *Conteo cíclico*; en el cíclico, toca *Agregar artículos* y elige cuáles.
3. Escribe cuánto hay de cada artículo y toca *Siguiente artículo*; en el último, toca *Revisar conteo*.
4. Revisa *Esperado*, *Contado* y *Diferencia*; si quieres, toca *Agregar nota*.
5. Toca *Confirmar* para ajustar el inventario con lo contado.

## Problemas frecuentes

- Si sales a media captura, pregunta «¿Qué hacemos con este conteo?»: *Guardar el avance* lo deja en esta computadora y lo sigues después con *Continuar*.
- *Descartar el conteo* borra lo contado en esta computadora y no se puede deshacer; si ya contaste algo, pide confirmarlo con *Descartar el conteo*. Si el conteo ya existía en el servidor, también pide cancelarlo allá; sin conexión, ese pedido queda guardado en la computadora.
- Si aparece «Tienes un conteo sin terminar en este aparato…», termina o descarta ese conteo antes de empezar otro.
- Si aparece «El conteo cambió en el servidor. Tu avance se conserva en este aparato.» o «Este conteo ya se cerró desde otro aparato. Lo que contaste aquí se conserva sólo para consulta.», lo que contaste aquí ya no se aplica: queda sólo para consulta. Al salir, toca *Seguir viendo*, *Salir y conservar para consulta* o *Descartar lo que conté aquí*; este último pide confirmar, borra lo contado sólo en esta computadora (no cancela nada en el servidor) y funciona también sin conexión.
- Si al empezar otro conteo aparece «Tienes un conteo en este aparato que ya no se puede seguir. Ábrelo y descártalo para empezar otro.», abre ese conteo y toca *Descartar lo que conté aquí*; después ya puedes empezar otro.
- Si aparece que un artículo «no entró al conteo», ese artículo no se ajusta en el inventario.
- Si aparece «No se aplicó» junto a un producto, ese producto no cambió en el inventario: debajo dice si hay que volver a contarlo o si lo resuelve el dueño en el panel.
- Si aparece «No se pudo comprobar si todo se aplicó…», no repitas el conteo: con conexión, abre ese conteo en *Conteos* y revisa si algún producto dice «No se aplicó».
- Si al seguir un conteo que ya estaba en *Conteos* aparece «A este conteo ya no se le pueden agregar artículos. Para contar otro artículo, crea un conteo nuevo.», cuenta los artículos que ya trae; para contar otro, termina este conteo y empieza uno nuevo con *Contar existencia*.
- Si aparece «Este conteo ya se descartó y se cancelará en cuanto haya conexión. Para contar, crea un conteo nuevo.», ese conteo ya no se sigue: empieza otro con *Contar existencia*.

## Sin internet

- Si aparece «Sin conexión: el conteo quedó guardado en este aparato. Confirma cuando vuelva la red.», toca *Confirmar* otra vez cuando vuelva la conexión.
- Si sale «Sin conexión: los conteos aparecerán al recuperar la conexión.» en *Conteos* o «Sin conexión: la lista aparecerá al recuperar la conexión.» en *Descripción general*, no se borró nada: aparecen solos al volver la conexión. Mientras, no sale *Contar existencia*.
