---
title: Bloqueo de pantalla con PIN en el POS Android
description: Haz que el POS Android se tape y pida PIN cuando nadie lo toca; cada quien vuelve a entrar con su propio PIN.
product: android
category: personal
task: bloqueo-de-pantalla
requiredPermissions: []
versionMin: 2.25.67
sourceRepo: avoqado-android
sourceRef: 76abed4a13263bba5b9baad0bcb0ef46e64fba27
deviceTested: 2026-12-01
keywords:
  - bloqueo de pantalla
  - se bloquea la pantalla
  - pantalla bloqueada
  - se tapa la pantalla
  - pide PIN
  - me pide PIN
  - no me deja entrar
  - olvidé mi PIN
  - PIN incorrecto
  - PIN equivocados espera
  - por ahora sólo entra
  - se bloquea mientras la uso
  - se bloquea mientras escribo
  - quitar el bloqueo
  - apagar el bloqueo
  - cerrar sesión
---

## Antes de empezar

Viene apagado y está en todos los planes. Sólo un administrador o propietario lo prende, lo apaga o le cambia el tiempo, desde el POS o desde el panel (Dispositivos › el aparato › *Seguridad*); los demás lo ven sin poder moverlo. Se tapa sólo la pantalla del POS que usa el personal: la pantalla del cliente y el kiosco nunca se tapan.

## Pasos

1. Para prenderlo: en *Más*, toca *Ajustes* y, en *Este aparato*, *Bloqueo de pantalla*. Prende *Bloquear la pantalla con PIN* y elige en *Se bloquea después de* 1, 2, 5 o 10 min.
2. Si arriba sale «El bloqueo de pantalla está prendido: escribe tu PIN para activarlo en este aparato», toca *Escribir PIN*, escribe tu PIN y toca *Activar*. Desde ahí el aparato ya se tapa.
3. Si nadie toca la pantalla ese tiempo, se tapa con «Pantalla bloqueada» y «Escribe tu PIN». No se tapa con un cobro abierto, una ventana abierta o una cuenta con abono.
4. Quien tiene la sesión (la pantalla dice «Ahora está a nombre de …») escribe su PIN y toca *Entrar*: sigue donde estaba.
5. Otra persona puede escribir su propio PIN y tocar *Entrar*: el aparato queda a su nombre y con sus permisos, igual que con *Cambiar usuario*.
6. Para salir del todo, toca *Cerrar sesión*, abajo; siempre está a la vista.

## Problemas frecuentes

- Si aparece «PIN incorrecto», vuelve a escribirlo.
- Si aparece «3 PIN equivocados: espera … s», espera a que acabe la cuenta: mientras, no entra nadie, tampoco quien tiene la sesión.
- Si aparece «Por ahora sólo entra …: hay 1 operación sin enviar» (o «… operaciones sin enviar»), sólo quien tiene la sesión puede entrar; las demás personas, cuando esas operaciones se manden. Desde la versión 2.25.88 casi no sale.
- Si nadie recuerda el PIN, toca *Cerrar sesión* y entra con correo y contraseña. El PIN de cada persona lo cambia un administrador en el panel, en el equipo; con internet ya sólo sirve el nuevo.
- Si se tapa mientras alguien la está usando en el teclado de la pantalla o en una ventana (una cita, un aviso, un calendario), la app tiene una versión anterior: escribe tu PIN, sigues donde estabas, y actualiza la app.
- Si un producto quedó en el carrito sin cobrar, la pantalla sí se tapa; al volver a entrar, el carrito sigue igual.
- Si sale «Para activar el bloqueo en este aparato necesitas un PIN: pídeselo a un administrador», quien tiene la sesión no tiene PIN y el aparato no se tapa hasta que tenga uno.
- Si sale «Vuelve a iniciar sesión con tu contraseña en este aparato para activar el bloqueo», toca *Cerrar sesión* y entra con correo y contraseña.
- Si sale «Sólo un administrador o propietario puede cambiarlo. Pídeselo, o lo cambian desde el DASHBOARD.», tu rol no puede mover el ajuste.
- Si después de entrar otra persona el aparato regresa a iniciar sesión, entra con correo y contraseña.

## Sin internet

- La pantalla se tapa igual, y quien tiene la sesión entra con su PIN aunque no haya internet.
- Desde la versión 2.25.88 también entra otra persona, si ya había entrado con su PIN en ese aparato. Si sale «Este aparato todavía no conoce tu PIN: la primera vez necesita internet», que entre quien tiene la sesión. En una versión anterior sólo entra quien tiene la sesión: «Sin conexión · por ahora sólo entra …».
- Prender, apagar o cambiar el tiempo necesita internet: sin él sale «Sin conexión: este ajuste se cambia con internet.». Activar el bloqueo con *Escribir PIN* también: «Sin conexión: para activar el bloqueo se necesita internet.».
