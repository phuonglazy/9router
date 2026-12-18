// DOM selectors, in-page scripts, and quota dialog parser for the muse.ai Hatch web client.
// Ported and enhanced from Muse2Api/Dom.cs while keeping full backward compatibility
// with all existing exports.

const INPUT = "textarea";
const AGENT_BUBBLE =
  'div[class*="hatch-agent-bubble-bg"], [data-message-author-role="assistant"], [data-role="assistant"], [data-testid="assistant-message"]';
const USER_BUBBLE =
  'div[class*="hatch-user-bubble"], [data-message-author-role="user"], [data-role="user"], [data-testid="user-message"], [class~="group/msg"].ms-auto.items-end';
const ATTACHMENT = '[data-testid^="hatch-chat-attachment-presentation-"]';
const STOP_BUTTON =
  'button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[aria-label*="停止"]';
const APPROVAL_CARD = '[data-testid="hatch-inline-approval-card"]';
const FILE_INPUT = 'input[type="file"]';

const LOGIN_HINTS = ["log in", "sign in", "create an account", "use another account"];
const QUOTA_HINTS = ["out of credits", "usage limit", "limit reached", "token limit"];
const STALL_HINTS = ["Still sending", "Connecting...", "Đang kết nối", "正在连接"];

/** JSON-quote a JS value for safe interpolation into an in-page script. */
function q(value) {
  return JSON.stringify(value);
}

export {
  INPUT,
  AGENT_BUBBLE,
  USER_BUBBLE,
  ATTACHMENT,
  STOP_BUTTON,
  APPROVAL_CARD,
  FILE_INPUT,
  LOGIN_HINTS,
  QUOTA_HINTS,
  STALL_HINTS,
};

export const PAGE_STATE = `(() => {
  const body = document.body ? document.body.innerText : '';
  const hydration = document.querySelector('[data-hatch-shell-hydration-state]');
  const ta = document.querySelector(${q(INPUT)});
  return {
    ready: document.readyState === 'complete' && !!ta
           && (!hydration || hydration.getAttribute('data-hatch-shell-hydration-state') === 'hydrated')
           && !body.includes('Connecting...'),
    hasInput: !!ta,
    path: location.pathname,
    href: location.href,
    head: body.slice(0, 800),
  };
})()`;

/**
 * Build an in-page conversation snapshot script that:
 * 1. Reconstructs Markdown ```lang ... ``` code fences from `<pre><code>` elements.
 * 2. Filters hidden/inert elements (`visible(el)`).
 * 3. Tracks provenance (`nodeId` WeakMap, `replyAfterUser`, `userKey`, `replyKeys`,
 *    `replyVersions` via FNV-1a, plus `localReplyBound`/`localReplyText` when `localRequestId` is set).
 * 4. Detects out-of-bubble `[role="alert"]` rate-limit/errors and `[role="status"]` connecting states
 *    without false positives from source code inside chat bubbles.
 */
