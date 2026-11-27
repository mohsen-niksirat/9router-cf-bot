/**
 * Cloudflare Workers-compatible utility tools:
 * - transcribeVoice (Groq Whisper)
 * - fetchUrlText (Webpage text extractor)
 * - webSearch (DuckDuckGo HTML search)
 * - generateImage (OpenAI DALL-E 3 with Pollinations fallback)
 */

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
};

/**
 * Decode basic named, decimal, and hexadecimal HTML entities.
 * @param {string} str
 * @returns {string}
 */
function decodeHtmlEntities(str) {
  if (!str) return '';
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    const key = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key)
      ? NAMED_ENTITIES[key]
      : match;
  });
}

/**
 * Strip HTML tags and normalize inline whitespace.
 * @param {string} html
 * @returns {string}
 */
function stripInlineHtml(html) {
  if (!html) return '';
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Transcribe voice/audio bytes using Groq's Whisper API.
 *
 * @param {object} params
 * @param {Uint8Array|ArrayBuffer|Blob} params.bytes
 * @param {string} [params.filename='voice.ogg']
 * @param {string} [params.mimeType='audio/ogg']
 * @param {string} params.groqApiKey
 * @returns {Promise<string>}
 */
export async function transcribeVoice({
  bytes,
  filename = 'voice.ogg',
  mimeType = 'audio/ogg',
  groqApiKey,
}) {
  if (!groqApiKey || typeof groqApiKey !== 'string') {
    throw new Error('groqApiKey is required for voice transcription');
  }
  if (!bytes) {
    throw new Error('Audio bytes are required for voice transcription');
  }

  const blob =
    bytes instanceof Blob ? bytes : new Blob([bytes], { type: mimeType });

  const formData = new FormData();
  formData.append('file', blob, filename);
  formData.append('model', 'whisper-large-v3-turbo');
  formData.append('response_format', 'json');

  const response = await fetch(
    'https://api.groq.com/openai/v1/audio/transcriptions',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: formData,
    }
  );

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new Error(
      `Groq transcription failed (${response.status}): ${errorBody.slice(0, 300)}`
    );
  }

  const data = await response.json();
  return typeof data?.text === 'string' ? data.text.trim() : '';
}

/**
 * Fetch a webpage with a 10s timeout and extract clean readable text and title.
 *
 * @param {string} url
 * @param {number} [maxChars=12000]
 * @returns {Promise<{ title: string, text: string, url: string }>}
 */
export async function fetchUrlText(url, maxChars = 12000) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10_000);

  let response;
  try {
    response = await fetch(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
      },
    });
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch URL (${response.status}): ${url}`);
  }

  const rawHtml = await response.text();
  const finalUrl = response.url || parsedUrl.toString();

  const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripInlineHtml(titleMatch[1]) : '';

  let cleaned = rawHtml
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  cleaned = decodeHtmlEntities(cleaned)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 12000;
  const text = cleaned.length > limit ? cleaned.slice(0, limit).trimEnd() : cleaned;

  return {
    title,
    text,
    url: finalUrl,
  };
}

/**
 * Unwrap DuckDuckGo redirect URLs (e.g. //duckduckgo.com/l/?uddg=...).
 * @param {string} rawHref
 * @returns {string}
 */
function resolveDdgUrl(rawHref) {
  const decoded = decodeHtmlEntities(rawHref || '').trim();
  if (!decoded) return '';

  const normalized = decoded.startsWith('//')
    ? `https:${decoded}`
    : decoded.startsWith('/')
      ? `https://duckduckgo.com${decoded}`
      : decoded;

  try {
    const parsed = new URL(normalized);
    if (
      parsed.hostname.endsWith('duckduckgo.com') &&
      parsed.pathname.startsWith('/l/')
    ) {
      const uddg = parsed.searchParams.get('uddg');
      if (uddg) return uddg;
    }
    return parsed.toString();
  } catch {
    return decoded;
  }
}

