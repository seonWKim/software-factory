// The command list (design 09-api-registry): commands.list answers the registry's own capabilities, for a client that
// finds one by name and calls it. Unlike the feature map's GETs it is a capability, so the typed client has it.

import { type Declared, declare } from "../registry.js";
import { array, jsonObject, object } from "../schema.js";

export const COMMANDS: readonly Declared[] = [
  declare({
    id: "commands.list", area: "commands", permission: "read", method: "GET", path: "/api/v1/commands",
    description: "Every capability the API declares, by id: its id, description, permission, method and path, and nothing else of it.",
    input: object({}), output: object({ capabilities: array(jsonObject()) }),
    run: async (c) => {
      const { registryOf } = await import("../index.js");
      // Field by field: the output schema keeps every field of a JSON object, so nothing else may be put in one.
      return { capabilities: registryOf(c.d).capabilities.map(({ id, description, permission, method, path }) => ({ id, description, permission, method, path })) };
    },
  }),
];
