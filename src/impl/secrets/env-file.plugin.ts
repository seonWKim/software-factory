import { PASSPORT_KEY } from "../../identity/index.js";
import { declaredSecretNames, definePlugin } from "../../plugin-api.js";
import { secretName } from "../../shared/secret-store.js";
import { EnvFileSecretStore } from "./env-file-secret-store.js";

export default definePlugin({
  kind: "secrets",
  name: "env-file",
  default: true,
  // Setup makes it and migrate copies passport.key into it (design 08-permissions); identity still reads passport.key.
  secrets: [{ name: secretName(PASSPORT_KEY), purpose: "the solo passport signing key, a random 32-byte hex key kept in step with passport.key" }],
  create: (c) =>
    new EnvFileSecretStore(c.loaded.secretsFile, declaredSecretNames(c.loaded.registry, c.loaded.plugins), c.extraScanValues),
});
