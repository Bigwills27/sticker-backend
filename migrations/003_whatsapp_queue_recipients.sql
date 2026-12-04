ALTER TABLE ss_whatsapp_batches ADD COLUMN recipient_ciphertext text;
ALTER TABLE ss_whatsapp_batch_items ADD COLUMN prepared_sticker boolean NOT NULL DEFAULT false;
