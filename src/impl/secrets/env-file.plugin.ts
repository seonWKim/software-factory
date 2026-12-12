import { declaredSecretNames, definePlugin } from "../../plugin-api.js";
import { secretName } from "../../shared/secret-store.js";
import { EnvFileSecretStore } from "./env-file-secret-store.js";

export default definePlugin({
  kind: "secrets",
  name: "env-file",
  default: true,
  // PASSPORT_KEY (src/identity/runtime/start.ts), named here as text: an adapter imports no engine (tests/secret-names.test.ts
  // checks the two agree). Setup makes it and migrate copies passport.key into it (design 08-permissions).
  secrets: [{ name: secretName("SF_PASSPORT_KEY"), purpose: "the solo passport signing key, a random 32-byte hex key kept in step with passport.key" }],
  create: (c) =>
    new EnvFileSecretStore(c.loaded.secretsFile, declaredSecretNames(c.loaded.registry, c.loaded.plugins), c.extraScanValues),
});
