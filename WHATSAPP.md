# Comprobantes por WhatsApp

Los choferes mandan la foto o el PDF del comprobante a un número de WhatsApp
Business. FLOTA lo lee, lo carga en el calendario y les contesta con lo que
quedó cargado, su deuda y el link a su cuenta.

## Cómo se reparte un pago

Cada pago va al día más viejo que el chofer tiene incompleto (desde la fecha
"Contar la deuda desde" de ese chofer). Si no alcanza, el día queda parcial;
si sobra, sigue con los días siguientes, incluso futuros (adelanto). Los
francos se saltean. Las deudas de la pestaña Deudas no entran en esta cuenta.

## Cuándo no se carga solo (va a Deudas → Comprobantes a revisar)

- El número no está cargado en ningún chofer.
- No es un comprobante, o no se leen bien el monto o la fecha.
- El mismo archivo o el mismo número de operación ya se había mandado.
- La fecha es futura o tiene más de 7 días.
- El monto es más de 10 veces la tarifa.
- La plata va a otra cuenta (sólo si cargaste `cuentas_cobro`).

## Instalación, en este orden

1. Publicar este código en Vercel (merge a main).
2. Variables de entorno en Vercel: `WHATSAPP_VERIFY_TOKEN` (una palabra que
   inventes), `WHATSAPP_APP_SECRET`, `WHATSAPP_TOKEN`, `ANTHROPIC_API_KEY`.
   Volver a publicar para que las tome.
3. Correr `migration_addendum8.sql` en Supabase → SQL Editor. Pasa la carpeta
   de comprobantes a privada, por eso va después del paso 1.
4. En Meta for Developers: app de tipo Business con WhatsApp, un número
   (un chip que no esté en WhatsApp), y un token permanente de usuario de
   sistema. Webhook: `https://flota-v2.vercel.app/api/whatsapp`, con la
   misma palabra del paso 2, suscripto a `messages`.
5. Registrar el número en Supabase (el INSERT comentado en la migración, con
   el "Phone number ID" que muestra Meta).
6. En Autos y choferes, botón 💬 de cada chofer: cargar su celular y desde
   cuándo se le cuenta la deuda. Desde ahí también sale el link de su cuenta.

## Costos

- WhatsApp: contestar dentro de las 24 h desde que el chofer escribe es gratis.
- Claude: alrededor de un centavo de dólar por comprobante.
