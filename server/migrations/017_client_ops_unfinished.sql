-- answers «needs_confirmation» were kept as final, so the phone's retries never reached TALKO again (14.12)
DELETE FROM talko_client_ops WHERE result IS NOT NULL AND result::text LIKE '%needs_confirmation%';
