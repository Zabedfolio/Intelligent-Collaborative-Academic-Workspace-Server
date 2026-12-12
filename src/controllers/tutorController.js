const { z } = require('zod');
const Course = require('../models/Course');
const Resource = require('../models/Resource');
const TutorSession = require('../models/TutorSession');
const UsageLog = require('../models/UsageLog');
const { generateEmbeddingsInBatches } = require('../services/ingestion/embeddingService');
const {
  SIMILARITY_THRESHOLD,
  DEFAULT_TOP_K,
  buildScopedCacheKey,
  buildStrictTutorPrompt,
  buildOutOfScopeReply,
  computeConfidence,
  formatCitations,
  retrieveVectorChunks,
  getCachedTutorResponse,
  setCachedTutorResponse,
  streamOpenAIChat
} = require('../services/tutorRagService');

const tutorChatSchema = z.object({
  courseId: z.string().min(1, 'courseId is required'),
  examType: z.enum(['midterm', 'final', 'general']).default('midterm'),
  message: z.string().trim().min(1, 'Question message is required').max(2000),
  sessionId: z.string().optional()
});

function writeSseEvent(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function isUserEnrolledInCourse(user, course) {
  if (!user || !course) return false;
  if (user.role === 'admin' || user.role === 'teacher') return true;
  const userId = String(user.id || user._id);
  const enrolled = Array.isArray(course.enrolledStudentIds) ? course.enrolledStudentIds : [];
  return enrolled.some((id) => String(id) === userId);
}

function createTutorController(deps = {}) {
  const CourseModel = deps.Course || Course;
  const ResourceModel = deps.Resource || Resource;
  const TutorSessionModel = deps.TutorSession || TutorSession;
  const UsageLogModel = deps.UsageLog || UsageLog;
  const embedFn = deps.embedQuery || ((text) => generateEmbeddingsInBatches([text]));
  const retrieveFn = deps.retrieveVectorChunks || retrieveVectorChunks;
  const getCacheFn = deps.getCachedTutorResponse || getCachedTutorResponse;
  const setCacheFn = deps.setCachedTutorResponse || setCachedTutorResponse;
  const streamLlmFn = deps.streamOpenAIChat || streamOpenAIChat;

  async function persistSessionAndUsage({
    session,
    userId,
    courseId,
    examType,
    userMessage,
    assistantContent,
    citations,
    confidenceScore,
    usage,
    model,
    cached,
    latencyMs
  }) {
    const now = new Date();
    let savedSession = session;

    if (savedSession) {
      savedSession.messages.push(
        { role: 'user', content: userMessage, createdAt: now },
        {
          role: 'assistant',
          content: assistantContent,
          citations,
          confidenceScore,
          createdAt: new Date()
        }
      );
      await savedSession.save();
    } else {
      savedSession = await TutorSessionModel.create({
        studentId: userId,
        courseId,
        examType,
        messages: [
          { role: 'user', content: userMessage, createdAt: now },
          {
            role: 'assistant',
            content: assistantContent,
            citations,
            confidenceScore,
            createdAt: new Date()
          }
        ]
      });
    }

    // Fire-and-forget async token usage log
    Promise.resolve(
      UsageLogModel.create({
        userId,
        courseId,
        sessionId: savedSession?._id,
        model: model || process.env.TUTOR_LLM_MODEL || 'gpt-4o-mini',
        promptTokens: usage?.promptTokens || 0,
        completionTokens: usage?.completionTokens || 0,
        totalTokens: usage?.totalTokens || 0,
        cached: Boolean(cached),
        latencyMs
      })
    ).catch((err) => {
      console.warn('[TutorUsageLog] Failed to log token usage:', err.message);
    });

    return savedSession;
  }

  async function chatStream(req, res) {
    const startTime = Date.now();
    const parsed = tutorChatSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message || 'Invalid tutor chat request'
      });
    }

    const { courseId, examType, message, sessionId } = parsed.data;
    const userId = req.user.id || req.user._id;

    try {
      const course = await CourseModel.findById(courseId);
      if (!course) {
        return res.status(404).json({ success: false, error: 'Course not found' });
      }

      // NFR-16: Verify student enrollment
      if (!isUserEnrolledInCourse(req.user, course)) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: You must be enrolled in this course to use the AI Tutor.'
        });
      }

      // Initialize SSE stream
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const activeResourceCount = await ResourceModel.countDocuments({
        courseId: course._id,
        status: 'active',
        approvalStatus: 'approved'
      });

      if (activeResourceCount === 0) {
        const emptyReply = buildOutOfScopeReply(course.title);
        writeSseEvent(res, 'meta', {
          emptyCourse: true,
          citations: [],
          confidenceScore: 0,
          groundingLevel: 'Low Grounding',
          cached: false
        });
        writeSseEvent(res, 'token', { token: emptyReply });
        writeSseEvent(res, 'done', {
          content: emptyReply,
          citations: [],
          confidenceScore: 0,
          groundingLevel: 'Low Grounding',
          emptyCourse: true
        });
        return res.end();
      }

      const existingSession = sessionId
        ? await TutorSessionModel.findOne({ _id: sessionId, studentId: userId, courseId: course._id })
        : null;

      // Check scoped Redis cache
      const cacheKey = buildScopedCacheKey(course._id, examType, message);
      const cachedPayload = await getCacheFn(cacheKey);
      if (cachedPayload) {
        writeSseEvent(res, 'meta', {
          citations: cachedPayload.citations || [],
          confidenceScore: cachedPayload.confidenceScore || 0,
          groundingLevel: cachedPayload.groundingLevel || 'Moderate Grounding',
          cached: true
        });
        writeSseEvent(res, 'token', { token: cachedPayload.content });

        const saved = await persistSessionAndUsage({
          session: existingSession,
          userId,
          courseId: course._id,
          examType,
          userMessage: message,
          assistantContent: cachedPayload.content,
          citations: cachedPayload.citations || [],
          confidenceScore: cachedPayload.confidenceScore || 0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          model: 'cache',
          cached: true,
          latencyMs: Date.now() - startTime
        });

        writeSseEvent(res, 'done', {
          sessionId: String(saved._id),
          content: cachedPayload.content,
          citations: cachedPayload.citations || [],
          confidenceScore: cachedPayload.confidenceScore || 0,
          groundingLevel: cachedPayload.groundingLevel || 'Moderate Grounding',
          cached: true
        });
        return res.end();
      }

      // Generate query vector embedding
      const [queryEmbedding] = await embedFn(message);

      // Retrieve top-k chunks clamped to maxContextTokens
      const maxContextTokens = course.aiConfig?.maxContextTokens || 2500;
      const cumulativeFinalScope = course.aiConfig?.cumulativeFinalScope ?? false;

      const chunks = await retrieveFn({
        courseId: course._id,
        examType,
        cumulativeFinalScope,
        queryEmbedding,
        topK: DEFAULT_TOP_K,
        maxContextTokens
      });

      const { score: confidenceScore, groundingLevel } = computeConfidence(chunks);

      // FR-8: Below similarity threshold -> bypass LLM and return explicit out-of-scope notice
      if (!chunks.length || confidenceScore < SIMILARITY_THRESHOLD) {
        const outOfScopeReply = buildOutOfScopeReply(course.title);
        writeSseEvent(res, 'meta', {
          citations: [],
          confidenceScore,
          groundingLevel: 'Low Grounding',
          outOfScope: true,
          cached: false
        });
        writeSseEvent(res, 'token', { token: outOfScopeReply });

        const saved = await persistSessionAndUsage({
          session: existingSession,
          userId,
          courseId: course._id,
          examType,
          userMessage: message,
          assistantContent: outOfScopeReply,
          citations: [],
          confidenceScore,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          model: 'guardrail-bypass',
          cached: false,
          latencyMs: Date.now() - startTime
        });

        writeSseEvent(res, 'done', {
          sessionId: String(saved._id),
          content: outOfScopeReply,
          citations: [],
          confidenceScore,
          groundingLevel: 'Low Grounding',
          outOfScope: true
        });
        return res.end();
      }

      const citations = formatCitations(chunks);
      writeSseEvent(res, 'meta', {
        citations,
        confidenceScore,
        groundingLevel,
        cached: false
      });

      const systemPrompt = buildStrictTutorPrompt(course.title, chunks);
      const history = existingSession?.messages || [];

      const llmResult = await streamLlmFn({
        systemPrompt,
        userMessage: message,
        history,
        onToken: (token) => {
          writeSseEvent(res, 'token', { token });
        }
      });

      // Cache successful grounded response
      await setCacheFn(cacheKey, {
        content: llmResult.content,
        citations,
        confidenceScore,
        groundingLevel
      });

      const saved = await persistSessionAndUsage({
        session: existingSession,
        userId,
        courseId: course._id,
        examType,
        userMessage: message,
        assistantContent: llmResult.content,
        citations,
        confidenceScore,
        usage: llmResult.usage,
        model: llmResult.model,
        cached: false,
        latencyMs: Date.now() - startTime
      });

      writeSseEvent(res, 'done', {
        sessionId: String(saved._id),
        content: llmResult.content,
        citations,
        confidenceScore,
        groundingLevel,
        cached: false
      });
      return res.end();
    } catch (error) {
      if (!res.headersSent) {
        return res.status(500).json({ success: false, error: error.message });
      }
      writeSseEvent(res, 'error', { error: error.message || 'Streaming error' });
      return res.end();
    }
  }

  async function getCourseSessions(req, res) {
    try {
      const userId = req.user.id || req.user._id;
      const { courseId } = req.query;
      const query = { studentId: userId };
      if (courseId) query.courseId = courseId;

      const sessions = await TutorSessionModel.find(query)
        .sort({ updatedAt: -1 })
        .limit(10)
        .lean();

      return res.json({ success: true, sessions });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  return {
    chatStream,
    getCourseSessions
  };
}

module.exports = {
  createTutorController,
  ...createTutorController()
};
