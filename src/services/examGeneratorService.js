const crypto = require('crypto');
const axios = require('axios');
const mongoose = require('mongoose');
const ResourceChunk = require('../models/ResourceChunk');
const { buildExamScopeFilter } = require('./scopeFilter');

async function fetchApprovedCourseChunks({
  courseId,
  examType = 'midterm',
  cumulativeFinalScope = false,
  topic,
  weakTopics = [],
  limit = 12,
  ResourceChunkModel = ResourceChunk
}) {
  const scopeFilter = buildExamScopeFilter({ courseId, examType, cumulativeFinalScope });
  const matchStage = {
    courseId: new mongoose.Types.ObjectId(String(courseId)),
    examType: scopeFilter.examType,
    approvalStatus: 'approved'
  };

  if (Array.isArray(weakTopics) && weakTopics.length > 0) {
    matchStage.topic = { $in: weakTopics };
  } else if (topic && topic.trim()) {
    matchStage.topic = new RegExp(topic.trim(), 'i');
  }

  const pipeline = [
    { $match: matchStage },
    {
      $lookup: {
        from: 'resources',
        localField: 'resourceId',
        foreignField: '_id',
        as: 'resource'
      }
    },
    {
      $unwind: {
        path: '$resource',
        preserveNullAndEmptyArrays: true
      }
    },
    {
      $match: {
        $or: [
          { resource: { $exists: false } },
          { 'resource.status': 'active', 'resource.approvalStatus': 'approved' }
        ]
      }
    },
    { $limit: limit },
    {
      $project: {
        _id: 1,
        resourceId: 1,
        pageNo: 1,
        topic: 1,
        chunkText: 1,
        resourceTitle: { $ifNull: ['$resource.title', '$resource.fileName'] }
      }
    }
  ];

  return ResourceChunkModel.aggregate(pipeline);
}

function buildExamGenerationPrompt({ courseTitle, mode, examType, questionCount, chunks }) {
  const chunkBlock = chunks
    .map(
      (c, i) =>
        `[ChunkIndex: ${i} | doc: ${c.resourceTitle || 'Course Material'} | page: ${c.pageNo} | topic: ${c.topic || 'General'}]\n${c.chunkText}`
    )
    .join('\n\n');

  return [
    `Generate ${questionCount} ${mode} study questions for "${courseTitle}" (${examType} scope) strictly from the approved course chunks below.`,
    'Do NOT include any out-of-syllabus concepts.',
    'Return valid JSON with key "questions" as an array of objects, each having:',
    '- "type": one of "mcq", "tf", "short", "broad", "scenario"',
    '- "topic": string',
    '- "difficulty": "easy" | "medium" | "hard"',
    '- "questionText": string',
    '- "options": array of strings (4 options for mcq, ["True", "False"] for tf, [] for short/broad/scenario)',
    '- "correctOptionIndex": number (0-based index for mcq/tf, null otherwise)',
    '- "explanation": string citing the exact document and page number',
    '- "rubricCriteria": array of strings (for short/broad/scenario)',
    '- "chunkIndices": array of integer ChunkIndex values used to create this question',
    '',
    '--- APPROVED COURSE CHUNKS ---',
    chunkBlock
  ].join('\n');
}

async function callOpenAIExamGenerator(prompt) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is required to generate AI exam questions');
  }

  const response = await axios.post(
    'https://api.openai.com/v1/chat/completions',
    {
      model: process.env.TUTOR_LLM_MODEL || 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content:
            'You are an academic exam designer. Generate syllabus-grounded questions strictly from provided course chunks and output valid JSON only.'
        },
        { role: 'user', content: prompt }
      ],
      response_format: { type: 'json_object' },
      temperature: 0.3,
      timeout: 60000
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    }
  );

  const rawContent = response.data?.choices?.[0]?.message?.content || '{}';
  const parsed = JSON.parse(rawContent);
  return Array.isArray(parsed.questions) ? parsed.questions : [];
}

function normalizeGeneratedQuestions(rawQuestions, chunks) {
  return rawQuestions.map((q, idx) => {
    const indices = Array.isArray(q.chunkIndices) && q.chunkIndices.length > 0 ? q.chunkIndices : [0];
    const matchedChunks = indices
      .map((ci) => chunks[Number(ci)])
      .filter(Boolean);

    const effectiveChunks = matchedChunks.length > 0 ? matchedChunks : [chunks[0]].filter(Boolean);

    return {
      questionId: q.questionId || `q_${crypto.randomUUID().slice(0, 8)}_${idx + 1}`,
      type: ['mcq', 'tf', 'short', 'broad', 'scenario'].includes(q.type) ? q.type : 'mcq',
      topic: q.topic || effectiveChunks[0]?.topic || 'General',
      difficulty: ['easy', 'medium', 'hard'].includes(q.difficulty) ? q.difficulty : 'medium',
      questionText: q.questionText,
      options: Array.isArray(q.options) ? q.options : [],
      correctOptionIndex:
        typeof q.correctOptionIndex === 'number' ? q.correctOptionIndex : undefined,
      explanation: q.explanation || '',
      rubricCriteria: Array.isArray(q.rubricCriteria) ? q.rubricCriteria : [],
      sourceChunkIds: effectiveChunks.map((c) => c._id),
      citations: effectiveChunks.map((c) => ({
        resourceId: c.resourceId,
        resourceTitle: c.resourceTitle || 'Course Material',
        pageNo: c.pageNo
      }))
    };
  });
}

async function generateGroundedExam({
  course,
  mode,
  examType,
  topic,
  weakTopics = [],
  questionCount = 8,
  deps = {}
}) {
  const fetchChunksFn = deps.fetchApprovedCourseChunks || fetchApprovedCourseChunks;
  const llmGenerateFn = deps.callOpenAIExamGenerator || callOpenAIExamGenerator;

  const chunks = await fetchChunksFn({
    courseId: course._id,
    examType,
    cumulativeFinalScope: course.aiConfig?.cumulativeFinalScope ?? false,
    topic,
    weakTopics,
    limit: 12
  });

  if (!chunks.length) {
    const err = new Error(
      `No approved course materials found for ${course.title} (${examType} scope).`
    );
    err.statusCode = 400;
    throw err;
  }

  const prompt = buildExamGenerationPrompt({
    courseTitle: course.title,
    mode,
    examType,
    questionCount,
    chunks
  });

  const rawQuestions = await llmGenerateFn(prompt);
  return normalizeGeneratedQuestions(rawQuestions, chunks);
}

module.exports = {
  fetchApprovedCourseChunks,
  buildExamGenerationPrompt,
  normalizeGeneratedQuestions,
  generateGroundedExam
};