export function readChatStateScript(localRequestId = null) {
  const reqIdLiteral = q(localRequestId ? String(localRequestId) : "");
  return `(() => {
  const visible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return false;
    if (el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    return true;
  };
  const visibleDeep = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return false;
      const st = getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    return true;
  };

  if (!window.__9rMuseNodeIds) {
    window.__9rMuseNodeIds = new WeakMap();
    window.__9rMuseNodeSeq = 1;
  }
  const nodeId = (el) => {
    if (!el) return '';
    const attrId = el.getAttribute('data-message-id') || el.getAttribute('data-turn-id') || el.id || '';
    if (attrId) return 'attr:' + attrId;
    let id = window.__9rMuseNodeIds.get(el);
    if (!id) {
      id = 'n' + (window.__9rMuseNodeSeq++);
      window.__9rMuseNodeIds.set(el, id);
    }
    return id;
  };

  const fnv1a = (str) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };

  const detectCodeLang = (preEl, codeEl) => {
    const direct =
      (codeEl && (codeEl.getAttribute('data-language') || codeEl.getAttribute('data-lang'))) ||
      (preEl && (preEl.getAttribute('data-language') || preEl.getAttribute('data-lang'))) ||
      '';
    if (direct) return direct.trim();
    const cls = ((codeEl && codeEl.className) || '') + ' ' + ((preEl && preEl.className) || '');
    const m = /(?:language|lang)-([a-zA-Z0-9_+-]+)/.exec(cls);
    return m ? m[1] : '';
  };

  const BLOCK_TAGS = new Set([
    'p', 'div', 'section', 'article', 'blockquote',
    'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr'
  ]);
  const SKIP_TAGS = new Set(['button', 'svg', 'script', 'style', 'noscript', 'template']);

  const replyText = (node, listCtx = null) => {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return '';
    if (!visible(node)) return '';
    if (node.matches(${q(APPROVAL_CARD)})) return '';

    if (tag === 'br') return '\\n';
    if (tag === 'hr') return '\\n---\\n';

    if (tag === 'pre') {
      const codeEl = node.querySelector('code') || node;
      const lang = detectCodeLang(node, codeEl);
      let rawCode = (codeEl.textContent || '')
        .replace(/\\r\\n/g, '\\n')
        .replace(/\\u00A0/g, ' ')
        .replace(/[\\u200B-\\u200D\\uFEFF]/g, '');
      if (rawCode.endsWith('\\n')) rawCode = rawCode.slice(0, -1);
      let maxTicks = 0;
      const tickMatches = rawCode.match(/\`+/g);
      if (tickMatches) {
        for (const run of tickMatches) {
          if (run.length > maxTicks) maxTicks = run.length;
        }
      }
      const fence = '\`'.repeat(Math.max(3, maxTicks + 1));
      return '\\n' + fence + lang + '\\n' + rawCode + '\\n' + fence + '\\n';
    }

    if (tag === 'code') {
      const inline = node.textContent || '';
      if (!inline) return '';
      return inline.includes('\`') ? '\`\` ' + inline + ' \`\`' : '\`' + inline + '\`';
    }

    let inner = '';
    if (tag === 'ol' || tag === 'ul') {
      let itemIdx = 1;
      for (const child of node.childNodes) {
        inner += replyText(child, { ordered: tag === 'ol', index: itemIdx });
        if (child.nodeType === 1 && child.tagName.toLowerCase() === 'li') itemIdx++;
      }
      return '\\n' + inner.trim() + '\\n';
    }

    for (const child of node.childNodes) {
      inner += replyText(child, null);
    }

    if (tag === 'li') {
      const prefix = listCtx && listCtx.ordered ? (listCtx.index + '. ') : '- ';
      return '\\n' + prefix + inner.trim();
    }
    if (tag === 'td' || tag === 'th') {
      return inner.trim() + '\\t';
    }
    if (BLOCK_TAGS.has(tag)) {
      return '\\n' + inner + '\\n';
    }
    return inner;
  };

  const normalizeReply = (el) =>
    replyText(el)
      .replace(/\\r\\n/g, '\\n')
      .replace(/[ \\t]+\\n/g, '\\n')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();

  const scrollers = [...document.querySelectorAll('*')].filter((e) => {
    const s = getComputedStyle(e);
    return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 50;
  });
  scrollers.forEach((e) => { e.scrollTop = e.scrollHeight; });

  const dedupeInnermost = (nodes) =>
    nodes.filter((el) => visible(el) && !nodes.some((other) => other !== el && el.contains(other)));

  const agentBubbles = dedupeInnermost([...document.querySelectorAll(${q(AGENT_BUBBLE)})]);
  const userBubbles = dedupeInnermost([...document.querySelectorAll(${q(USER_BUBBLE)})]).filter(
    (u) => !agentBubbles.some((a) => a === u || a.contains(u) || u.contains(a))
  );

  const replyKeys = agentBubbles.map((b) => nodeId(b));
  const replyTexts = agentBubbles.map((b) => normalizeReply(b));
  const replyVersions = agentBubbles.map(
    (_, idx) => replyKeys[idx] + ':' + fnv1a(replyTexts[idx]) + ':' + replyTexts[idx].length
  );

  const lastAgent = agentBubbles.length ? agentBubbles[agentBubbles.length - 1] : null;
  const lastText = replyTexts.length ? replyTexts[replyTexts.length - 1] : '';
  const lastUser = userBubbles.length ? userBubbles[userBubbles.length - 1] : null;
  const userKey = lastUser ? nodeId(lastUser) : '';
  const replyAfterUser = lastUser && lastAgent
    ? Boolean(lastUser.compareDocumentPosition(lastAgent) & Node.DOCUMENT_POSITION_FOLLOWING)
    : false;

  const reqId = ${reqIdLiteral};
  let localUserFound = false;
  let localReplyBound = false;
  let localReplyText = '';
  let localReplyKey = '';
  let localReplyVersion = '';
  if (reqId) {
    let matchedUser = null;
    for (let i = userBubbles.length - 1; i >= 0; i--) {
      const txt = userBubbles[i].textContent || '';
      if (txt.includes(reqId)) {
        matchedUser = userBubbles[i];
        break;
      }
    }
    if (matchedUser) {
      localUserFound = true;
      const following = [];
      for (let idx = 0; idx < agentBubbles.length; idx++) {
        if (matchedUser.compareDocumentPosition(agentBubbles[idx]) & Node.DOCUMENT_POSITION_FOLLOWING) {
          following.push(idx);
        }
      }
      if (following.length > 0) {
        const targetIdx = following[following.length - 1];
        localReplyBound = true;
        localReplyText = replyTexts[targetIdx];
        localReplyKey = replyKeys[targetIdx];
        localReplyVersion = replyVersions[targetIdx];
      }
    }
  }

  const isOutsideBubbles = (el) =>
    !el.closest(${q(AGENT_BUBBLE)}) && !el.closest(${q(USER_BUBBLE)});

  const alerts = [...document.querySelectorAll('[role="alert"]')]
    .filter((el) => visible(el) && isOutsideBubbles(el))
    .map((el) => (el.innerText || el.textContent || '').trim())
    .filter(Boolean);

  const rateLimitRe = /rate\\s*limit|out\\s+of\\s+credits|usage\\s+limit|limit\\s+reached|token\\s+limit|quota\\s+exceeded|too\\s+many\\s+requests|额度已用完|超出限额|達到上限/i;
  const rateLimitAlert = alerts.find((t) => rateLimitRe.test(t)) || '';
  const nonQuotaAlert = alerts.find((t) => !rateLimitRe.test(t)) || '';

  const statuses = [...document.querySelectorAll('[role="status"],[aria-live="polite"],[data-testid*="status" i],[data-testid*="connect" i]')]
    .filter((el) => visible(el) && isOutsideBubbles(el))
    .map((el) => (el.innerText || el.textContent || '').trim())
    .filter(Boolean);
  const connectingRe = /connecting\\.{0,3}|still\\s+sending|reconnecting|starting\\s+workspace|waking|đang\\s+kết\\s+nối|正在连接/i;
  const connecting = statuses.some((t) => connectingRe.test(t));

  const isLiveStopButton = (b) => {
    if (!visibleDeep(b) || b.disabled) return false;
    if (b.getAttribute('aria-disabled') === 'true') return false;
    if (b.getAttribute('data-pel-click') === 'status_activity_stop_click') return false;
    if (b.closest('aside, nav, [role="dialog"], .pointer-events-none')) return false;
    if (getComputedStyle(b).pointerEvents === 'none') return false;
    return true;
  };
  const hasStopSelector = [...document.querySelectorAll(${q(STOP_BUTTON)})].some(isLiveStopButton);
  const hasStopLabel = [...document.querySelectorAll('button,[role="button"]')].some((b) => {
    if (!isLiveStopButton(b)) return false;
    const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
    const txt = (b.innerText || '').trim();
    return /^(stop|stop\\s+generating|stop\\s+response|dừng|停止|停止生成)$/i.test(label || txt);
  });
  const generating = hasStopSelector || hasStopLabel;

  const atts = [...document.querySelectorAll(${q(ATTACHMENT)})].map((a) => {
    const v = a.querySelector('video'), i = a.querySelector('img');
    const m = v || i;
    return {
      tid: a.getAttribute('data-testid') || '',
      kind: v ? 'video' : (i ? 'image' : 'unknown'),
      src: m ? (m.currentSrc || m.src || '') : '',
      w: m ? (m.videoWidth || m.naturalWidth || 0) : 0,
      h: m ? (m.videoHeight || m.naturalHeight || 0) : 0,
    };
  });

  const bubbleSel = ${q(`${AGENT_BUBBLE},${USER_BUBBLE}`)};
  let tailOutside = '';
  if (document.body) {
    try {
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        {
          acceptNode(node) {
            if (node.nodeType === 1) {
              const tag = node.tagName;
              if (
                tag === 'SCRIPT' ||
                tag === 'STYLE' ||
                tag === 'NOSCRIPT' ||
                tag === 'TEMPLATE' ||
                node.matches?.(bubbleSel) ||
                !visible(node)
              ) {
                return NodeFilter.FILTER_REJECT;
              }
              return NodeFilter.FILTER_SKIP;
            }
            if (node.nodeType === 3) {
              return node.nodeValue && node.nodeValue.trim()
                ? NodeFilter.FILTER_ACCEPT
                : NodeFilter.FILTER_SKIP;
            }
            return NodeFilter.FILTER_SKIP;
          },
        }
      );
      const parts = [];
      let totalLen = 0;
      let cur;
      while ((cur = walker.nextNode())) {
        const chunk = cur.nodeValue.trim();
        parts.push(chunk);
        totalLen += chunk.length + 1;
        while (totalLen > 1800 && parts.length > 1) {
          totalLen -= parts.shift().length + 1;
        }
      }
      tailOutside = parts.join(' ').slice(-600);
    } catch {
      tailOutside = '';
    }
  }
  const tail = tailOutside;
  return {
    agentCount: agentBubbles.length,
    userCount: userBubbles.length,
    lastText,
    userKey,
    replyAfterUser,
    replyKeys,
    replyVersions,
    localUserFound,
    localReplyBound,
    localReplyText,
    localReplyKey,
    localReplyVersion,
    rateLimited: Boolean(rateLimitAlert),
    rateLimitText: rateLimitAlert,
    error: nonQuotaAlert,
    errorKey: nonQuotaAlert ? fnv1a(nonQuotaAlert) : '',
    connecting,
    generating,
    approval: [...document.querySelectorAll(${q(APPROVAL_CARD)})].some((c) => visible(c)),
    attachments: atts,
    tail,
    tailOutside,
  };
})()`;
}

