// SPDX-License-Identifier: Apache-2.0
// Why: the hosted provider table is shared vendor metadata — the static endpoint,
// protocol and environment name per provider — kept in its own module so the
// configuration and client layers can both depend on it without an import cycle
// (web-search-hosted pulls the SearXNG client, which pulls the configuration).
export const HOSTED_SEARCH_PROVIDERS = Object.freeze({
  exa: Object.freeze({
    name: 'Exa', endpoint: 'https://mcp.exa.ai/mcp', env: 'EXA_API_KEY', keyPlacement: 'query',
  }),
  firecrawl: Object.freeze({
    name: 'Firecrawl', endpoint: 'https://mcp.firecrawl.dev/v2/mcp', env: 'FIRECRAWL_API_KEY', keyPlacement: 'bearer',
  }),
  parallel: Object.freeze({
    name: 'Parallel', endpoint: 'https://search.parallel.ai/mcp', env: 'PARALLEL_API_KEY', keyPlacement: 'bearer',
  }),
  tavily: Object.freeze({
    name: 'Tavily', endpoint: 'https://api.tavily.com/search', env: 'TAVILY_API_KEY', keyPlacement: 'bearer',
  }),
  tinyfish: Object.freeze({
    name: 'TinyFish', endpoint: 'https://agent.tinyfish.ai/mcp', env: 'TINYFISH_API_KEY', keyPlacement: 'header',
  }),
});
