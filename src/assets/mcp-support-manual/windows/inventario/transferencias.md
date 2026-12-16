---
title: Hacer una transferencia de inventario en el POS Windows
description: Crea, envía, completa o cancela una transferencia entre ubicaciones en el POS Windows. Es un registro y no cambia las existencias.
product: windows
category: inventario
task: transferencias
requiredPermissions:
  - inventory:pos-section
  - inventory:create
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
versionMin: 2.25.78
sourceRepo: avoqado-android
sourceRef: 276b0b523210fe37c2e6826390cc6693dc5b0cb4
keywords:
  - transferencia
  - transferir inventario
  - cancelar transferencia
  - enviar transferencia
  - completar transferencia
  - no supimos si se guardó
  - la transferencia no cambió mis existencias
---

## Antes de empezar

La transferencia deja el registro de qué se movió de una ubicación a otra; no suma ni resta existencias. Para mandar mercancía a otra sucursal usa la sección *Traslados*, que es otra. Necesita internet.

## Pasos

1. En *Inventario*, abre *Transferencias*.
2. Toca *Crear transferencia* y elige «Ubicación de origen» y «Ubicación de destino».
3. Toca *+ Agregar producto* (antes *+ Agregar artículo*), marca los productos, toca *Agregar* y ajusta las cantidades.
4. Toca *Crear transferencia*.
5. Abre la transferencia y toca *Enviar*; cuando llegue, ábrela otra vez y toca *Completar*.
6. Para cancelarla, toca *Cancelar transferencia* y confirma en «¿Cancelar la transferencia?»: no se puede deshacer.

## Problemas frecuentes

- Si al enviar, completar o cancelar algo falla, sale el aviso y la pantalla se vuelve a leer con el estado actual.
- Si aparece «No supimos si se guardó: revisa la lista antes de repetirlo.», no la repitas todavía: mira en la lista si ya quedó o si ya cambió de estado.
- Si aparece «La transferencia ya está «Cancelado»…» u otro estado, alguien la cambió antes: la pantalla se pone al día con su estado actual.
- Si la sección sale con candado, hace falta el Plan Premium.
- Si las existencias no cambiaron al tocar *Completar*, es lo esperado: la transferencia es sólo un registro.

## Sin internet

- Si aparece «Sin conexión: las transferencias necesitan internet.», no se guardó nada: inténtalo de nuevo cuando haya conexión.
