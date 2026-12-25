-- The whole call counts as one statement, and Supabase stops one after 2 minutes.
SET statement_timeout = 0;

CALL "fill_delivery_received_at"();
