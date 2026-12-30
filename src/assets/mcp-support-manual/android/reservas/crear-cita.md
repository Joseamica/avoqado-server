---
title: Crear una cita en el POS Android
description: Agenda una cita con su cliente, servicio, fecha y hora desde el Calendario del POS Android.
product: android
category: reservas
task: crear-cita
requiredPermissions:
  - reservations:read
  - reservations:create
  - customers:read
  - menu:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 64aa8bc7210aa3a8c5a3d467bb3409411bc69c77
deviceTested: 2026-12-26
keywords:
  - crear cita
  - agendar cita
  - nueva reserva
  - reservar
  - apartar horario
  - crear cita sin internet
  - no me sale el calendario
  - no aparece calendario en la otra tablet
  - se quitó el calendario al cerrar sesión
  - activar reservas
  - no me deja activar las reservas
  - no me deja crear la cita sin internet
  - no sabemos si se creó
  - ya se había mandado con otros datos
  - la cita salió dos veces
  - puede que esta cita ya exista
  - cita duplicada
  - ya hay una cita
  - crear otra
  - el calendario sale vacío
  - el calendario sale en blanco
  - no me salen las citas en el calendario
  - no tienes permiso para ver el calendario
  - pedir pin de gerente en el calendario
  - no se pudo cargar el calendario
  - no se pudieron cargar las clases
  - sin actualizar desde
  - no aparece una cita nueva en el calendario
  - no encuentro a un cliente
  - no hay clientes registrados
  - no cargan los clientes
  - reservar mesa sin servicio
  - no tengo servicios y no me deja reservar
  - crear reserva
  - registrar sin reserva
  - la mesa sale ocupada
  - qué mesas están libres a esa hora
  - no me deja poner la mesa en la reserva
  - no me sale la alumna al buscar
  - buscar cliente no lo encuentra
  - la cita sale de 60 minutos
  - cuánto dura la cita
  - la duración del servicio cambió
  - no están entre los horarios disponibles
  - no está libre a las
  - no pudimos comprobar los horarios
  - la persona ya está ocupada a esa hora
  - el profesionista no está disponible en ese horario
---

## Antes de empezar

*Calendario* sólo sale si el plan incluye las reservas y están activadas: en *Más*, *Reservaciones*, toca *Activar reservas*. Desde la versión 2.25.88 basta activarlas una vez para todas las cajas de la sucursal; antes, en cada una.

## Pasos

1. En *Calendario*, toca el botón *Crear* (el +) o un horario libre, y luego *Crear cita* (en restaurantes, bares y cafeterías, desde la versión 2.25.88, *Crear reserva*).
2. Toca *Seleccionar cliente* y elige al cliente.
3. Toca *Seleccionar servicio* y elige el servicio. Para reservar una mesa no hace falta: ahí dice *Servicio (opcional)*.
4. En *Fecha y hora*, elige el día y un horario disponible; si hace falta, completa los *Detalles*.
5. Toca *Crear*: sale «¡Cita creada!» o, en restaurantes, bares y cafeterías, «¡Reserva creada!» (antes de la versión 2.25.88, siempre «¡Reserva creada!»).

## Problemas frecuentes

