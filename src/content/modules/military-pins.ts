/**
 * Military ids that must never move: each file name in the client's 11-24 sheet (`Military Airplane Identifier v1.xlsx`, 33 rows) mapped
 * to the `mil-a<N>` it had, N = sheet row - 3 (Unity's number). `mil-a7` (the B-1B row, no photo) is not here: it is retired and its
 * number is never reused (an import numbers new rows above every stored id and every pinned id). Generated once from that sheet by the parser as it stood at 2026-12-16; do not regenerate.
 * Keys are folded like `matchPhoto` (NFC, trimmed, lower case). The 12-17 sheet carries these names in "Original File Name".
 */
export const MILITARY_PINNED_IDS: Readonly<Record<string, string>> = {
  "ma_a_10_10_23_26_1.jpg": "mil-a1",
  "ma_f16_10_23_26_1.jpg": "mil-a2",
  "ma_f22_10_23_26_1": "mil-a3",
  "ma_typhoon_102326_1.jpg": "mil-a4",
  "ma_b1b_102326_1.jpg": "mil-a5",
  "ma_f35_102326_1.jpg": "mil-a6",
  "ma_typhoon_102326_2": "mil-a8",
  "ma_f18_102326_1.jpg": "mil-a9",
  "ma_a50_102326_1.jpg": "mil-a10",
  "ma_as232_102326_1.jpg": "mil-a11",
  "ma_c130_102326_1.jpg": "mil-a12",
  "ma_f4u_102326_1.jpg": "mil-a13",
  "ma_cac1_102326_1.jpg": "mil-a14",
  "ma_c47_102326_1.jpg": "mil-a15",
  "ma_hc130_102326_1.jpg": "mil-a16",
  "ma_t28_102326_1.jpg": "mil-a17",
  "ma_c130_102326_2.jpg": "mil-a18",
  "ma_mig29_102326_1.jpg": "mil-a19",
  "ma_t6_102326_1.jpg": "mil-a20",
  "ma_ft78_102326_1.jpg": "mil-a21",
  "ma_aw139_102326_1.jpg": "mil-a22",
  "ma_t28_102326_2.jpg": "mil-a23",
  "ma_b2_102326_1.jpg": "mil-a24",
  "ma_tbf_102426_1.jpg": "mil-a25",
  "ma_typhoon_102426_1.jpg": "mil-a26",
  "ma_aw139_102426_1.jpg": "mil-a27",
  "ma_pby_102426_1.jpg": "mil-a28",
  "ma_b29_102426_1.jpg": "mil-a29",
  "ma_iiie_102426_1.jpg": "mil-a30",
  "ma_hawker_102426_1.jpog": "mil-a31",
  "ma_bh_110926_1": "mil-a32",
  "ma_c130_110926_1": "mil-a33",
};

/** The pinned id for a file name (folded like `matchPhoto`), or undefined. */
export const pinnedMilitaryId = (name: string): string | undefined => MILITARY_PINNED_IDS[name.normalize("NFC").trim().toLowerCase()];