// Default conversation snapshot script without a localRequestId filter.
export const CHAT_STATE = readChatStateScript(null);

// Click "Deny" on every pending approval card; the agent then carries on without
// the action (and the result stays private instead of becoming a public link).
export const DENY_APPROVALS = `(() => {
  const denied = [];
  for (const card of document.querySelectorAll(${q(APPROVAL_CARD)})) {
    const btn = [...card.querySelectorAll('button,[role=button]')]
      .find(b => /^(deny|decline|reject|don.t allow|từ chối|拒绝|拒絕)$/i.test((b.innerText || '').trim()));
    if (btn && !btn.disabled) {
      btn.click();
      denied.push(card.getAttribute('aria-label') || 'approval request');
    }
  }
  return denied;
})()`;

// Media links that the assistant delivered as a text bubble / anchor / <video>
// element rather than as an inline attachment presentation.
export const LAST_BUBBLE_MEDIA = `(() => {
  const raw = [...document.querySelectorAll(${q(AGENT_BUBBLE)})];
  const bubbles = raw.filter(el => !raw.some(other => other !== el && el.contains(other)));
  const b = bubbles.length ? bubbles[bubbles.length - 1] : null;
  if (!b) return { links: [], html: '' };
  const urls = [];
  const push = (u) => { if (u && !urls.includes(u)) urls.push(u); };
  b.querySelectorAll('video, source').forEach(m => push(m.currentSrc || m.src || ''));
  b.querySelectorAll('a[href]').forEach(a => push(a.href || ''));
  b.querySelectorAll('img').forEach(m => push(m.currentSrc || m.src || ''));
  const text = b.innerText || '';
  const re = /https?:\\/\\/[^\\s)<>"']+/g;
  let mm; while ((mm = re.exec(text))) push(mm[0]);
  return { links: urls, html: (b.outerHTML || '').slice(0, 2000) };
})()`;

