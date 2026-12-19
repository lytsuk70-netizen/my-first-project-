-- 19.12: Таврія В 17.12 13:34 typed as 57 ₴, the bank took 57.60 ₴ (Приват differed from the bank). The bank's sum wins.
UPDATE own_tx SET amount = 57.60, amount_base = NULL WHERE id = 'tx_mxrhfk4d77c3e6f35290' AND amount = 57 AND deleted_at IS NULL;
