/**
 * Convert Markdown text to Telegram-safe HTML.
 *
 * Supported constructs:
 * - Fenced code blocks: ```lang\n...\n``` -> <pre><code class="language-lang">...</code></pre>
 * - Inline code: `...` -> <code>...</code>
 * - Headings: # .. ###### Title -> <b>Title</b>
 * - Bold: **text** / __text__ -> <b>text</b>
 * - Italic: *text* -> <i>text</i>
 * - Strikethrough: ~~text~~ -> <s>text</s>
 * - Links: [label](https://...) -> <a href="...">label</a> (http/https only)
 * - Blockquotes: consecutive > lines -> <blockquote>...</blockquote>
 * - Safe HTML escaping (&, <, >) outside generated Telegram HTML tags.
 */

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(str) {
  return str.replace(/"/g, '&quot;');
}

function sanitizeLang(lang) {
  return lang.trim().replace(/[^a-zA-Z0-9_+#.-]/g, '');
}

/**
 * Convert a Markdown string into Telegram-compatible HTML.
 * @param {string} [md='']
 * @returns {string}
 */
export function markdownToTelegramHtml(md = '') {
  if (md == null) return '';
  let text = String(md).replace(/\r\n?/g, '\n');
  if (!text) return '';

  const placeholders = [];
  const stash = (html) => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\uE000PH${idx}\uE001`;
  };

  // 1. Extract fenced code blocks before any escaping or inline formatting.
  text = text.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, rawLang, code) => {
    const lang = sanitizeLang(rawLang);
    const trimmedCode = code.endsWith('\n') ? code.slice(0, -1) : code;
    const escapedCode = escapeHtml(trimmedCode);
    const openTag = lang ? `<pre><code class="language-${lang}">` : '<pre><code>';
    return stash(`${openTag}${escapedCode}</code></pre>`);
  });

  // 2. Extract inline code spans before escaping or inline formatting.
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    return stash(`<code>${escapeHtml(code)}</code>`);
  });

  // 3. Escape all remaining raw HTML characters so user/model HTML cannot leak.
  text = escapeHtml(text);

  // 4. Process block-level constructs (blockquotes & headings) line by line.
  const lines = text.split('\n');
  const outLines = [];
  let quoteBuf = [];

  const flushQuote = () => {
    if (quoteBuf.length > 0) {
      outLines.push(`<blockquote>${quoteBuf.join('\n')}</blockquote>`);
      quoteBuf = [];
    }
  };

  for (const line of lines) {
    const quoteMatch = line.match(/^&gt; ?(.*)$/);
    if (quoteMatch) {
      quoteBuf.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    const headingMatch = line.match(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/);
    if (headingMatch) {
      outLines.push(`<b>${headingMatch[1]}</b>`);
    } else {
      outLines.push(line);
    }
  }
  flushQuote();

  text = outLines.join('\n');

  // 5. Links: [label](http(s)://...) — only allow http: and https: URLs.
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label, url) => {
    return `<a href="${escapeAttr(url)}">${label}</a>`;
  });

  // 6. Inline formatting: bold, strikethrough, italic.
  text = text.replace(/\*\*([^\n*]+(?:\*(?!\*)[^\n*]*)*)\*\*/g, '<b>$1</b>');
  text = text.replace(/(?<!\w)__([^\n_]+(?:_(?!_)[^\n_]*)*)__(?!\w)/g, '<b>$1</b>');
  text = text.replace(/~~([^\n~]+)~~/g, '<s>$1</s>');
  text = text.replace(/(?<!\*)\*(?!\s)([^\n*]+?)(?<!\s)\*(?!\*)/g, '<i>$1</i>');

  // 7. Restore stashed code blocks and inline code spans.
  text = text.replace(/\uE000PH(\d+)\uE001/g, (_, idx) => placeholders[Number(idx)]);

  return text;
}