- No te sale *Calendario*: desde la versión 2.25.88 sale solo en los negocios de citas (estéticas, spas, gimnasios, consultorios, veterinarias) y en los que ya tienen reservas o clases, y se queda al cerrar sesión. Si no sale, toca *Activar reservas* o prende *Calendario en la caja* en el panel, en *Reservaciones* › *Ajustes*: ahí mismo se quita. En una versión anterior hay que activarlo en cada caja y se quita al cerrar sesión: actualiza la app.
- Al tocar *Activar reservas*: «Sin conexión…» pide internet; «Sólo quien puede cambiar los ajustes de las reservas las activa. Pídeselo a tu gerente.», que entre un gerente; «No se pudo confirmar…», tócalo otra vez: no se duplica nada.
- No te sale alguien que sí es tu cliente: con internet, *Buscar cliente* encuentra a cualquiera del negocio por nombre, teléfono o correo. En una versión anterior a la 2.25.87 sólo busca entre los 50 clientes dados de alta más recientemente: actualiza la app; mientras, créale la cita desde el panel. No lo des de alta otra vez: quedaría repetido.
- «No pudimos cargar los clientes.»: el internet falló; toca *Reintentar*. En una versión anterior a la 2.25.88 dice «No hay clientes registrados» aunque sí tengas: cierra el formulario y ábrelo otra vez con internet. No los des de alta de nuevo.
- «50 de 120: escribe más para afinar»: hay más personas con ese texto. Escribe también su apellido o su teléfono.
- «Sin conexión: buscando sólo entre los clientes guardados en este aparato» o «No se pudo buscar en el servidor: mostrando sólo los clientes guardados en este aparato»: que no salga no quiere decir que no exista. Búscalo otra vez cuando vuelva el internet.
- Si *Crear* no se prende, arriba dice qué falta, por ejemplo «Elige el cliente y el servicio para crear la cita».
- Reservar mesa sin elegir servicio: se puede desde la versión 2.25.88 en los giros de comida y bebida (restaurante, bar, cafetería, panadería, antro). En los demás giros se elige un servicio; si tu negocio es de comida y te lo sigue pidiendo, puede estar dado de alta con otro giro. La mesa se aparta el tiempo que dicen los ajustes de reservaciones; si al tocar *Crear* sale «No pudimos ver cuánto tiempo apartar. Toca «Crear» otra vez.», el internet está lento: tócalo otra vez. Si ya habías elegido un servicio, en *Servicio* toca *Sin servicio*. En una versión anterior *Crear* no se prende sin servicio: actualiza la app; mientras, haz la reserva desde el panel. En estéticas, spas, gimnasios y consultorios el servicio siempre es obligatorio.
- Desde la versión 2.25.88, «Las 12:00 no están entre los horarios disponibles.» (con la hora que elegiste) avisa antes de guardar: casi siempre, la persona que elegiste en *Detalles* ya está ocupada a esa hora; también sale si es fuera de tu horario o ya está lleno. Elige otra hora u otra persona. Es sólo un aviso y *Crear* sigue prendido; si de verdad está ocupada, al tocarlo sale «El profesionista no está disponible en ese horario» y no se guarda. Al *Editar* una cita y pasársela a alguien ocupado dice «Ana no está libre a las 12:00.». En una versión anterior te enteras hasta guardar.
- «Revisando qué horarios están libres…»: espera unos segundos; las horas que ves todavía no están revisadas. «No pudimos comprobar los horarios. Al guardar se revisa si la hora está libre.»: falló el internet; toca *Reintentar*.
- Cuánto dura la cita: lo que dura el servicio cuando lo eliges; si la cambiaron en el panel con la cita ya abierta, elige otra vez el servicio y sale la nueva. Desde la versión 2.25.88, uno sin duración propia dura la *Duración predeterminada* de los ajustes de reservaciones del panel; si su duración no aparece o al tocar *Crear* sale «No pudimos ver cuánto tiempo apartar. Toca «Crear» otra vez.», el internet está lento: tócalo otra vez. En una versión anterior se guarda de 60 minutos o, si tu negocio agenda por personal, sale siempre «La duración del servicio cambió. Elige un horario disponible nuevamente.»: actualiza la app; mientras, crea la cita desde el panel.
- «La duración del servicio cambió. Elige un horario disponible nuevamente.»: alguien cambió la duración mientras creabas la cita. Toca *Entendido*, toca la fecha y elige otra vez la hora (mientras, *Crear* sale en gris) y toca *Crear*.
- Si sale «Horario lleno», *Sobre-agendar* la agenda de todos modos.
- Elegir mesa, en *Detalles*: desde la versión 2.25.88 cada mesa dice para cuántas personas es («Mesa 3 · 4 personas»), y las que otra reserva necesita a esa hora salen al final con «Ocupada». Si eliges una de ésas sale «Mesa 5 la necesita otra reserva en ese horario. Elige otra o «Sin mesa».»: si ya está puesta en otra reserva, no se guarda. Sólo se miran reservas: una mesa con gente sentada que no reservó no sale «Ocupada». «No sabemos qué mesas están ocupadas a esa hora.» sale cuando no se pudo preguntar, por ejemplo sin internet: revísalo en el *Calendario*. Si en vez de las mesas sale «No pudimos cargar las mesas.», el internet falló al abrir la pantalla: toca *Reintentar*; también puedes guardar «Sin mesa» y ponérsela después en *Editar*. En una versión anterior salen todas las mesas sin decirlo: actualiza la app.
- Si aparece «Este servicio no tiene profesionistas configurados…», asígnalos desde el panel antes de crear la cita.
- Desde la versión 2.25.76, si esa persona (el mismo cliente, o el mismo teléfono aunque esté escrito con espacios) ya tiene una cita pendiente, confirmada o con la llegada ya marcada a esa misma hora y con ese mismo servicio, sale «Puede que esta cita ya exista» con «Ya hay una cita de <nombre> el <día> a las <hora> (<folio>).» y no se crea otra. *Ver la cita* abre la que ya existe; si venías de *Promover* en la lista de espera, esa entrada se queda «Esperando»: si es la misma persona, toca *Quitar* en su fila. *Crear otra* la crea de todos modos (por ejemplo, para otra persona que usa la misma ficha). Desde la versión 2.25.88 también avisa al reservar una mesa sin servicio, y en restaurantes, bares y cafeterías dice «reserva» en vez de «cita».
- Desde la versión 2.25.88, si el *Calendario* no se pudo leer, lo dice en lugar de salir vacío. En una versión anterior sale en blanco, como si no hubiera citas: actualiza la app.
  - «No tienes permiso para ver el calendario»: a tu puesto le falta la casilla *Ver reservaciones*. Si dice «Pide a un gerente su PIN para verlo.», toca *Pedir PIN de gerente* y que un gerente ponga el suyo: ves lo que está en pantalla, y al cambiar de día o de semana lo vuelve a pedir. Si dice «Pídeselo a tu gerente.», este negocio no usa el PIN de gerente. Para verlo siempre, un administrador marca *Ver reservaciones* en tu puesto, en el panel, en *Configuración*, *Roles y permisos*.
  - «Sin conexión»: se carga solo cuando vuelve el internet, o toca *Reintentar*. El día que ya habías visto se queda en pantalla.
  - «No se pudo cargar el calendario»: toca *Reintentar* en un momento.
  - «No se pudieron cargar las clases.»: las citas que ves sí están completas; toca *Reintentar* para ver también las clases.
  - «Sin actualizar desde las 09:02»: lo que ves es de esa hora y puede faltar una cita nueva. Toca *Actualizar*. Si entraste con el PIN de un gerente, sale siempre a los pocos segundos, porque ese PIN sirve para una sola lectura: al tocar *Actualizar* lo vuelve a pedir. Sin internet, la hora sale junto a «Sin conexión».

