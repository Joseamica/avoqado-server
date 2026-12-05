---
title: Resolver que no imprima el recibo (app 2.22.5 o anterior) en la terminal PAX
description: Terminal PAX con la app 2.22.5 o anterior: el recibo no imprime por falta de papel, impresora ocupada o caliente, o imprimir apagado.
product: tpv
category: recibos
task: no-imprime
deviceFamily: PAX
requiredPermissions: []
versionMin: 2.12.2
versionMax: 2.22.5
sourceRepo: avoqado-tpv
sourceRef: 031f14db2969606125a4a04c9f8f30bdd402a660
keywords:
  - no imprime
  - no sale el ticket
  - sin papel
  - impresora no funciona
  - no imprime el recibo
---

## Antes de empezar

Si al imprimir sale *No se pudo imprimir*, el cobro sí quedó aprobado: no lo vuelvas a cobrar.

## Pasos

1. Si dice «Sin papel en la impresora. Por favor recarga el papel e intenta de nuevo.», pon un rollo de papel nuevo.
2. Toca *Volver al recibo* y vuelve a tocar *Imprimir*.
3. Si dice «Impresora ocupada» o «Cabezal caliente», espera un momento antes de volver a imprimir.
4. Si en el recibo no sale *Imprimir* y la terminal tiene impresora, entra a *Configuración* y, en *Configuración de Pago*, enciende *Opciones de Recibo*. Hace falta permiso para configurar la terminal.
5. Para probar la impresora sin cobrar, toca *Imprimir Prueba* en *Configuración* (pide el mismo permiso del paso 4).
