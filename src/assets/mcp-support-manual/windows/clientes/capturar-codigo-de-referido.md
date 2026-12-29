---
title: Capturar el código de quien recomendó al cliente en el POS Windows
description: En el carrito de Cobrar, escribe el código de referido de quien recomendó al cliente nuevo para darle su descuento de primera compra.
product: windows
category: clientes
task: capturar-codigo-de-referido
requiredPermissions:
  - referral:read
featureCode: REFERRAL_PROGRAM
gateKind: FEATURE
money: true
versionMin: 2.22.2
sourceRepo: avoqado-android
sourceRef: c33c4c0dabb83030a177b9dccbdaae324c28e572
deviceTested: 2026-11-25
keywords:
  - código de referido
  - me recomendó alguien
  - código de recomendación
  - descuento por referido
  - el código no funciona
  - cliente recurrente
  - referido sin internet
---

## Antes de empezar

La sección «¿Te recomendó alguien?» sale en el carrito de *Cobrar*. Viene en el plan Pro: sin él, dice «Esta función es parte del plan Pro…». El programa de referidos se prende en el panel, en *Clientes* › *Programa de Referidos*. Si la ventana está angosta, toca antes *Ver carrito*.

## Pasos

1. Con los productos en el carrito, elige al cliente nuevo: arriba del carrito toca *Agregar cliente* y búscalo o créalo.
2. En «¿Te recomendó alguien?», escribe el código que te da el cliente en *CÓDIGO*.
3. Toca *Validar*.
4. Si es correcto, sale «Referido por …» y «Se aplicó …% de descuento». Cobra la venta como siempre.
5. Para quitarlo antes de cobrar, toca *Quitar*.

## Problemas frecuentes

- Si dice «Selecciona un cliente primero para usar un código de referido.», agrega primero al cliente a la venta.
- «Código no encontrado»: no existe ese código; revisa que esté bien escrito o toca *Intentar otro código*.
- «No puedes referirte a ti mismo»: el código es del mismo cliente que elegiste.
- «Cliente recurrente»: ese cliente ya compró antes y el código es para su primera compra. Si sale el botón *Forzar atribución (próximamente)*, no funciona: es de la versión 2.25.87 o anterior.
- «Programa inactivo»: el negocio no tiene prendido el programa de referidos o lo pausó.
- «No se pudo validar el código»: revisa la conexión e intenta de nuevo o usa otro código. Validar necesita internet.
- Si el internet se va después de validar, cobra normal en efectivo: el descuento se queda. Desde la versión 2.25.88, quien recomendó también suma cuando la venta sube sola; antes, no se le contaba.
