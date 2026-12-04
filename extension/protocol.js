// Shared page protocol. A task request never grants permission.
(() => {
  const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const registry = globalThis.AgentLaneSites;
  const userMessages = registry?.byId.chatgpt.userMessageSelector || '[data-user-message-bubble], [data-message-author-role="user"]';
  const geminiUserMessages = registry?.byId.gemini.userMessageSelector || 'infinite-scroller .conversation-container[id] user-query .query-content';
  function userMessageAnchor(body, gemini = false) {
    if (registry) return (gemini ? registry.byId.gemini : registry.byId.chatgpt).userAnchor(body);
    if (gemini) {
      const node = body?.closest('.conversation-container[id]');
      return /^[0-9a-f]{12,64}$/i.test(node?.id || '') ? { id: node.id, node } : null;
    }
    const legacy = body?.closest('[data-message-id]');
    const node = legacy || body?.closest('[data-chatgpt-search-message-ids]');
    const id = legacy?.getAttribute('data-message-id') || node?.getAttribute('data-chatgpt-search-message-ids')?.trim();
    return /^[\w-]{1,128}$/.test(id || '') ? { id, node } : null;
  }
  function parseTask(text) {
    const trimmed = String(text || '').trim();
    const match = trimmed.match(/(?:^|\n)(?:```(?:agentlane|json|text)?\s*\n)?AGENTLANE_TOOL ([0-9a-f-]{36})\s*\n([\s\S]+?)\nEND_AGENTLANE_TOOL(?:\s*```)?\s*$/i);
    if (!match || !uuid.test(match[1]) || !match[2].trim() || match[2].length > 12000) return null;
    const prefix = trimmed.slice(0, match.index).trim();
    if (prefix.length > 800 || /AGENTLANE_TOOL|END_AGENTLANE_TOOL|```/i.test(prefix)) return null;
    return { taskId: match[1].toLowerCase(), task: match[2].trim() };
  }
  function sourceUrl(raw, allowHome = false) {
    if (registry) return registry.sourceUrl(raw, allowHome);
    try {
      const url = new URL(raw);
      if (url.username || url.password) return null;
      const isChatGPT = url.origin === 'https://chatgpt.com' &&
        (/^\/(?:g\/[^/]+\/)?c\/[a-zA-Z0-9-]+\/?$/.test(url.pathname) || (allowHome && /^\/(?:g\/[^/]+\/?)?$/.test(url.pathname)));
      const isGemini = url.origin === 'https://gemini.google.com' &&
        (/^\/(?:u\/\d+\/)?app\/[0-9a-f]{12,64}\/?$/i.test(url.pathname) || (allowHome && /^\/(?:u\/\d+\/)?app\/?$/.test(url.pathname)));
      if (!isChatGPT && !isGemini) return null;
      return url.origin + url.pathname.replace(/\/$/, '');
    } catch { return null; }
  }
  const siteForUrl = (raw, allowHome = false) => registry?.siteForUrl(raw, allowHome) || null;
  globalThis.AgentLaneProtocol = { normalize, parseTask, sourceUrl, siteForUrl, userMessages, geminiUserMessages, userMessageAnchor };
})();