## Sin internet

- Desde la versión 2.25.76, crear una cita necesita internet: sin conexión, al tocar *Crear* sale «Sin conexión: para agendar necesitas internet. Inténtalo cuando regrese.»; lo que escribiste sigue ahí y no se guarda nada en el aparato. Tócalo otra vez cuando vuelva el internet.
- Mientras espera la respuesta, el botón dice «Guardando…» y el formulario no se puede cerrar. No se repite solo: aunque la app tenga que volver a mandarlo por dentro (por ejemplo, al renovar la sesión), Avoqado lo guarda una sola vez.
- Si la conexión falla justo en ese momento, sale «No sabemos si se creó» con «Sin conexión: no sabemos si se creó. Toca «Crear» otra vez cuando regrese el internet: no se duplica.». Al tocar *Entendido*, el formulario se queda con todo lo que escribiste: cuando vuelva el internet toca *Crear* otra vez; si la primera sí se había creado, sale la misma cita y no una segunda.
- Si cambiaste algo del formulario antes de volver a tocar *Crear* y la primera sí se había creado, sale «Revisa la agenda» con «Ya se había mandado con otros datos: revisa la agenda antes de crearla otra vez.»: búscala en *Calendario* y corrígela ahí en vez de crear otra.
- Mientras ese formulario siga abierto, *Crear* vuelve a decir «Ya se había mandado con otros datos…»: para hacer otra cita distinta, cierra el formulario y abre uno nuevo.
- En una versión anterior a la 2.25.76, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en el aparato para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa la reserva y repítelo si hace falta.»; si era una cita nueva, dice «Era para <nombre> · <día/mes hora>» y «Pudo haberse creado: búscala en la agenda y, si no aparece, agéndala de nuevo.». Búscala en *Calendario*, créala otra vez sólo si no aparece, y descarta la fila.
