---
title: Resolver que no imprima el recibo en la terminal PAX
description: El recibo no imprime en la terminal PAX: falta papel, la tapa está mal cerrada, la impresora está ocupada o caliente, o imprimir está apagado.
product: tpv
category: recibos
task: no-imprime
deviceFamily: PAX
requiredPermissions: []
versionMin: 2.22.6
sourceRepo: avoqado-tpv
sourceRef: 11cb6964d25e77af7ff585adfe8c1e9d78566644
deviceTested: 2026-12-05
keywords:
  - no imprime
  - no sale el ticket
  - sin papel
  - tapa abierta
  - impresora no funciona
  - no imprime el recibo
---

## Antes de empezar

Si al imprimir sale *No se pudo imprimir*, el cobro sí quedó aprobado: no lo vuelvas a cobrar.

## Pasos

1. Si dice «Revisa que la impresora tenga papel y que la tapa esté bien cerrada.», abre la tapa, revisa que haya papel (con el lado que imprime hacia afuera) y ciérrala bien hasta que haga clic.
2. Toca *Reintentar impresión*: imprime el mismo recibo una vez, sin volver a cobrar. Si prefieres hacerlo después, toca *Volver al recibo* y luego *Imprimir*.
3. Si dice «Impresora ocupada» o «La impresora está muy caliente: espera un momento.», espera un momento antes de volver a imprimir.
4. Si en el recibo no sale *Imprimir* y la terminal tiene impresora, entra a *Configuración* y, en *Configuración de Pago*, enciende *Opciones de Recibo*. Hace falta permiso para configurar la terminal.
5. Para probar la impresora sin cobrar, toca *Imprimir Prueba* en *Configuración* (pide el mismo permiso del paso 4).

## Problemas frecuentes

- Si el papel sale en blanco, el rollo está al revés: voltéalo y vuelve a imprimir.