export function fillInputScript(text) {
  return `(() => {
  const ta = document.querySelector(${q(INPUT)});
  if (!ta) return { ok: false, err: 'no-input' };
  ta.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, ${q(text)});
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  return { ok: true, len: ta.value.length };
})()`;
}

export const CLICK_SEND = `(() => {
  const btn = [...document.querySelectorAll('button,[role=button]')]
    .filter(b => b.offsetParent !== null)
    .find(b => /send|gửi|发送|傳送/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '') + ' ' + (b.getAttribute('title') || '')));
  if (!btn) return 'missing';
  if (btn.disabled) return 'disabled';
  btn.click();
  return 'clicked';
})()`;

export const INPUT_EMPTY = `!(document.querySelector(${q(INPUT)}) || { value: '' }).value`;

// Composer readiness for turn 2+: the page must be on the expected route, the
// textarea empty, and no turn still generating (Send is replaced by Stop while a
// reply streams, which silently blocks sendPrompt on warm-tab reuse).
export function composerStateScript(expectedPath = "") {
  return `(() => {
  const ta = document.querySelector(${q(INPUT)});
  const visibleDeep = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return false;
      const st = getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    return true;
  };
  const stop = [...document.querySelectorAll('button,[role="button"]')].some((b) => {
    if (!visibleDeep(b) || b.disabled) return false;
    if (b.getAttribute('aria-disabled') === 'true') return false;
    if (b.getAttribute('data-pel-click') === 'status_activity_stop_click') return false;
    if (b.closest('aside, nav, [role="dialog"], .pointer-events-none')) return false;
    if (getComputedStyle(b).pointerEvents === 'none') return false;
    const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
    const txt = (b.innerText || '').trim();
    return /^(stop|stop\\s+generating|stop\\s+response|dừng|停止|停止生成)$/i.test(label || txt);
  });
  return {
    hasInput: !!ta,
    value: ta ? ta.value : '',
    generating: stop,
    path: location.pathname,
    href: location.href,
    expectedPath: ${q(expectedPath)},
  };
})()`;
}

export const COMPOSER_STATE = composerStateScript("");

export function attachFileScript(b64, mime, filename) {
  return `(() => {
  try {
    const input = document.querySelector(${q(FILE_INPUT)});
    if (!input) return { ok: false, err: 'no-file-input' };
    const bin = atob(${q(b64)});
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], ${q(filename)}, { type: ${q(mime)} }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  } catch (e) { return { ok: false, err: String(e) }; }
})()`;
}

