---
title: Entrar, autorizar y checar con la huella en el POS Windows
description: Pon tu dedo en el lector donde la caja pide tu PIN: Cambiar usuario, la autorización de un gerente, la pantalla bloqueada y el Reloj checador.
product: windows
category: personal
task: entrar-con-la-huella
requiredPermissions: []
versionMin: 2.25.75
sourceRepo: avoqado-android
sourceRef: 76abed4a13263bba5b9baad0bcb0ef46e64fba27
keywords:
  - entrar con la huella
  - entrar con el dedo
  - huella en lugar del PIN
  - pon tu dedo o escribe tu PIN
  - no me reconoce la huella
  - no reconocí tu huella
  - me pide mi PIN la primera vez
  - me pide mi PIN en otra caja
  - me pide PIN aunque me acabo de registrar
  - primera vez con tu huella en esta caja
  - no pude usar tu huella
  - la caja no muestra lo del dedo
  - autorizar con la huella
  - checar con la huella
---

## Antes de empezar

Sirve en una computadora con el lector de huellas conectado, con la caja activada en *Ajustes* › *Lector de huellas* y con tu huella ya registrada por otra persona (ve «Activar el lector de huellas y registrar huellas en el POS Windows»). Está en todos los planes.

Ahí, donde la caja pide tu PIN, arriba del teclado dice «Pon tu dedo o escribe tu PIN». Si no lo dice, esa caja funciona sólo con PIN, como siempre. Tu PIN sigue sirviendo en todos lados.

## Pasos

1. Donde arriba del teclado dice «Pon tu dedo o escribe tu PIN» (*Cambiar usuario*, «Se necesita autorización», «Autorizar retiro», «Pantalla bloqueada» o *Reloj checador*), pon en el lector el dedo registrado.
2. La primera vez en cada caja, también en la que te registraron, sale «Hola, {nombre}. Primera vez con tu huella en esta caja: escribe tu PIN». Escribe tu PIN y confírmalo como siempre.
3. Desde ahí, en esa caja tu dedo hace lo mismo que tu PIN, sin teclear ni dar clic: entra, autoriza o te identifica en el reloj.
4. Si sale «No reconocí tu huella. Intenta otra vez o escribe tu PIN.», vuelve a poner el dedo plano y centrado, o escribe tu PIN.

## Problemas frecuentes

- «Me pide mi PIN la primera vez en otra caja» o «aunque me acabo de registrar»: es normal. Cada caja pide tu PIN una sola vez («Primera vez…»), también la caja donde te registraron. Después ya no.
- «No me reconoce la huella»: usa el mismo dedo que registraste, plano y centrado. Tras 3 intentos fallidos seguidos dice «No reconocí tu huella. Escribe tu PIN (el dedo vuelve en 30 s)» y por 30 segundos no lee el dedo: entra con tu PIN. Si nunca te reconoce, que un gerente quite tu huella y la registre otra vez.
- «No pude usar tu huella: escribe tu PIN»: cambiaron tu PIN o quitaron tu huella. Escribe tu PIN de ahora. Si tu huella sigue registrada, la próxima vez la caja te pide tu PIN una vez más («Tu PIN cambió: escríbelo una vez») y luego el dedo vuelve a entrar; si te la quitaron, pide que te la registren otra vez.
- «La caja no muestra lo del dedo» (sólo sale el teclado): en esa caja falta activar el lector (*Ajustes* › *Lector de huellas* › *Activar en esta caja*), el lector no dice «Conectado» o nadie de la sucursal tiene huella todavía.
- «Me registraron en otra caja y aquí no me reconoce»: con internet, esta caja se entera en un minuto; vuelve a poner el dedo. Sin internet, entra con tu PIN.
- Si con el dedo de un gerente sale «Ese PIN no autoriza «…»» (con la acción que se quería autorizar; en versiones anteriores, «Ese código no autoriza…» o «Ese código tampoco tiene este permiso»), su puesto no puede autorizar eso: que lo haga un administrador o el dueño.

## Sin internet

- El dedo se reconoce sin internet, con la lista de huellas guardada en la caja. En la pantalla bloqueada entra sin internet quien tiene la sesión y, desde la versión 2.25.88, también quien ya había entrado en esta computadora.
- Desde la versión 2.25.88, *Cambiar usuario* también funciona sin internet, con el dedo o con el PIN, si esa persona ya había entrado en esta computadora. Las autorizaciones siguen necesitando internet. El *Reloj checador*, desde la versión 2.25.88, funciona sin internet si ya lo habías usado en esta computadora.
