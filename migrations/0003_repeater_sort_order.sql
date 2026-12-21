-- Order of repeaters in the picker. The lowest comes first and is shown by default.
ALTER TABLE repeaters ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 100;
UPDATE repeaters SET sort_order = 1 WHERE id = 'w4trc-vhf';