export function fetchAsBase64Script(url) {
  return `(async () => {
  try {
    const r = await fetch(${q(url)});
    const b = await r.blob();
    const buf = new Uint8Array(await b.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { ok: true, mime: b.type || '', b64: btoa(s) };
  } catch (e) { return { ok: false, err: String(e) }; }
})()`;
}

// ─── Quota Dialog Scripts & Parsers (Muse2Api/Dom.cs + RSC Flight) ──────────

export function quotaSettingsEntryScript(clickFallback = false) {
  return `(() => {
  const visible = (el) => {
    if (!el || el.disabled) return false;
    const rects = el.getClientRects();
    if (!rects || rects.length === 0) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
  };
  const centerOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  };
  const directSelectors = [
    '[data-testid="hatch-dock-more"]',
    '[data-testid*="settings" i]',
    '[data-testid*="user-menu" i]',
    '[data-testid*="account" i]',
    '[data-testid*="profile" i]',
    'button[aria-label*="Settings" i]',
    'button[aria-label*="Account" i]',
    'button[aria-label*="Profile" i]',
    'button[aria-label*="设置"]',
    'button[aria-label*="設定"]',
  ];
  for (const sel of directSelectors) {
    const btn = [...document.querySelectorAll(sel)].find(visible);
    if (btn) {
      const pt = centerOf(btn);
      if (${q(Boolean(clickFallback))}) btn.click();
      return { ok: true, target: sel, x: pt.x, y: pt.y };
    }
  }
  const byText = [...document.querySelectorAll('button,[role="button"]')].find((b) => {
    if (!visible(b)) return false;
    const t = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).trim();
    return /\\b(settings|account|usage|billing)\\b|设置|設定|账户|帳戶/i.test(t);
  });
  if (byText) {
    const pt = centerOf(byText);
    if (${q(Boolean(clickFallback))}) byText.click();
    return { ok: true, target: 'text-match', x: pt.x, y: pt.y };
  }
  return { ok: false };
})()`;
}

export const QUOTA_SETTINGS_ENTRY = quotaSettingsEntryScript(false);

export function quotaMenuItemScript(clickFallback = false) {
  return `(() => {
  const visible = (el) => {
    if (!el) return false;
    const rects = el.getClientRects();
    if (!rects || rects.length === 0) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
  };
  const centerOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  };
  const dialog = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].find(visible);
  if (dialog) {
    return { ok: true, alreadyOpen: true };
  }
  const items = [...document.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-collection-item], button, a')];
  const hit = items.find((el) => {
    if (!visible(el)) return false;
    const raw = (el.innerText || el.textContent || '').trim();
    const firstLine = raw.split(/\\r?\\n/)[0].trim();
    return /^(settings|usage|plan|billing|subscription|设置|用量|套餐|設定|方案)$/i.test(firstLine) ||
           /\\b(settings|usage\\s*&?\\s*billing)\\b|设置|設定|用量/i.test(raw);
  });
  if (hit) {
    const pt = centerOf(hit);
    if (${q(Boolean(clickFallback))}) hit.click();
    return { ok: true, clicked: (hit.innerText || '').trim().slice(0, 40), x: pt.x, y: pt.y };
  }
  return { ok: false };
})()`;
}

export const QUOTA_MENU_ITEM = quotaMenuItemScript(false);

export const QUOTA_DIALOG_TEXT = `(() => {
  const visible = (el) => {
    if (!el) return false;
    const rects = el.getClientRects();
    if (!rects || rects.length === 0) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
  };
  const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter(visible);
  const dialog = dialogs.length ? dialogs[dialogs.length - 1] : null;
  if (!dialog) return { ok: false, text: '' };
  let text = (dialog.innerText || dialog.textContent || '').trim();
  if (!/%/.test(text)) {
    const tabs = [...dialog.querySelectorAll('[role="tab"], button')].filter(visible);
    const usageTab = tabs.find((t) =>
      /\\b(usage|plan|billing|subscription|quota)\\b|用量|额度|額度|套餐|方案/i.test((t.innerText || '').trim())
    );
    if (usageTab) {
      usageTab.click();
      text = (dialog.innerText || dialog.textContent || '').trim();
    }
  }
  return { ok: Boolean(text), text };
})()`;

function parseCompactCount(rawNum, rawSuffix = "") {
  const cleanNum = Number.parseFloat(String(rawNum || "").replace(/,/g, ""));
  if (!Number.isFinite(cleanNum) || cleanNum < 0) return null;
  const sfx = String(rawSuffix || "").trim().toUpperCase();
  let mult = 1;
  if (sfx === "B" || sfx === "十亿" || sfx === "十億") mult = 1_000_000_000;
  else if (sfx === "M" || sfx === "百万" || sfx === "百萬") mult = 1_000_000;
  else if (sfx === "K" || sfx === "千") mult = 1_000;
  else if (sfx === "亿" || sfx === "億") mult = 100_000_000;
  else if (sfx === "万" || sfx === "萬") mult = 10_000;
  return Math.round(cleanNum * mult);
}

