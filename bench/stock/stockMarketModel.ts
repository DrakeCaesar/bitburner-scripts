/**
 * The market model moved to `src/libraries/stock/marketModel.ts` so the in-game backdrop simulation
 * (`stockSimWorker`) can import the same code the benchmark uses. Kept as a re-export so bench
 * imports stay put.
 */
export * from "@/libraries/stock/marketModel.js"
