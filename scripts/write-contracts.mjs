// Regenerate the published contract files under contracts/ from the compiled rules.
// Run `npm run contracts:write` (it builds first). Generated files are never hand-edited; consumers vendor them.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

const { renderCatalogJson } = await import("../dist/rules/catalog.js");
const { renderDealerJson } = await import("../dist/rules/dealer-fixture.js");
const { renderGridJson } = await import("../dist/rules/grid-fixture.js");
const { renderTripOpenChoiceJson, renderTripOpenMatchingJson, renderTripOpenAirportJson } = await import("../dist/trips/trip-open-fixture.js");

mkdirSync("contracts", { recursive: true });
writeFileSync("contracts/catalog.v1.json", renderCatalogJson(), { encoding: "utf8" });
console.log("wrote contracts/catalog.v1.json");
writeFileSync("contracts/dealer.v2.json", renderDealerJson(), { encoding: "utf8" });
console.log("wrote contracts/dealer.v2.json");
// dealer.v1.json was removed when v2 landed (its only consumer switched in lockstep): never leave a stale copy.
rmSync("contracts/dealer.v1.json", { force: true });
writeFileSync("contracts/grid.v1.json", renderGridJson(), { encoding: "utf8" });
console.log("wrote contracts/grid.v1.json");
writeFileSync("contracts/trip-open.choice.v1.json", renderTripOpenChoiceJson(), { encoding: "utf8" });
console.log("wrote contracts/trip-open.choice.v1.json");
writeFileSync("contracts/trip-open.matching.v1.json", renderTripOpenMatchingJson(), { encoding: "utf8" });
console.log("wrote contracts/trip-open.matching.v1.json");
writeFileSync("contracts/trip-open.airport.v1.json", renderTripOpenAirportJson(), { encoding: "utf8" });
console.log("wrote contracts/trip-open.airport.v1.json");
