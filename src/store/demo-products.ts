import type { StoreProductRow } from "../db/schema.js";

/** A catalog row as seeded: the database fills `version` (1) and the timestamps; the seed sets createdBy/updatedBy (`operator:<os user>`). */
export type DemoProduct = Omit<StoreProductRow, "version" | "createdAt" | "updatedAt" | "createdBy" | "updatedBy">;

/**
 * The one seed list (user ruling R1, docs/plans/purchases.md): the client's catalog from Unity `Contracts/products.v1.json`
 * (CF-33 / BLK-13). The hint counts and the monthly/yearly split are the client's numbers; the Miles pack ids and amounts
 * (5,000 and 25,000, user ruling monetization U11, wave P-E) are placeholders too (amounts CQ7). The hint and Miles pack store
 * ids are PLACEHOLDERS (final ids: Unity Q4). The two First Class Pass ids are real on both stores: the user created
 * `aa.firstclass.monthly` and `aa.firstclass.yearly` in Play Console and in App Store Connect (group "First Class") on
 * 2026-12-17 (root PROJECT_STATE §3). Every row stays `demo` (never listed or sold in production) until all ids are final. Titles are plain staff labels.
 * Seeded by `npm run store:seed-demo` (slice P-B) and by test/store-helpers.ts. Prices are not stored: the store owns them.
 */
export const DEMO_PRODUCTS: readonly DemoProduct[] = [
  { productId: "aa.hints.5", kind: "hint_pack", hints: 5, miles: null, passPeriod: null, title: "5 hints", demo: true, status: "active" },
  { productId: "aa.hints.15", kind: "hint_pack", hints: 15, miles: null, passPeriod: null, title: "15 hints", demo: true, status: "active" },
  { productId: "aa.miles.5000", kind: "miles_pack", hints: null, miles: 5000, passPeriod: null, title: "5,000 Miles", demo: true, status: "active" },
  { productId: "aa.miles.25000", kind: "miles_pack", hints: null, miles: 25000, passPeriod: null, title: "25,000 Miles", demo: true, status: "active" },
  {
    productId: "aa.firstclass.monthly",
    kind: "first_class_pass",
    hints: null,
    miles: null,
    passPeriod: "P1M",
    title: "First Class Pass, monthly",
    demo: true,
    status: "active",
  },
  {
    productId: "aa.firstclass.yearly",
    kind: "first_class_pass",
    hints: null,
    miles: null,
    passPeriod: "P1Y",
    title: "First Class Pass, yearly",
    demo: true,
    status: "active",
  },
];