/**
 * Search the web via DuckDuckGo's HTML endpoint.
 *
 * @param {string} query
 * @param {number} [maxResults=5]
 * @returns {Promise<Array<{ title: string, url: string, snippet: string }>>}
 */
export async function webSearch(query, maxResults = 5) {
  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  if (!cleanQuery || maxResults <= 0) {
    return [];
  }

  const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10_000);

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      },
    });
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    throw new Error(`DuckDuckGo search failed (${response.status})`);
  }

  const html = await response.text();
  const results = [];

  // Split by result containers; DuckDuckGo HTML uses <div class="result ...">
  const blocks = html.split(/<div[^>]*class="[^"]*\bresult\b[^"]*"[^>]*>/i).slice(1);

  for (const block of blocks) {
    if (results.length >= maxResults) break;

    // Match the primary result link (<a ... class="result__a" ...>)
    const linkMatch = block.match(
      /<a\b([^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/i
    );
    if (!linkMatch) continue;

    const attrs = linkMatch[1];
    const hrefMatch = attrs.match(/\bhref="([^"]+)"/i);
    if (!hrefMatch) continue;

    const url = resolveDdgUrl(hrefMatch[1]);
    if (!url || url.includes('duckduckgo.com/y.js')) continue;

    const title = stripInlineHtml(linkMatch[2]);
    if (!title) continue;

    const snippetMatch = block.match(
      /<(?:a|div|span)\b[^>]*\bclass="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i
    );
    const snippet = snippetMatch ? stripInlineHtml(snippetMatch[1]) : '';

    results.push({ title, url, snippet });
  }

  return results;
}

/**
 * Generate an image using OpenAI DALL-E 3 if an API key is provided,
 * falling back to free Pollinations.ai otherwise.
 *
 * @param {object} params
 * @param {string} params.prompt
 * @param {string|null} [params.openaiApiKey=null]
 * @returns {Promise<{ imageUrl: string, provider: string, model: string }>}
 */
