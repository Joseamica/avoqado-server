---
title: Reimprimir el comprobante de un retiro de efectivo en el POS Android
description: Saca otra vez el comprobante de un retiro (bajada) desde los movimientos de la caja en el POS Android, sin volver a registrar el retiro.
product: android
category: caja
task: reimprimir-un-retiro
requiredPermissions:
  - payments:read
  - cash-drawer:pos-section
  - payments:create
money: true
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
versionMin: 2.25.62
deviceTested: 2026-11-27
keywords:
  - reimprimir retiro
  - reimprimir bajada
  - otra copia del retiro
  - imprimir dos veces el retiro
  - copia del comprobante de retiro
  - se perdió el ticket del retiro
  - ticket de retiro de efectivo
  - egreso
---

## Antes de empezar

Hace falta la caja abierta y una impresora de tickets (o la impresora integrada del aparato). *Caja* en *Más* sale a quien su puesto le da
«Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño).

## Pasos

1. En *Más*, toca *Caja*.
2. En *Movimientos*, busca el retiro (dice *Retiro de efectivo*, con su concepto y la hora).
3. Toca el botón de la impresora a la derecha del importe.
4. Sale el mismo comprobante con la leyenda *REIMPRESIÓN* y aparece *¡Retiro reimpreso!*.

## Importante

- **No vuelvas a hacer el retiro para sacar otra copia:** cada retiro nuevo resta efectivo de la caja y el corte saldría mal.
  Para otra copia usa siempre el botón de la impresora.
- Reimprimir no registra nada ni mueve dinero.
- Si el retiro lo hizo otra caja, o es de antes de esta versión, el comprobante sale sin la línea *Autorizado por*.
- Si dice *No se pudo reimprimir el retiro*, revisa que la impresora esté prendida y con papel, y vuelve a tocar el botón.

## Sin internet

Funciona igual sin conexión: el comprobante se arma con lo que ya está en el aparato.
