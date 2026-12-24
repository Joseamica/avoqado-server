---
title: Inscribir a una persona en una clase en el POS Windows
description: Agrega a un cliente o invitado a una clase desde el Calendario del POS Windows, usando su paquete si tiene o cobrándole.
product: windows
category: reservas
task: inscribir-a-una-clase
requiredPermissions:
  - reservations:read
  - reservations:create
  - customers:read
featureCode: RESERVATIONS
gateKind: FEATURE
versionMin: 2.25.87
sourceRepo: avoqado-android
sourceRef: 05ab465b504e6a747a922abdacdc20925f8e1ec2
keywords:
  - inscribir a una clase
  - agregar alumna a la clase
  - anotar a alguien en la clase
  - agregar asistente
  - no se descontó su paquete
  - usar su paquete
  - no tiene paquete vigente
  - ya estaba en esta clase
  - ya se descontó esta clase
  - inscribir y cobrar
  - quitar a alguien de la clase
  - sesión llena
  - no se pudo confirmar
---

## Antes de empezar

*Calendario* sólo sale cuando en esta computadora se activaron las reservas (en *Más*, *Reservaciones* y luego *Activar reservas*) y el plan las incluye.

## Pasos

1. En *Calendario*, toca la clase y abre la pestaña *Asistentes*.
2. Toca *Agregar asistente*. Si son varias personas con el mismo cliente, sube *Lugares*.
3. En *Cliente existente*, escribe su nombre en *Buscar cliente*. Si no es cliente tuyo, usa *Invitado* y escribe su *Nombre*.
4. En su renglón se tocan los íconos, no el nombre: el + (*Solo inscribir*) aparta su lugar, y el de billetes (*Inscribir y cobrar*) además te lleva a *Cobrar*.
5. Si tiene un paquete que sirve para esa clase, se usa solo: sale «¡Asistente agregado!» con «Se usó 1 clase de…» y cuántas le quedan, y no hay nada que cobrar.

## Su paquete

- Si tiene varios, se usa el que vence primero.
- Para no usarlo (una clase de cortesía, o si prefiere pagar ésta), apaga *Usar su paquete* antes de tocar el + o los billetes. Sólo sale en las clases que se venden con paquetes; una clase gratis no gasta ninguno. A un *Invitado* no se le usa.
- «<nombre> ya tiene su lugar» con «No tiene un paquete vigente para esta clase.»: quedó inscrito y falta cobrarle. Toca *Cobrar*, o *Ahora no* para cobrarle después: esa clase se agrega entonces a mano en *Cobrar*, como cualquier servicio. Con *Inscribir y cobrar* no sale: pasa directo a *Cobrar*.
- El mismo aviso con otra razón (no le alcanzan las clases, vence antes de esa clase, o es *Ilimitado* y son varios lugares): quedó inscrito, pero su paquete no la cubrió. Sale con los dos botones, antes de cobrarle.
- «¿Ya se descontó esta clase?»: a ese cliente ya le descontaron una clase a mano hace poco. Si fue por ésta, toca *Sí, sólo apartar su lugar*: no se descuenta otra. Si fue por otra, toca *No, usar su paquete*.

## Problemas frecuentes

- «<nombre> ya estaba en esta clase»: ya tenía su lugar y no se descontó nada. Toca *Entendido*. Si viene con alguien más, toca *Agregar otro lugar*.
- Si ese aviso dice «no se ve su pago», pregúntale: si no ha pagado, toca *Entendido* y cóbrale la clase en *Cobrar*. No toques *Agregar otro lugar*, porque le apartarías dos.
- Si dice que quedó en «No se presentó» y sí llegó, no lo inscribas otra vez: en la lista de asistentes toca *Sí llegó*. Si vino de TotalPass o Wellhub, ese botón no sale y su falta no se corrige: no hace falta agregarle otro lugar.
- «Apartó su lugar en línea y no lo ha pagado»: ese lugar se libera solo si no paga. Si está contigo, toca *Agregar otro lugar* y sigue igual.
- *Sesión llena*: ya no hay lugares. Alguien con permiso puede subir la capacidad en *Editar*.
- Si te equivocaste de persona, tócale el ícono de quitar en la lista y confirma *Quitar*. Si la inscribiste tú hace menos de 15 minutos, su clase del paquete regresa completa. Después de eso, regresa según las reglas de cancelación del negocio.
- Mientras inscribe no se puede salir de la clase ni cambiar de pestaña. Con el internet lento puede tardar hasta medio minuto.
- Si te pide el PIN de un gerente, tu puesto no tiene el permiso para crear reservas. Un gerente puede ponerlo ahí mismo, o se activa en el panel.
- En una versión anterior a la 2.25.87, inscribir desde aquí no usa el paquete: canjéalo en su ficha, en *Membresías*.

## Sin internet

- Inscribir necesita internet. Si sale «Sin conexión, intenta de nuevo», no se inscribió a nadie ni se descontó nada.
- Si sale «No se pudo confirmar», no llegó la respuesta. Toca *Intentar otra vez*: si la primera sí quedó, no se inscribe ni se descuenta dos veces.