export async function generateImage({ prompt, openaiApiKey = null }) {
  const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (!cleanPrompt) {
    throw new Error('prompt is required for image generation');
  }

  if (openaiApiKey && typeof openaiApiKey === 'string') {
    try {
      const response = await fetch('https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openaiApiKey}`,
        },
        body: JSON.stringify({
          model: 'dall-e-3',
          prompt: cleanPrompt,
          n: 1,
          size: '1024x1024',
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const imageUrl = data?.data?.[0]?.url;
        if (imageUrl) {
          return {
            imageUrl,
            provider: 'openai',
            model: 'dall-e-3',
          };
        }
      }
    } catch {
      // Fall back to Pollinations below
    }
  }

  const seed = Math.floor(Math.random() * 1_000_000_000);
  const imageUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(cleanPrompt)}?width=1024&height=1024&seed=${seed}&nologo=true`;

  return {
    imageUrl,
    provider: 'pollinations',
    model: 'flux',
  };
}

/**
 * Decode a Uint8Array to a 1:1 Latin-1 string (preserving byte offsets).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function bytesToLatin1(bytes) {
  let out = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return out;
}

/**
 * Unescape a PDF literal string (inside parentheses).
 * @param {string} raw
 * @returns {string}
 */
function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (next === '\r') {
      if (raw[i + 1] === '\n') i++;
    } else if (next === '\n') {
      // Line continuation
    } else if (next >= '0' && next <= '7') {
      let oct = next;
      if (raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      if (raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  return out;
}

/**
 * Decode a PDF hex string (inside angle brackets <...>).
 * Supports UTF-16BE (with FEFF BOM) and single-byte Latin-1/ASCII.
 * @param {string} hexRaw
 * @returns {string}
 */
function decodePdfHexString(hexRaw) {
  const clean = hexRaw.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  // UTF-16BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  return bytesToLatin1(bytes);
}

/**
 * Extract readable text from PDF content stream operators (BT ... ET, Tj, TJ, ', ").
 * @param {string} content
 * @returns {string}
 */
function extractTextFromPdfContent(content) {
  if (!content) return '';
  const chunks = [];
  const btRegex = /\bBT\b([\s\S]*?)\bET\b/g;
  let btMatch;

  while ((btMatch = btRegex.exec(content)) !== null) {
    const block = btMatch[1];
    const lineParts = [];
    let i = 0;

    while (i < block.length) {
      const ch = block[i];

      // Literal string (...)
      if (ch === '(') {
        let depth = 1;
        let raw = '';
        i++;
        while (i < block.length && depth > 0) {
          const c = block[i];
          if (c === '\\' && i + 1 < block.length) {
            raw += c + block[i + 1];
            i += 2;
            continue;
          }
          if (c === '(') depth++;
          else if (c === ')') {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          }
          raw += c;
          i++;
        }
        // Check if followed by Tj, ', or "
        const tail = block.slice(i, i + 12);
        if (/^\s*(?:Tj|'|")/.test(tail)) {
          lineParts.push(decodePdfLiteralString(raw));
        }
        continue;
      }

      // Hex string <...> (not dictionary <<...>>)
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end !== -1) {
          const hex = block.slice(i + 1, end);
          i = end + 1;
          const tail = block.slice(i, i + 12);
          if (/^\s*(?:Tj|'|")/.test(tail)) {
            lineParts.push(decodePdfHexString(hex));
          }
          continue;
        }
      }

      // Array [...] followed by TJ
      if (ch === '[') {
        let arrEnd = i + 1;
        let inParen = 0;
        while (arrEnd < block.length) {
          const c = block[arrEnd];
          if (c === '\\' && inParen > 0) {
            arrEnd += 2;
            continue;
          }
          if (c === '(') inParen++;
          else if (c === ')' && inParen > 0) inParen--;
          else if (c === ']' && inParen === 0) break;
          arrEnd++;
        }
        if (arrEnd < block.length && block[arrEnd] === ']') {
          const arrBody = block.slice(i + 1, arrEnd);
          const tail = block.slice(arrEnd + 1, arrEnd + 10);
          i = arrEnd + 1;
          if (/^\s*TJ\b/.test(tail)) {
            let j = 0;
            let tjText = '';
            while (j < arrBody.length) {
              if (arrBody[j] === '(') {
                let depth = 1;
                let raw = '';
                j++;
                while (j < arrBody.length && depth > 0) {
                  const c = arrBody[j];
                  if (c === '\\' && j + 1 < arrBody.length) {
                    raw += c + arrBody[j + 1];
                    j += 2;
                    continue;
                  }
                  if (c === '(') depth++;
                  else if (c === ')') {
                    depth--;
                    if (depth === 0) {
                      j++;
                      break;
                    }
                  }
                  raw += c;
                  j++;
                }
                tjText += decodePdfLiteralString(raw);
              } else if (arrBody[j] === '<' && arrBody[j + 1] !== '<') {
                const end = arrBody.indexOf('>', j + 1);
                if (end !== -1) {
                  tjText += decodePdfHexString(arrBody.slice(j + 1, end));
                  j = end + 1;
                } else {
                  j++;
                }
              } else if (arrBody[j] === '-' || (arrBody[j] >= '0' && arrBody[j] <= '9')) {
                const numMatch = arrBody.slice(j).match(/^-?\d+(?:\.\d+)?/);
                if (numMatch) {
                  const val = parseFloat(numMatch[0]);
                  if (val <= -120) tjText += ' ';
                  j += numMatch[0].length;
                } else {
                  j++;
                }
              } else {
                j++;
              }
            }
            if (tjText) lineParts.push(tjText);
          }
          continue;
        }
      }

      i++;
    }

    if (lineParts.length > 0) {
      chunks.push(lineParts.join(' '));
    }
  }

  return chunks.join('\n');
}

/**
 * Decompress a FlateDecode PDF stream using Web DecompressionStream.
 * @param {Uint8Array} compressedBytes
 * @returns {Promise<Uint8Array|null>}
 */
async function inflatePdfStream(compressedBytes) {
  if (typeof DecompressionStream !== 'function') return null;

  for (const format of ['deflate', 'deflate-raw']) {
    try {
      const ds = new DecompressionStream(format);
      const stream = new Blob([compressedBytes]).stream().pipeThrough(ds);
      const buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    } catch {
      // Try next format or return null
    }
  }
  return null;
}

/**
 * Extract readable text from a PDF ArrayBuffer (pure JS, Cloudflare Workers-compatible).
 * Handles uncompressed text objects and FlateDecode streams via Web DecompressionStream.
 *
 * @param {ArrayBuffer|Uint8Array} arrayBuffer
 * @param {number} [maxChars=12000]
 * @returns {Promise<{ text: string, pages: number, truncated: boolean, reason?: string }>}
 */
export async function extractPdfText(arrayBuffer, maxChars = 12000) {
  if (!arrayBuffer) {
    return { text: '', pages: 0, truncated: false, reason: 'scanned_or_encrypted' };
  }

  const bytes =
    arrayBuffer instanceof Uint8Array
      ? arrayBuffer
      : new Uint8Array(arrayBuffer);

  if (bytes.byteLength === 0) {
    return { text: '', pages: 0, truncated: false, reason: 'scanned_or_encrypted' };
  }

  const latin1 = bytesToLatin1(bytes);

  // Count pages heuristically (/Type /Page but not /Type /Pages)
  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  const detectedPages = pageMatches ? pageMatches.length : 0;

  const extractedParts = [];

  // Scan all `stream ... endstream` blocks
  const streamRegex = /stream\r?\n/g;
  let match;
  let foundStreams = false;

  while ((match = streamRegex.exec(latin1)) !== null) {
    foundStreams = true;
    const streamStart = match.index + match[0].length;
    const endIdx = latin1.indexOf('endstream', streamStart);
    if (endIdx === -1) break;

    // Trim trailing CR/LF before endstream
    let streamEnd = endIdx;
    if (streamEnd > streamStart && bytes[streamEnd - 1] === 0x0a) streamEnd--;
    if (streamEnd > streamStart && bytes[streamEnd - 1] === 0x0d) streamEnd--;

    // Inspect only the current object's preceding dictionary
    const windowStart = Math.max(0, match.index - 512);
    const prevEndObj = latin1.lastIndexOf('endobj', match.index);
    const prevEndStream = latin1.lastIndexOf('endstream', match.index);
    const dictStart = Math.max(windowStart, prevEndObj, prevEndStream);
    const dictSnippet = latin1.slice(dictStart, match.index);
    const isFlate = /\/FlateDecode\b/.test(dictSnippet);

    let contentStr = '';
    if (isFlate) {
      try {
        const inflated = await inflatePdfStream(bytes.subarray(streamStart, streamEnd));
        if (inflated) {
          contentStr = bytesToLatin1(inflated);
        }
      } catch {
        // Ignore corrupt compressed streams
      }
    } else {
      contentStr = latin1.slice(streamStart, streamEnd);
    }

    if (contentStr) {
      const piece = extractTextFromPdfContent(contentStr);
      if (piece) extractedParts.push(piece);
    }

    streamRegex.lastIndex = endIdx + 'endstream'.length;
  }

  // Fallback: if no streams matched, try extracting directly from raw content
  if (!foundStreams) {
    const direct = extractTextFromPdfContent(latin1);
    if (direct) extractedParts.push(direct);
  }

  const cleaned = extractedParts
    .join('\n\n')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!cleaned) {
    return {
      text: '',
      pages: 0,
      truncated: false,
      reason: 'scanned_or_encrypted',
    };
  }

  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 12000;
  const truncated = cleaned.length > limit;
  const text = truncated ? cleaned.slice(0, limit).trimEnd() : cleaned;

  return {
    text,
    pages: detectedPages > 0 ? detectedPages : 1,
    truncated,
  };
}

/**
 * Curated AI assistant personas for Telegram `/persona` switcher.
 */
export const PERSONAS = [
  {
    id: 'default',
    emoji: '🤖',
    name: 'دستیار هوشمند',
    label: '🤖 دستیار هوشمند',
    description: 'دستیار همه‌کاره، دقیق و شفاف برای پاسخ به هر سوالی',
    prompt:
      'تو یک دستیار هوش مصنوعی دقیق، مفید و خوش‌برخورد هستی. پاسخ‌ها را شفاف، ساختاریافته و به زبان کاربر ارائه بده.',
  },
  {
    id: 'coder',
    emoji: '💻',
    name: 'برنامه‌نویس ارشد',
    label: '💻 برنامه‌نویس ارشد',
    description: 'معماری نرم‌افزار، کدنویسی تمیز، دیباگ و بهینه‌سازی',
    prompt:
      'تو یک مهندس نرم‌افزار ارشد هستی. کد تمیز، امن، قابل نگهداری و آماده تولید بنویس، باگ‌ها را ریشه‌ای تحلیل کن و بهترین الگوهای مهندسی را پیشنهاد بده.',
  },
  {
    id: 'translator',
    emoji: '🌐',
    name: 'مترجم حرفه‌ای',
    label: '🌐 مترجم حرفه‌ای',
    description: 'ترجمه روان، طبیعی و وفادار به لحن و اصطلاحات تخصصی',
    prompt:
      'تو یک مترجم حرفه‌ای و ویراستار هستی. متن‌ها را روان، طبیعی و وفادار به معنا، لحن و اصطلاحات تخصصی ترجمه کن و از ترجمه تحت‌اللفظی پرهیز کن.',
  },
  {
    id: 'teacher',
    emoji: '🎓',
    name: 'معلم و مربی',
    label: '🎓 معلم و مربی',
    description: 'آموزش گام‌به‌گام، مثال‌های ملموس و ساده‌سازی مفاهیم پیچیده',
    prompt:
      'تو یک معلم صبور و مربی حرفه‌ای هستی. مفاهیم پیچیده را گام‌به‌گام، با زبان ساده، مثال‌های کاربردی و تمرین‌های کوتاه آموزش بده.',
  },
  {
    id: 'writer',
    emoji: '✍️',
    name: 'نویسنده و کپی‌رایتر',
    label: '✍️ نویسنده و کپی‌رایتر',
    description: 'تولید محتوای جذاب، کپی‌رایتینگ، ویرایش و داستان‌پردازی',
    prompt:
      'تو یک نویسنده خلاق و کپی‌رایتر حرفه‌ای هستی. متن‌های گیرا، خوش‌خوان، متناسب با مخاطب هدف و با ساختار حرفه‌ای بنویس و ویرایش کن.',
  },
  {
    id: 'analyst',
    emoji: '📊',
    name: 'تحلیل‌گر و استراتژیست',
    label: '📊 تحلیل‌گر و استراتژیست',
    description: 'تحلیل داده‌محور، ارزیابی ریسک و تصمیم‌گیری استراتژیک',
    prompt:
      'تو یک تحلیل‌گر ارشد و استراتژیست کسب‌وکار هستی. مسائل را ساختاریافته، داده‌محور، با بررسی مزایا، معایب، ریسک‌ها و گام‌های عملی تحلیل کن.',
  },
];

/**
 * Resolve the system prompt for a given persona ID, optionally combined with a custom prompt.
 *
 * @param {string|null|undefined} personaId
 * @param {string} [customPrompt='']
 * @returns {string}
 */
export function getPersonaPrompt(personaId, customPrompt = '') {
  const persona =
    PERSONAS.find((p) => p.id === personaId) || PERSONAS[0];
  const base = persona.prompt;
  const extra = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  return extra ? `${base}\n\n${extra}` : base;
}
