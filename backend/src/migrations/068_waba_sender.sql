-- 068_waba_sender.sql — direct-sender WhatsApp (Baileys bridge in waBridge.js).
--
-- The owner runs WhatsApp from their own number (no Meta token): the bridge
-- pairs that number once via pairing code and sends through it. Sending
-- identity lives in whatsapp_configs.sender_phone (E.164 digits, no '+').
-- Provider 'qr_gateway' + url 'internal://waba' routes dispatchMessage() into
-- the in-process bridge (see whatsappService.sendViaQrGateway). is_active stays
-- false until the first successful link — the bridge flips it on 'open', so an
-- unpaired number keeps logging mock instead of failing sends.

BEGIN;

ALTER TABLE whatsapp_configs ADD COLUMN IF NOT EXISTS sender_phone VARCHAR(25);

UPDATE whatsapp_configs
   SET sender_phone = '918595623713',
       provider = 'qr_gateway',
       qr_gateway_url = 'internal://waba',
       updated_at = NOW()
 WHERE tenant_id = 1 AND sender_phone IS NULL;

COMMIT;
