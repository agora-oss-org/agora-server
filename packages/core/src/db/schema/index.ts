// Barrel: re-exports every table/enum so the Drizzle client gets the full schema.
export * from "./_shared.js";
export * from "./projects.js";
export * from "./content.js";
export * from "./spaces.js";
export * from "./chat.js";
export * from "./misc.js";
export * from "./push.js";
export * from "./events.js";
export * from "./auth.js";
export * from "./steward.js";
export * from "./secure-chat.js";
export * from "./notifications-prefs.js";
export * from "./security.js";
export * from "./security-detection.js";
// re-export inferred row types are available via table.$inferSelect at call sites
