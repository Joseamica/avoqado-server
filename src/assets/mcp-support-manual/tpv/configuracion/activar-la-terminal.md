---
title: Activar la app con el código de activación en la terminal
description: Activa la terminal con el código de 6 caracteres que pide el administrador, escribiéndolo o leyendo su código QR.
product: tpv
category: configuracion
task: activar-la-terminal
requiredPermissions: []
versionMin: 2.7.1
sourceRepo: avoqado-tpv
sourceRef: 2d2ee4b9ad3f9de01b643bb1ebfe1e3b21088cee
keywords:
  - activar terminal
  - código de activación
  - terminal nueva
  - número de serie
  - terminal desactivada
  - activar la terminal sin código
  - activar la terminal a distancia
  - hay algo pendiente de la sucursal anterior
---

## Antes de empezar

La terminal pide *Activar Terminal* mientras no está activada. El código se pide desde el panel; la terminal enseña su *Número de Serie*.

## Pasos

1. En *Activar Terminal*, escribe el *Código de Activación* de 6 letras y números.
2. Toca *Activar Terminal*. Cuando queda activada, la terminal pasa a *Ingresa tu PIN*.
3. Para leer el código QR en vez de escribirlo, toca el botón del QR que está arriba del *Número de Serie* y apunta la cámara al código QR del panel.
4. Si sale *Configuración Pendiente*, revisa el internet y toca *Reintentar*.

## Problemas frecuentes

- Si no tienes el código, un dueño con varias sucursales puede activarla desde el panel, sin escribir nada: toca el nombre de la sucursal, elige *Todas mis sucursales* o su negocio, abre *Dispositivos*, toca la terminal y luego *Activación Remota*. La terminal pasa sola a *Ingresa tu PIN*; si está apagada, entra así al encenderla.
- Si *Activación Remota* sale apagado, ahí mismo dice por qué. Si le falta su *Número de Serie*, agrégalo o usa un código.
- Si aparece «Código de activación expirado. Solicita uno nuevo desde el dashboard.», pide un código nuevo.
- Si aparece «Código de activación incorrecto. Verifica e intenta nuevamente.», revisa el código y escríbelo otra vez.
- Si aparece «Este código QR es para otro terminal.», usa el código QR de esta terminal: debe traer su mismo *Número de Serie*.
- Si aparece «Terminal no registrada. Contacta al administrador.», avisa al administrador del negocio.
- Si aparece «Terminal bloqueada por demasiados intentos fallidos. Contacta soporte.», pide ayuda al equipo de Avoqado.
- Si sale «Hay algo pendiente de la sucursal anterior» (desde la versión 2.25.4), la terminal guarda cobros, devoluciones u otros movimientos de la otra sucursal. Toca *Ahora no* y lee el aviso. Si termina en «si en una hora dice lo mismo.», déjala prendida y con internet: lo sube y se pasa sola. Si no, avisa a Avoqado para resolverlo allá. Con *Activar de todas formas* se pasa y eso se queda guardado en la terminal: no lo cobres ni lo devuelvas otra vez.
