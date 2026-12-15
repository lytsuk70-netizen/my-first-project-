-- Юрій 15.12: every Nebesnii Migdal expense has the comment «Небесний мигдаль» (asked for all recorded ones too)
UPDATE bank_inbox SET merchant = 'Небесний мигдаль'
 WHERE type = 'expense' AND (merchant ~* '(nebesn|migdal|myhdal|небесн)' OR raw ~* '(nebesn|migdal|myhdal)');
UPDATE own_tx SET description = 'Небесний мигдаль'
 WHERE type = 'expense' AND deleted_at IS NULL AND description ~* '(nebesn|migdal|myhdal|небесн)';