function parsePctFromText(text) {
  if (typeof text !== "string" || !text) return null;
  const pctPatterns = [
    /(\d+(?:\.\d+)?)\s*%\s*(?:used|已使用|已用)/i,
    /(?:used|已使用|已用)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*%/i,
    /(?:weekly\s+limit|每周限额|每週限額)[\s\S]{0,80}?(\d+(?:\.\d+)?)\s*%/i,
  ];
  for (const re of pctPatterns) {
    const m = re.exec(text);
    if (m) {
      const val = Number.parseFloat(m[1]);
      if (Number.isFinite(val)) {
        return Math.max(0, Math.min(100, Math.round(val * 100) / 100));
      }
    }
  }
  return null;
}

function parseResetScheduleText(text) {
  if (typeof text !== "string" || !text) return null;
  const resetPatterns = [
    /Weekly\s+limit\s+resets\s+(?:on|at|in)\s+([^\n.]+)/i,
    /Resets\s+(?:on|at|in)\s+([^\n.]+)/i,
    /(?:每周|每週)?(?:限额|限額|用量)?(?:将于|將於)\s*([^\n。]+?)(?:\s*重置|$)/,
    /重置(?:时间|時間)\s*[:：]\s*([^\n。]+)/,
  ];
  for (const re of resetPatterns) {
    const m = re.exec(text);
    if (m && m[1]?.trim()) {
      return m[1].trim();
    }
  }
  return null;
}

function parseExtraBalanceInfo(extraSearchSpace) {
  let extraLeft = null;
  let extraLeftLabel = null;
  if (typeof extraSearchSpace !== "string" || !extraSearchSpace.trim()) {
    return { extraLeft, extraLeftLabel };
  }

  const enPatterns = [
    /\(\s*(([\d,]+(?:\.\d+)?)\s*([KMBkmb])?(?:\s+(?:tokens?|credits?))?\s+(?:left|remaining))\s*\)/i,
    /\b(([\d,]+(?:\.\d+)?)\s*([KMBkmb])?(?:\s+(?:tokens?|credits?))?\s+(?:left|remaining))\b/i,
  ];
  for (const re of enPatterns) {
    const m = re.exec(extraSearchSpace);
    if (m) {
      extraLeftLabel = m[1].replace(/\s+/g, " ").trim();
      extraLeft = parseCompactCount(m[2], m[3]);
      return { extraLeft, extraLeftLabel };
    }
  }

  const zhPatterns = [
    /[（(]\s*((?:剩余|剩餘|还剩|還剩)\s*([\d,]+(?:\.\d+)?)\s*([KMBkmb万萬亿億千]?)(?:\s*(?:tokens?|代币|代幣|额度|額度|点数|點數))?)\s*[)）]/i,
    /((?:剩余|剩餘|还剩|還剩)\s*([\d,]+(?:\.\d+)?)\s*([KMBkmb万萬亿億千]?)(?:\s*(?:tokens?|代币|代幣|额度|額度|点数|點數))?)/i,
  ];
  for (const re of zhPatterns) {
    const m = re.exec(extraSearchSpace);
    if (m) {
      extraLeftLabel = m[1].replace(/\s+/g, " ").trim();
      extraLeft = parseCompactCount(m[2], m[3]);
      return { extraLeft, extraLeftLabel };
    }
  }

  return { extraLeft, extraLeftLabel };
}

/**
 * Parse Muse Settings / Usage dialog text across English, Simplified Chinese (zh-CN),
 * and Traditional Chinese (zh-TW), isolating the `Usage` -> `Language` section and
 * splitting cleanly at `Additional tokens` (`0% used (1B tokens left)`).
 */
