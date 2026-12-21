-- The two W4TRC UHF repeaters, both on Bays Mountain with the VHF machine.
-- Power and antenna height are left empty until confirmed; the map hides empty fields.
-- Safe to re-run: it never overwrites overlay fields or an edited row.
INSERT INTO repeaters
  (id, name, callsign, service, output_freq_mhz, input_freq_mhz, tone, mode,
   lat, lon, antenna_height_ft, tx_power_w, antenna_gain_dbd, sort_order, active)
VALUES
  ('w4trc-uhf1', 'Bays Mountain UHF #1', 'W4TRC', 'amateur', 443.325, 448.325, 'PL 123.0 Hz', 'FM and C4FM (AMS)',
   36.52673425948623, -82.58803781854375, NULL, NULL, NULL, 2, 1),
  ('w4trc-uhf2', 'Bays Mountain UHF #2', 'W4TRC', 'amateur', 443.175, 448.175, 'None', 'C4FM digital only',
   36.52673425948623, -82.58803781854375, NULL, NULL, NULL, 3, 1)
ON CONFLICT (id) DO NOTHING;
