---
title: Qué hacer cuando tu puesto no tiene el permiso «Cobrar» en la terminal
description: Por qué «Pago rápido», la tarjeta y el efectivo salen en gris con «Sin permiso «Cobrar»», y cómo se cobra entonces.
product: tpv
category: cobro
task: sin-permiso-de-cobrar
requiredPermissions: []
money: false
versionMin: 2.22.6
sourceRepo: avoqado-tpv
sourceRef: f2ffda8c102df89375830f3040a2f249c1e945d8
deviceTested: 2026-12-05
keywords:
  - no me deja cobrar
  - sin permiso cobrar
  - tu puesto no puede cobrar
  - pago rápido en gris
  - la tarjeta sale en gris
  - no puedo cobrar con tarjeta
  - no puedo cobrar en efectivo
---

## Antes de empezar

Cobrar con tarjeta o en efectivo pide el permiso «Cobrar» en el puesto de quien está en la terminal. Sin él, la terminal lo dice antes de pedir la tarjeta: no se cobra nada.

## Pasos

1. Si en el inicio *Pago rápido* sale en gris con «Sin permiso «Cobrar»», tu puesto no puede cobrar.
2. Si al elegir cómo pagar, o al cobrar una mesa, sale «Tu puesto no puede cobrar. Pide a alguien con el permiso «Cobrar» que cobre.», no se pidió la tarjeta ni se cobró nada.
3. Para que cobre otra persona, toca el engrane y *Cambiar usuario*, y que entre con su PIN alguien que sí tenga el permiso «Cobrar».
4. Si tu puesto sí debe cobrar, pide a quien administra el negocio que se lo active en Roles y permisos; luego vuelve al inicio de la terminal para que lo tome.

## Problemas frecuentes

- Si te acaban de quitar o devolver el permiso, la terminal puede tardar unos minutos en enterarse: volver al inicio lo actualiza.
- Si un cobro con tarjeta ya lo aprobó el banco y en ese momento faltaba el permiso, el cobro sí quedó registrado y al dueño le llega un aviso.