export function parseMuseUsageText(text) {
  const empty = {
    plan: null,
    weeklyUsedPct: null,
    resetsAt: null,
    extraUsedPct: null,
    extraLeft: null,
    extraLeftLabel: null,
    extraNeverExpires: false,
    found: false,
  };
  if (typeof text !== "string" || !text.trim()) return empty;

  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  // Slice between standalone "Usage" header and "Language" header when full Settings modal text is passed
  const usageHeaderIdx = lines.findIndex((l) => /^(?:usage|用量|使用量)$/i.test(l));
  const languageHeaderIdx = lines.findIndex(
    (l, idx) =>
      idx > (usageHeaderIdx >= 0 ? usageHeaderIdx : 0) &&
      /^(?:language|语言|語言)$/i.test(l)
  );
  const scopedLines = lines.slice(
    usageHeaderIdx >= 0 ? usageHeaderIdx + 1 : 0,
    languageHeaderIdx >= 0 ? languageHeaderIdx : lines.length
  );
  const scopedText = scopedLines.join("\n");

  // Split at the "Additional tokens" / "Extra tokens" / "额外..." boundary
  const extraSectionStartRe =
    /^(?:additional\s+(?:tokens?|credits?|usage)|extra\s+(?:tokens?|credits?)|额外(?:代币|額度|额度|用量|点数)|額外(?:代幣|額度|用量|點數)|附加(?:代币|代幣|用量))\b/i;
  const splitIdx = scopedLines.findIndex((l) => extraSectionStartRe.test(l));
  const primaryLines = splitIdx >= 0 ? scopedLines.slice(0, splitIdx) : scopedLines;
  const extraLines = splitIdx >= 0 ? scopedLines.slice(splitIdx) : [];

  const primaryText = primaryLines.join("\n");
  const extraText = extraLines.join("\n");

  // 1. Plan tier (English / zh-CN / zh-TW)
  let plan = null;
  const enPlanMatch =
    /\b((?:Free|Pro|Plus|Max|Starter|Standard|Team|Enterprise|Ultra|Hobby)\s+plan)\b/i.exec(
      primaryText || scopedText
    ) ||
    /(?:Current\s+plan|Plan)\s*[:：]\s*((?:Free|Pro|Plus|Max|Starter|Standard|Team|Enterprise|Ultra)(?:\s+plan)?)\b/i.exec(
      primaryText || scopedText
    );
  if (enPlanMatch) {
    const rawPlan = enPlanMatch[1].trim();
    plan = /\bplan$/i.test(rawPlan)
      ? `${rawPlan.slice(0, -4).trim().replace(/^\w/, (c) => c.toUpperCase())} plan`
      : `${rawPlan.replace(/^\w/, (c) => c.toUpperCase())} plan`;
  } else {
    const zhPlanMatch =
      /((?:免费|免費|专业|專業|进阶|進階|高级|高級|标准|標準|团队|團隊|企业|企業|旗舰|旗艦|Free|Pro|Plus|Max)\s*(?:版|计划|計劃|方案|套餐))/i.exec(
        primaryText || scopedText
      ) ||
      /(?:当前套餐|當前方案|当前方案|套餐|方案)\s*[:：]\s*([^\n]+)/.exec(
        primaryText || scopedText
      );
    if (zhPlanMatch) {
      plan = zhPlanMatch[1].trim();
    }
  }

  // 2. Weekly used % and reset label
  const weeklyUsedPct = parsePctFromText(primaryText);
  const resetsAt = parseResetScheduleText(primaryText) || parseResetScheduleText(scopedText);

  // 3. Additional tokens section (`extraUsedPct`, `extraLeftLabel`, `extraLeft`, `extraNeverExpires`)
  const extraUsedPct = extraText ? parsePctFromText(extraText) : null;
  const extraNeverExpires = extraText
    ? /never\s+expires|永不过期|永不過期|永久有效/i.test(extraText)
    : false;
  const { extraLeft, extraLeftLabel } = parseExtraBalanceInfo(extraText || scopedText);

  const found = Boolean(
    plan !== null ||
      weeklyUsedPct !== null ||
      resetsAt !== null ||
      extraUsedPct !== null ||
      extraLeft !== null ||
      extraLeftLabel !== null
  );

  return {
    plan,
    weeklyUsedPct,
    resetsAt,
    extraUsedPct,
    extraLeft,
    extraLeftLabel,
    extraNeverExpires,
    found,
  };
}

function extractBalancedJsonObject(str, openBraceIdx) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBraceIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = inString;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return str.slice(openBraceIdx, i + 1);
    }
  }
  return null;
}

