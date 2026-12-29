---
title: Bloqueo de pantalla con PIN en el POS Windows
description: Haz que el POS Windows se tape y pida PIN cuando nadie lo toca; cada quien vuelve a entrar con su propio PIN.
product: windows
category: personal
task: bloqueo-de-pantalla
requiredPermissions: []
versionMin: 2.25.67
sourceRepo: avoqado-android
sourceRef: 76abed4a13263bba5b9baad0bcb0ef46e64fba27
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
  - desbloquear con la huella
  - pon tu dedo o escribe tu PIN
  - el teclado no escribe el PIN
  - no puedo escribir el PIN con el teclado
  - da clic para escribir tu PIN
---

## Antes de empezar

Viene apagado y está en todos los planes. Sólo un administrador o propietario lo prende, lo apaga o le cambia el tiempo, desde el POS o desde el panel (Dispositivos › el aparato › *Seguridad*); los demás lo ven sin poder moverlo. Se tapa sólo la ventana de la caja que usa el personal: la pantalla del cliente y el kiosco nunca se tapan.

## Pasos

1. Para prenderlo: en *Más*, abre *Ajustes* y, en *Este aparato*, *Bloqueo de pantalla*. Prende *Bloquear la pantalla con PIN* y elige en *Se bloquea después de* 1, 2, 5 o 10 min.
2. Si arriba sale «El bloqueo de pantalla está prendido: escribe tu PIN para activarlo en este aparato», da clic en *Escribir PIN*, escribe tu PIN y da clic en *Activar*. Desde ahí el aparato ya se tapa.
3. Si nadie la toca ese tiempo, la caja se tapa con «Pantalla bloqueada» y «Escribe tu PIN». No se tapa con un cobro abierto, una ventana abierta, una cuenta con abono o la máquina de efectivo cobrando.
4. Quien tiene la sesión («Ahora está a nombre de …») escribe su PIN, con clic o con el teclado, y da *Entrar* (o Enter), o pone su dedo si dice «Pon tu dedo o escribe tu PIN»: sigue donde estaba.
5. Otra persona puede escribir su propio PIN y dar clic en *Entrar* (o Enter), o poner su dedo: el aparato queda a su nombre y con sus permisos, igual que con *Cambiar usuario*.
6. Para salir del todo, da clic en *Cerrar sesión*, abajo; siempre está a la vista.

## Problemas frecuentes

- Con la caja tapada, la pistola, Esc y los atajos de la caja no hacen nada: lo que lea la pistola no llega al PIN ni al carrito. Si el teclado de la computadora tampoco escribe el PIN, la caja tiene una versión anterior: escríbelo con clic en el teclado de la pantalla y actualiza la caja.
- Si aparece «PIN incorrecto», vuelve a escribirlo.
- Si con el dedo sale «Hola, {nombre}. Primera vez con tu huella en esta caja: escribe tu PIN», escribe tu PIN y da clic en *Entrar*: desde ahí tu dedo entra solo en esta computadora.
- Si aparece «No pude usar tu huella: escribe tu PIN», cambiaron tu PIN o quitaron tu huella: escribe tu PIN de ahora.
- Si aparece «3 PIN equivocados: espera … s», espera a que acabe la cuenta: mientras, no entra nadie, tampoco quien tiene la sesión.
- Si aparece «Por ahora sólo entra …: hay 1 operación sin enviar» (o «… operaciones sin enviar»), sólo quien tiene la sesión puede entrar; las demás personas, cuando esas operaciones se manden. Desde la versión 2.25.88 casi no sale.
- Si nadie recuerda el PIN, da clic en *Cerrar sesión* y entra con correo y contraseña. El PIN de cada persona lo cambia un administrador en el panel, en el equipo; con internet ya sólo sirve el nuevo.
- Si se tapa mientras alguien la está usando en una ventana (una cita, un aviso, un calendario), la caja tiene una versión anterior: escribe tu PIN, sigues donde estabas, y actualiza la caja.
- Si un producto quedó en el carrito sin cobrar, la caja sí se tapa; al volver a entrar, el carrito sigue igual.
- Si sale «Para activar el bloqueo en este aparato necesitas un PIN: pídeselo a un administrador», quien tiene la sesión no tiene PIN y el aparato no se tapa hasta que tenga uno.
- Si sale «Vuelve a iniciar sesión con tu contraseña en este aparato para activar el bloqueo», da clic en *Cerrar sesión* y entra con correo y contraseña.
- Si sale «Sólo un administrador o propietario puede cambiarlo. Pídeselo, o lo cambian desde el DASHBOARD.», tu rol no puede mover el ajuste.
- Si al minimizar la caja el candado se esconde, vuelve a aparecer al regresar a ella.
- Si sale «Pantalla bloqueada. Da clic para escribir tu PIN.», da clic ahí y escríbelo.
- Si estás en otro programa cuando se bloquea, el candado espera sobre la caja (desde la versión 2.25.88): regresa a ella y escribe tu PIN.
- Si después de entrar otra persona la computadora regresa a iniciar sesión, entra con correo y contraseña.

## Sin internet

- La caja se tapa igual, y quien tiene la sesión entra con su PIN aunque no haya internet; también con su dedo, si ya lo usó una vez en esta computadora.
- Desde la versión 2.25.88 también entra otra persona, si ya había entrado con su PIN en esa computadora. Si sale «Este aparato todavía no conoce tu PIN: la primera vez necesita internet», que entre quien tiene la sesión. En una versión anterior sólo entra quien tiene la sesión: «Sin conexión · por ahora sólo entra …».
- Prender, apagar o cambiar el tiempo necesita internet: sin él sale «Sin conexión: este ajuste se cambia con internet.». Activar el bloqueo con *Escribir PIN* también: «Sin conexión: para activar el bloqueo se necesita internet.».
