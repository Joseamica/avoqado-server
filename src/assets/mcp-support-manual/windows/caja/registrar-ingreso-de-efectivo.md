---
title: Registrar una entrada de efectivo en el POS Windows
description: Registra en la caja del POS Windows el efectivo que entra al cajón sin ser una venta.
product: windows
category: caja
task: registrar-ingreso-de-efectivo
requiredPermissions:
  - payments:create
  - cash-drawer:pos-section
  - payments:read
money: true
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
deviceTested: 2026-11-18
keywords:
  - ingreso de efectivo
  - meter dinero a la caja
  - pay in
  - fondo
  - entrada de efectivo
  - ingreso
  - registrar ingreso
---

## Antes de empezar

Hace falta la caja abierta. *Caja* en *Más* sale a quien su puesto le da «Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño).

## Pasos

1. En *Más*, toca *Caja*. Si la ventana está angosta, toca luego *Caja actual*.
2. Toca *Entrada* (en versiones anteriores, *Ingreso*).
3. En *Registrar entrada de efectivo*, escribe el *Monto ($)*, una *Nota (opcional)* si quieres, y toca *Confirmar*.

## Sin internet

Sin conexión, el ingreso queda guardado en la computadora y se envía solo cuando vuelve la conexión.
