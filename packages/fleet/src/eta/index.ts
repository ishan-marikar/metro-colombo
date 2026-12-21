import data from "./model.json" with { type: "json" };
import type { EtaModel } from "./tracker.js";

export const ETA_MODEL = data as unknown as EtaModel;
export * from "./tracker.js";
export { evaluate, type Tree } from "./trees.js";
