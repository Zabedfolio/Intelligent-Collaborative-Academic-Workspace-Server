const { z } = require('zod');
const Course = require('../models/Course');
const Exam = require('../models/Exam');
const { generateGroundedExam } = require('../services/examGeneratorService');
const { refreshStudentFeatureVector } = require('../services/profileVectorService');

const generateExamSchema = z.object({
  courseId: z.string().min(1, 'courseId is required'),
  mode: z.enum(['learn', 'practice', 'exam', 'revision']).default('practice'),
  examType: z.enum(['midterm', 'final']).default('midterm'),
  topic: z.string().trim().optional(),
  weakTopics: z.array(z.string().trim()).optional(),
  questionCount: z.number().int().min(1).max(30).optional(),
  durationMinutes: z.number().int().min(0).max(240).optional()
});

const submitObjectiveSchema = z.object({
  answers: z.record(z.union([z.number(), z.string()])).default({})
});

function createExamController(deps = {}) {
  const CourseModel = deps.Course || Course;
  const ExamModel = deps.Exam || Exam;
  const generateFn = deps.generateGroundedExam || generateGroundedExam;
  const refreshVectorFn = deps.refreshStudentFeatureVector || refreshStudentFeatureVector;

  async function generateExam(req, res) {
    try {
      const parsed = generateExamSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid exam generation payload'
        });
      }

      const { courseId, mode, examType, topic, weakTopics, questionCount, durationMinutes } =
        parsed.data;

      const course = await CourseModel.findById(courseId);
      if (!course) {
        return res.status(404).json({ success: false, error: 'Course not found' });
      }

      const defaultCount = mode === 'exam' ? 15 : mode === 'revision' ? 10 : 6;
      const defaultDuration = mode === 'exam' ? 45 : 0;

      const questions = await generateFn({
        course,
        mode,
        examType,
        topic,
        weakTopics,
        questionCount: questionCount || defaultCount
      });

      const modeLabel = mode.charAt(0).toUpperCase() + mode.slice(1);
      const examDoc = await ExamModel.create({
        courseId: course._id,
        studentId: req.user?.id || req.user?._id,
        mode,
        examType,
        title: `${course.courseCode || course.title} · ${examType.toUpperCase()} ${modeLabel}`,
        durationMinutes: durationMinutes ?? defaultDuration,
        questions
      });

      return res.status(201).json({
        success: true,
        exam: examDoc
      });
    } catch (error) {
      const status = error.statusCode || 500;
      return res.status(status).json({ success: false, error: error.message });
    }
  }

  async function getExamById(req, res) {
    try {
      const exam = await ExamModel.findById(req.params.id).lean();
      if (!exam) {
        return res.status(404).json({ success: false, error: 'Exam not found' });
      }
      return res.json({ success: true, exam });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  async function submitObjectiveAnswers(req, res) {
    try {
      const parsed = submitObjectiveSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: parsed.error.issues[0]?.message || 'Invalid answers payload'
        });
      }

      const exam = await ExamModel.findById(req.params.id);
      if (!exam) {
        return res.status(404).json({ success: false, error: 'Exam not found' });
      }

      const answers = parsed.data.answers || {};
      const breakdown = [];
      let totalObjective = 0;
      let correctCount = 0;

      for (const q of exam.questions || []) {
        const isObjective = q.type === 'mcq' || q.type === 'tf';
        if (!isObjective) continue;

        totalObjective += 1;
        const rawSelected = answers[q.questionId];
        const selectedOptionIndex =
          rawSelected !== undefined && rawSelected !== null && rawSelected !== ''
            ? Number(rawSelected)
            : null;
        const isCorrect =
          selectedOptionIndex !== null && selectedOptionIndex === q.correctOptionIndex;

        if (isCorrect) correctCount += 1;

        breakdown.push({
          questionId: q.questionId,
          selectedOptionIndex,
          correctOptionIndex: q.correctOptionIndex,
          isCorrect,
          explanation: q.explanation || '',
          citations: q.citations || []
        });
      }

      const scorePercent =
        totalObjective > 0 ? Math.round((correctCount / totalObjective) * 100) : 0;

      const submission = {
        correctCount,
        totalObjective,
        scorePercent,
        answers,
        submittedAt: new Date()
      };

      await ExamModel.findByIdAndUpdate(exam._id, {
        lastSubmission: submission
      });

      const studentId = req.user?.id || req.user?._id || exam.studentId;
      if (studentId) {
        Promise.resolve(refreshVectorFn(String(studentId))).catch((err) => {
          console.warn('[ProfileVector] Refresh after exam failed:', err.message);
        });
      }

      return res.json({
        success: true,
        ...submission,
        breakdown
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  return {
    generateExam,
    getExamById,
    submitObjectiveAnswers
  };
}

module.exports = {
  createExamController,
  ...createExamController()
};
