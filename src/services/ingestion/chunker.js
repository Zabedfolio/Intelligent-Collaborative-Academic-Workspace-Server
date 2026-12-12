const DEFAULT_SEPARATORS = ['\n\n', '\n', '. ', '? ', '! ', '; ', ', ', ' ', ''];

/**
 * Estimates token count (~4 characters per token for English/academic text).
 */
function estimateTokenCount(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Recursively splits text into segments whose estimated token count <= maxTokens.
 */
function splitBySeparators(text, maxTokens, separators = DEFAULT_SEPARATORS) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (estimateTokenCount(trimmed) <= maxTokens) return [trimmed];

  const [sep, ...remainingSeps] = separators;
  if (sep === undefined) return [trimmed];

  const rawParts = sep === '' ? [...trimmed] : trimmed.split(sep);
  const parts = [];

  for (let i = 0; i < rawParts.length; i += 1) {
    const piece = sep && sep.trim() && i < rawParts.length - 1 ? `${rawParts[i]}${sep.trimEnd()}` : rawParts[i];
    if (piece.trim()) parts.push(piece.trim());
  }

  // If separator didn't split at all, move to next finer separator
  if (parts.length <= 1) {
    return remainingSeps.length
      ? splitBySeparators(trimmed, maxTokens, remainingSeps)
      : hardSplitByChars(trimmed, maxTokens * 4);
  }

  const output = [];
  for (const part of parts) {
    if (estimateTokenCount(part) <= maxTokens) {
      output.push(part);
    } else if (remainingSeps.length > 0) {
      output.push(...splitBySeparators(part, maxTokens, remainingSeps));
    } else {
      output.push(...hardSplitByChars(part, maxTokens * 4));
    }
  }
  return output;
}

function hardSplitByChars(text, maxChars) {
  const result = [];
  for (let i = 0; i < text.length; i += maxChars) {
    const slice = text.slice(i, i + maxChars).trim();
    if (slice) result.push(slice);
  }
  return result;
}

function getTailOverlap(text, overlapTokens) {
  if (!overlapTokens || overlapTokens <= 0) return '';
  const targetChars = overlapTokens * 4;
  if (text.length <= targetChars) return text;

  const tail = text.slice(text.length - targetChars);
  // Snap to first word boundary inside the tail so we don't start mid-word
  const firstSpace = tail.indexOf(' ');
  return firstSpace > 0 && firstSpace < tail.length - 1 ? tail.slice(firstSpace + 1).trim() : tail.trim();
}

/**
 * Recursive semantic character splitter targeting ~500-800 tokens with ~100-token overlap.
 */
function recursiveSplitText(
  text,
  { targetTokens = 650, maxTokens = 800, overlapTokens = 100 } = {}
) {
  const clean = String(text || '').trim();
  if (!clean) return [];

  if (estimateTokenCount(clean) <= maxTokens) {
    return [clean];
  }

  const segments = splitBySeparators(clean, targetTokens);
  const chunks = [];
  let current = '';

  for (const seg of segments) {
    const candidate = current ? `${current}\n${seg}` : seg;
    if (estimateTokenCount(candidate) <= maxTokens) {
      current = candidate;
    } else {
      if (current) {
        chunks.push(current.trim());
        const overlap = getTailOverlap(current, overlapTokens);
        const withOverlap = overlap ? `${overlap}\n${seg}` : seg;
        current =
          estimateTokenCount(withOverlap) <= maxTokens ? withOverlap : seg;
      } else {
        chunks.push(seg);
        current = '';
      }
    }
  }

  if (current && current.trim()) {
    chunks.push(current.trim());
  }

  return chunks;
}

/**
 * Chunks extracted pages while preserving exact pageNo and document provenance on every chunk.
 * @param {Array<{ pageNo: number, text: string }>} pages
 * @param {{ documentTitle?: string, topic?: string, examType?: string }} provenance
 */
function chunkExtractedPages(pages, provenance = {}, options = {}) {
  const chunks = [];

  for (const page of pages) {
    const pageNo = Number(page.pageNo);
    const pageChunks = recursiveSplitText(page.text, options);

    for (const chunkText of pageChunks) {
      chunks.push({
        pageNo,
        chunkText,
        tokenCount: estimateTokenCount(chunkText),
        documentTitle: provenance.documentTitle || '',
        topic: provenance.topic || 'general',
        examType: provenance.examType || 'general'
      });
    }
  }

  return chunks;
}

module.exports = {
  estimateTokenCount,
  recursiveSplitText,
  chunkExtractedPages
};
