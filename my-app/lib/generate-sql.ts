// The migration SQL generator now lives in lib/sql/generate, split into parts.
// This file keeps the old import path working for the rest of the app.
export * from "./sql/generate";
