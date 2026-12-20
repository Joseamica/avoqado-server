---
title: Usar el premio de sellos sin escanear la tarjeta, buscando al cliente por nombre, en el POS Android
description: Si el cliente no trae su tarjeta digital, elígelo por nombre o teléfono en Cobrar y toca «🎁 1 premio por cobrar» bajo su nombre.
product: android
category: lealtad
task: premio-de-sellos-sin-escanear
requiredPermissions:
  - loyalty:read
featureCode: LOYALTY_PROGRAM
gateKind: FEATURE
money: true
versionMin: 2.25.81
sourceRepo: avoqado-android
sourceRef: 09dd4dce3d3e5bc4ac4ecfe1e1ffcc7b7850079e
deviceTested: 2026-12-16
keywords:
  - premio de sellos sin escanear
  - no trae su tarjeta digital
  - el cliente no tiene su celular y quiere su premio
  - canjear premio buscando por nombre
  - canjear premio por teléfono
  - elegí al cliente y no sale el premio
  - premio por cobrar
  - leyendo su premio
  - no se pudo leer su premio
---

## Antes de empezar

Es en *Cobrar*, desde la versión 2.25.81. Sirve cuando el cliente no trae su tarjeta digital. En versiones anteriores el premio sólo sale al escanear la tarjeta (ver «Aplicar el premio de la tarjeta de sellos al cobrar en el POS Android»). El premio necesita internet.

## Pasos

1. En el carrito toca *Agregar cliente* y elige al cliente por su nombre o teléfono.
2. Si tiene un premio de sellos sin usar, bajo su nombre sale «🎁 1 premio por cobrar» (o «🎁 2 premios por cobrar»). Tócalo.
3. Sale el mismo aviso que al escanear: «🎁 Tiene un premio por cobrar: …». Toca *Aplicar …*.
4. En el carrito sale «Premio: …». Cobra la venta como siempre. Se usa un premio por venta.

## Problemas frecuentes

- Elegiste al cliente y no sale el renglón: no tiene premios sin usar (junto a su nombre dice cuántos sellos lleva), la venta ya trae un premio puesto, ya se cobró una parte, es la cuenta de una mesa, trae vales o sólo lleva «Otro importe».
- Al tocarlo el aviso sólo dice su avance y *Listo*: ese premio ya se usó, por ejemplo en otra caja.
- El aviso dice «Leyendo su premio…»: puede tardar hasta 10 segundos con internet lento. Si no quieres esperar, ciérralo con la ✕ y cobra; esa venta sale sin el premio y el premio se queda en la tarjeta del cliente.
- Sale «No se pudo leer su premio»: toca *Entendido* y vuelve a tocar el renglón, o escanea la tarjeta del cliente. La venta sigue igual.

## Sin internet

- Al tocar el renglón sale «Sin conexión» («El premio necesita internet. Toca otra vez cuando vuelva la red. La venta sigue igual.»): toca *Entendido* y cobra sin el premio, o espera a que vuelva la red. El premio no se pierde.
- Si elegiste al cliente cuando ya no había internet, junto a su nombre dice «Sellos: sin conexión» y el renglón del premio no sale.
