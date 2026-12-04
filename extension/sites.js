// Unified web AI site adapters. Read-only DOM inspection only; never write composer or read credentials.
(() => {
  const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
  const baseUrl = url => url.origin + url.pathname.replace(/\/$/, '');
  const MAX_COMMENTARY_CHARS = 800;

  function extractFromBlocks(reply, blockSelector, codeSelector) {
    const blocks = reply?.querySelectorAll
      ? [...reply.querySelectorAll(blockSelector)]
      : (reply?.querySelector?.(blockSelector) ? [reply.querySelector(blockSelector)] : []);
    if (blocks.length === 1) {
      const block = blocks[0];
      const code = block?.querySelector?.(codeSelector);
      const codeText = code?.textContent || '';
      const fullText = String(reply?.textContent ?? '').trim();
      const blockText = String(block?.textContent ?? '').trim();
      if (codeText.trim() && blockText && fullText.endsWith(blockText)) {
        const before = fullText.slice(0, fullText.length - blockText.length).trim();
        if (before.length <= MAX_COMMENTARY_CHARS && !/AGENTLANE_TOOL|END_AGENTLANE_TOOL/i.test(before)) {
          return { text: codeText, commentary: before, codeBlock: block };
        }
      }
    }
    return { text: reply?.innerText || '', commentary: '', codeBlock: null };
  }

  const chatgpt = {
    id: 'chatgpt',
    label: 'ChatGPT',
    origin: 'https://chatgpt.com',
    supportsDirectIntro: false,
    composerSelector: 'form[data-chatgpt-composer]',
    editorSelector: 'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]',
    sendButtonSelector: '[data-testid="send-button"], button[type="submit"], button[aria-label="发送"], button[aria-label="Send prompt"], button[aria-label="Send message"]',
    scrollToBottomSelector: 'button[aria-hidden="false"]:is([aria-label="Scroll to bottom"], [aria-label="滚动到底部"], [aria-label="滚动至底部"])',
    generatingSelector: '[data-testid="stop-button"], form[data-chatgpt-composer] button[aria-label="Stop generating"], form[data-chatgpt-composer] button[aria-label="Stop streaming"], form[data-chatgpt-composer] button[aria-label="Stop"], button[aria-label="停止生成"], button[aria-label="停止流式传输"], button[aria-label="停止"], [data-talvt-turn-state]:not([data-talvt-turn-state="complete"])',
    userMessageSelector: '[data-user-message-bubble], [data-message-author-role="user"]',
    root(doc) {
      const active = doc?.querySelector?.('[data-app-shell-active-page="true"]');
      return active && typeof active.querySelector === 'function' && typeof active.querySelectorAll === 'function' ? active : doc;
    },
    isLatestMounted(body) {
      const turn = body?.closest?.('[data-virtualized-turn]');
      const group = turn?.parentElement;
      const list = group?.parentElement;
      if (!turn || !group || !list || typeof turn.getBoundingClientRect !== 'function' || typeof list.getBoundingClientRect !== 'function') {
        return false;
      }
      const listRect = list.getBoundingClientRect();
      const turnRect = turn.getBoundingClientRect();
      if (!listRect || !turnRect || !(listRect.height > 0)) return false;
      return (listRect.bottom - turnRect.bottom) <= 32;
    },
    followActiveTurn(doc) {
      const scope = this.root(doc);
      if (!scope?.querySelector?.(this.scrollToBottomSelector)) return false;
      let host = scope.querySelector?.('[data-mcp-app-scroll-host="true"]');
      if (!host || !(host.scrollHeight > host.clientHeight + 4)) {
        let el = scope.querySelector?.('[data-chatgpt-conversation-selection-target]');
        while (el && el !== scope && !(el.scrollHeight > el.clientHeight + 4)) el = el.parentElement;
        host = el && el.scrollHeight > el.clientHeight + 4 ? el : null;
      }
      if (!host) return false;
      const remaining = host.scrollHeight - host.scrollTop - host.clientHeight;
      const limit = Math.max((host.clientHeight || 800) * 1.5, 1400);
      if (remaining <= 4 || remaining > limit) return false;
      host.scrollTop = host.scrollHeight;
      return true;
    },
    matchUrl(url, allowHome = false) {
      if (url.origin !== this.origin) return null;
      const isChat = /^\/(?:g\/[^/]+\/)?c\/[a-zA-Z0-9-]+\/?$/.test(url.pathname);
      const isHome = allowHome && /^\/(?:g\/[^/]+\/?)?$/.test(url.pathname);
      return isChat || isHome ? baseUrl(url) : null;
    },
    homeUrl(source) {
      return source.slice(0, source.lastIndexOf('/c/'));
    },
    userAnchor(body) {
      const legacy = body?.closest?.('[data-message-id]');
      const node = legacy || body?.closest?.('[data-chatgpt-search-message-ids]');
      const id = legacy?.getAttribute('data-message-id') || node?.getAttribute('data-chatgpt-search-message-ids')?.trim();
      return /^[\w-]{1,128}$/.test(id || '') ? { id, node } : null;
    },
    userTexts(body) {
      return ['innerText', 'textContent'].map(key => normalize(body?.[key]));
    },
    packetAnchor(body) {
      return body?.closest?.('[data-message-author-role="user"]') || body;
    },
    noticeAnchor(body) {
      return body;
    },
    latestReply(doc) {
      const scope = this.root(doc);
      let replies = scope.querySelectorAll('[data-response-body] [data-markdown-text-style="assistant-message"]');
      if (!replies.length) replies = scope.querySelectorAll('[data-response-body], [data-message-author-role="assistant"]');
      return replies[replies.length - 1] || null;
    },
    assistantReplies(doc) {
      const scope = this.root(doc);
      return [...scope.querySelectorAll('[data-response-body], [data-message-author-role="assistant"]')];
    },
    extractReply(reply) {
      const modern = extractFromBlocks(reply, '[data-code-block="true"]', '[data-code-block-source="true"] > code');
      if (modern.codeBlock) return modern;
      return extractFromBlocks(reply, 'pre', 'code');
    },
    replyText(reply) {
      return this.extractReply(reply).text;
    },
    cardAnchor(reply) {
      return reply?.closest?.('[data-message-author-role="assistant"]') || reply;
    },
    isReplyComplete(_doc, reply) {
      if (!reply) return false;
      if (reply.closest?.('[data-talvt-turn-state]')?.getAttribute?.('data-talvt-turn-state') === 'complete') return true;
      const assistant = reply.closest?.('[data-chatgpt-assistant-response], [data-message-author-role="assistant"]');
      return !!assistant?.querySelector?.('[data-testid="copy-turn-action-button"], [data-testid="good-response-turn-action-button"], .turn-action-controls');
    },
  };

  const gemini = {
    id: 'gemini',
    label: 'Gemini',
    origin: 'https://gemini.google.com',
    supportsDirectIntro: true,
    composerSelector: '[data-node-type="input-area"]',
    editorSelector: '[data-node-type="input-area"] [contenteditable="true"][role="textbox"]',
    sendButtonSelector: 'button[aria-label="Send message"], button[aria-label="发送消息"], button[aria-label="发送"]',
    scrollToBottomSelector: 'button[aria-hidden="false"]:is([aria-label="Scroll to bottom"], [aria-label="滚动到底部"], [aria-label="滚动至底部"])',
    generatingSelector: 'model-response .markdown-main-panel[aria-busy="true"], button[aria-label="Stop response"], button[aria-label="停止回答"]',
    userMessageSelector: 'infinite-scroller .conversation-container user-query .query-content',
    root(doc) {
      return doc;
    },
    matchUrl(url, allowHome = false) {
      if (url.origin !== this.origin) return null;
      const isChat = /^\/(?:u\/\d+\/)?app\/[0-9a-f]{12,64}\/?$/i.test(url.pathname);
      const isHome = allowHome && /^\/(?:u\/\d+\/)?app\/?$/.test(url.pathname);
      return isChat || isHome ? baseUrl(url) : null;
    },
    homeUrl(source) {
      return source.slice(0, source.lastIndexOf('/'));
    },
    userAnchor(body) {
      const node = body?.closest?.('.conversation-container[id]');
      return /^[0-9a-f]{12,64}$/i.test(node?.id || '') ? { id: node.id, node } : null;
    },
    userTexts(body) {
      const found = [...(body?.querySelectorAll?.('.query-text-line') || [])];
      const lines = found.length ? found : [body];
      return ['innerText', 'textContent'].map(key => normalize(lines.map(line => line?.[key] ?? line?.textContent ?? '').join('\n')));
    },
    packetAnchor(body) {
      return body?.closest?.('user-query') || body;
    },
    noticeAnchor(body) {
      return body?.closest?.('user-query') || body;
    },
    latestReply(_doc, turnNode) {
      return turnNode?.querySelector?.('model-response message-content .markdown-main-panel') || null;
    },
    assistantReplies(doc) {
      const panels = [...doc.querySelectorAll('infinite-scroller .conversation-container[id] model-response message-content .markdown-main-panel')];
      return panels.length ? panels : [...doc.querySelectorAll('model-response message-content .markdown-main-panel')];
    },
    extractReply(reply) {
      return extractFromBlocks(reply, 'code-block', 'pre code');
    },
    replyText(reply) {
      return this.extractReply(reply).text;
    },
    cardAnchor(reply) {
      return reply?.closest?.('model-response') || reply;
    },
    isReplyComplete(_doc, reply) {
      return reply?.getAttribute?.('aria-busy') === 'false';
    },
    draftText(editor) {
      const blocks = [...(editor?.children || [])];
      return blocks.length
        ? blocks.map(node => node.textContent ?? '').join('\n')
        : String(editor?.innerText || editor?.textContent || '');
    },
  };

  const sites = Object.freeze([chatgpt, gemini]);
  const byId = Object.freeze({ chatgpt, gemini });

  function forUrl(raw, allowHome = false) {
    try {
      const url = new URL(raw);
      if (url.username || url.password) return null;
      for (const site of sites) {
        const normalized = site.matchUrl(url, allowHome);
        if (normalized) return { site, url: normalized };
      }
      return null;
    } catch {
      return null;
    }
  }

  const siteForUrl = (raw, allowHome = false) => forUrl(raw, allowHome)?.site || null;
  const sourceUrl = (raw, allowHome = false) => forUrl(raw, allowHome)?.url || null;

  globalThis.AgentLaneSites = { sites, byId, forUrl, siteForUrl, sourceUrl };
})();
