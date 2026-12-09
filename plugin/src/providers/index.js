// Only the user's custom gateway is exposed. Legacy adapters remain available to historical tests.
const { createProvider, DEFAULT_CONFIG } = require("./custom");
const PROVIDERS = [createProvider(DEFAULT_CONFIG)];

function configureProvider(config) {
  PROVIDERS[0] = createProvider(config);
  return PROVIDERS[0];
}

function getProvider(id) {
  const p = PROVIDERS.find((x) => x.id === id);
  if (!p) throw new Error(`Unknown provider: ${id}`);
  return p;
}

module.exports = { PROVIDERS, getProvider, configureProvider };
