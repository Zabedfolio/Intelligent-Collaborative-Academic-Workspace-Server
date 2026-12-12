const {
  getCachedAnswer,
  setCachedAnswer,
  recordUsage,
  getCacheMetrics
} = require('../services/ragCacheService');
const { trackUsageAsync, getRecentUsageLogs } = require('../services/usageTracker');

/**
 * Grounded RAG execution placeholder (runs only on cache miss).
 * In production this invokes embedding + vector search + Gemini LLM.
 */
async function executeGroundedRag({ courseId, examType, message }) {
  const citations = [
    {
      resourceId: `${courseId}-lecture-4`,
      resourceTitle: 'Lecture 4: Core Concepts & Derivations',
      pageNo: 18,
      snippet: 'Teacher-approved lecture slide explaining the primary theorem and boundary conditions.'
    }
  ];

  const answerText = `Based on the approved materials for **${courseId}** (${examType} scope), here is the grounded explanation for your question ("${message}"):\n\n- The key principle is covered in [doc: Lecture 4: Core Concepts & Derivations, page: 18].\n- All derivations strictly follow your instructor's uploaded syllabus.`;

  return {
    answerText,
    citations,
    confidenceScore: 0.94,
    groundingLevel: 'strict-course',
    promptTokens: Math.max(12, Math.ceil(String(message || '').length / 4)),
    contextTokens: 420,
    completionTokens: Math.max(30, Math.ceil(answerText.length / 4)),
    tokenCount: Math.max(40, Math.ceil(answerText.length / 4)) + 432
  };
}

/**
 * POST /api/v1/tutor/chat
 * Checks Redis cache before embedding or vector search.
 */
const chatWithTutor = async (req, res) => {
  const requestStart = performance.now();
  try {
    const { courseId, examType = 'midterm', message } = req.body || {};

    if (!courseId || !message || !String(message).trim()) {
      return res.status(400).json({
        success: false,
        error: 'courseId and message are required.'
      });
    }

    const wantsSse = (req.headers.accept || '').includes('text/event-stream');

    // 1. Check Redis cache BEFORE embedding or vector search
    const cacheResult = await getCachedAnswer(courseId, examType, message);

    if (cacheResult.hit) {
      const { payload, latencyMs } = cacheResult;

      // Asynchronous zero-latency token usage logging (FR-30)
      trackUsageAsync({
        userId: req.user?.id || req.user?._id || req.body?.userId,
        courseId,
        queryType: 'tutor',
        promptTokens: 0,
        contextTokens: 0,
        completionTokens: 0,
        cacheHit: true
      });

      if (wantsSse) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.write(`event: meta\ndata: ${JSON.stringify({
          citations: payload.citations || [],
          confidenceScore: payload.confidenceScore,
          groundingLevel: 'strict-course',
          cached: true,
          cacheHit: true,
          latencyMs,
          quota: req.quotaStatus
        })}\n\n`);
        res.write(`event: token\ndata: ${JSON.stringify({ token: payload.answerText })}\n\n`);
        res.write(`event: done\ndata: ${JSON.stringify({
          content: payload.answerText,
          citations: payload.citations || [],
          confidenceScore: payload.confidenceScore,
          cached: true,
          cacheHit: true,
          latencyMs,
          quota: req.quotaStatus
        })}\n\n`);
        return res.end();
      }

      return res.status(200).json({
        success: true,
        cached: true,
        cacheHit: true,
        llmCalled: false,
        latencyMs,
        quota: req.quotaStatus,
        data: payload
      });
    }

    // 2. Cache miss -> Execute RAG, stream/return to student, and write to Redis asynchronously
    const ragResult = await executeGroundedRag({ courseId, examType, message });
    const latencyMs = Math.max(1, Math.round((performance.now() - requestStart) * 100) / 100);

    recordUsage({
      courseId,
      examType,
      cacheHit: false,
      latencyMs,
      tokenCount: ragResult.tokenCount,
      cacheKey: cacheResult.key
    });

    // Asynchronous zero-latency token usage logging (FR-30)
    trackUsageAsync({
      userId: req.user?.id || req.user?._id || req.body?.userId,
      courseId,
      queryType: 'tutor',
      promptTokens: ragResult.promptTokens,
      contextTokens: ragResult.contextTokens,
      completionTokens: ragResult.completionTokens,
      cacheHit: false
    });

    // Write to Redis asynchronously (7-day TTL)
    setCachedAnswer(courseId, examType, message, ragResult);

    if (wantsSse) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.write(`event: meta\ndata: ${JSON.stringify({
        citations: ragResult.citations,
        confidenceScore: ragResult.confidenceScore,
        groundingLevel: ragResult.groundingLevel,
        cached: false,
        cacheHit: false,
        latencyMs,
        quota: req.quotaStatus
      })}\n\n`);
      res.write(`event: token\ndata: ${JSON.stringify({ token: ragResult.answerText })}\n\n`);
      res.write(`event: done\ndata: ${JSON.stringify({
        content: ragResult.answerText,
        citations: ragResult.citations,
        confidenceScore: ragResult.confidenceScore,
        groundingLevel: ragResult.groundingLevel,
        cached: false,
        cacheHit: false,
        latencyMs,
        quota: req.quotaStatus
      })}\n\n`);
      return res.end();
    }

    return res.status(200).json({
      success: true,
      cached: false,
      cacheHit: false,
      llmCalled: true,
      latencyMs,
      quota: req.quotaStatus,
      data: {
        answerText: ragResult.answerText,
        citations: ragResult.citations,
        confidenceScore: ragResult.confidenceScore,
        tokenCount: ragResult.tokenCount
      }
    });
  } catch (error) {
    console.error('chatWithTutor error:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to process tutor query.'
    });
  }
};

/**
 * GET /api/v1/tutor/cache-metrics
 */
const getTutorCacheMetrics = async (_req, res) => {
  const metrics = await getCacheMetrics();
  return res.status(200).json({
    success: true,
    data: {
      ...metrics,
      recentTokenLogs: getRecentUsageLogs(20)
    }
  });
};

module.exports = {
  chatWithTutor,
  getTutorCacheMetrics
};