function findSubscriptionObject(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      const hit = findSubscriptionObject(item);
      if (hit) return hit;
    }
    return null;
  }
  if (candidate.subscription && typeof candidate.subscription === "object") {
    return candidate.subscription;
  }
  if (
    candidate.subscriptionType !== undefined ||
    candidate.usageRowLabel !== undefined ||
    candidate.topupRowValueLabel !== undefined ||
    (candidate.usage && typeof candidate.usage === "object" && candidate.usage.percentUsed !== undefined)
  ) {
    return candidate;
  }
  for (const val of Object.values(candidate)) {
    if (val && typeof val === "object") {
      const hit = findSubscriptionObject(val);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Parse Next.js RSC Flight payload (`1:{"success":true,"subscription":{...}}`) or JSON
 * response containing Muse's `subscription` object.
 */
export function parseMuseSubscriptionPayload(rawInput) {
  const empty = {
    plan: null,
    tierName: null,
    weeklyUsedPct: null,
    resetAtIso: null,
    resetsAt: null,
    extraUsedPct: null,
    extraLeft: null,
    extraLeftLabel: null,
    extraNeverExpires: false,
    found: false,
  };
  if (!rawInput) return empty;

  let sub = null;
  if (typeof rawInput === "object") {
    sub = findSubscriptionObject(rawInput);
  } else if (typeof rawInput === "string") {
    if (!rawInput.includes("subscription")) return empty;
    try {
      sub = findSubscriptionObject(JSON.parse(rawInput));
    } catch {
      for (const line of rawInput.split(/\r?\n/)) {
        if (!line.includes("subscription")) continue;
        const stripped = line.trim().replace(/^[0-9a-zA-Z]+:/, "");
        try {
          sub = findSubscriptionObject(JSON.parse(stripped));
          if (sub) break;
        } catch {
          /* try balanced brace scan below */
        }
      }
      if (!sub) {
        const keyRe = /"subscription"\s*:\s*\{/g;
        let m;
        while ((m = keyRe.exec(rawInput)) !== null) {
          const braceIdx = rawInput.indexOf("{", m.index + 14);
          const rawObj = braceIdx >= 0 ? extractBalancedJsonObject(rawInput, braceIdx) : null;
          if (rawObj) {
            try {
              const parsed = JSON.parse(rawObj);
              sub = findSubscriptionObject(parsed);
              if (sub) break;
            } catch {
              /* continue */
            }
          }
        }
      }
    }
  }

  if (!sub || typeof sub !== "object") return empty;

  const tierName = typeof sub.tier?.name === "string" && sub.tier.name.trim() ? sub.tier.name.trim() : null;
  let plan =
    typeof sub.usageRowLabel === "string" && sub.usageRowLabel.trim()
      ? sub.usageRowLabel.trim()
      : null;
  if (!plan && typeof sub.subscriptionType === "string" && sub.subscriptionType.trim()) {
    const sType = sub.subscriptionType.trim();
    plan = `${sType.charAt(0).toUpperCase()}${sType.slice(1).toLowerCase()} plan`;
  }
  if (!plan && tierName) {
    plan = tierName;
  }

  let weeklyUsedPct = null;
  if (typeof sub.usage?.percentUsed === "number" && Number.isFinite(sub.usage.percentUsed)) {
    weeklyUsedPct = Math.max(0, Math.min(100, Math.round(sub.usage.percentUsed * 100) / 100));
  } else if (typeof sub.usageRowValueLabel === "string") {
    weeklyUsedPct = parsePctFromText(sub.usageRowValueLabel);
  }

  let resetAtIso = null;
  const rawResetsAt = sub.usage?.resetsAt;
  if (typeof rawResetsAt === "number" && Number.isFinite(rawResetsAt) && rawResetsAt > 0) {
    const ms = rawResetsAt > 1e12 ? rawResetsAt : rawResetsAt * 1000;
    resetAtIso = new Date(ms).toISOString();
  } else if (typeof rawResetsAt === "string" && rawResetsAt.trim()) {
    const trimmed = rawResetsAt.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        resetAtIso = new Date(num > 1e12 ? num : num * 1000).toISOString();
      }
    } else {
      const ts = Date.parse(trimmed);
      if (Number.isFinite(ts)) resetAtIso = new Date(ts).toISOString();
    }
  }

  const resetsAt =
    typeof sub.statusSubtitle === "string" && sub.statusSubtitle.trim()
      ? parseResetScheduleText(sub.statusSubtitle) || sub.statusSubtitle.trim()
      : null;

  const topupValueText = typeof sub.topupRowValueLabel === "string" ? sub.topupRowValueLabel : "";
  let extraUsedPct = topupValueText ? parsePctFromText(topupValueText) : null;
  let { extraLeft, extraLeftLabel } = parseExtraBalanceInfo(topupValueText);

  if (
    extraUsedPct === null &&
    typeof sub.topupBalance === "number" &&
    typeof sub.topupTotal === "number" &&
    sub.topupTotal > 0
  ) {
    const usedRatio = ((sub.topupTotal - sub.topupBalance) / sub.topupTotal) * 100;
    extraUsedPct = Math.max(0, Math.min(100, Math.round(usedRatio * 100) / 100));
  }
  if (extraLeft === null && typeof sub.topupBalance === "number" && Number.isFinite(sub.topupBalance)) {
    extraLeft = sub.topupBalance;
  }

  const hasTopup =
    extraUsedPct !== null ||
    extraLeftLabel !== null ||
    (typeof sub.topupBalance === "number" && sub.topupBalance > 0);
  const extraNeverExpires = Boolean(hasTopup && !sub.topupExpiresAt);

  const found = Boolean(
    plan !== null ||
      weeklyUsedPct !== null ||
      resetAtIso !== null ||
      resetsAt !== null ||
      hasTopup
  );

  return {
    plan,
    tierName,
    weeklyUsedPct,
    resetAtIso,
    resetsAt,
    extraUsedPct,
    extraLeft,
    extraLeftLabel,
    extraNeverExpires,
    found,
  };
}
