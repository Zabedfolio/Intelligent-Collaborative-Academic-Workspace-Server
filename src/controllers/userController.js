const User = require('../models/User');
const StudentProfile = require('../models/StudentProfile');
const TeacherProfile = require('../models/TeacherProfile');
const Course = require('../models/Course');
const {
  refreshStudentFeatureVector,
  generateCourseCompatibilityMatrix
} = require('../services/profileVectorService');
const {
  updateProfileSchema,
  availabilitySchema,
  lastScopeSchema
} = require('../validations/profileValidation');

/**
 * GET /api/v1/users/profile
 * Fetches extended student or teacher profile data for the authenticated user
 */
const getProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const role = req.user.role || 'student';

    // Fetch base user account
    let user = await User.findById(userId);
    if (!user) {
      // In case Better-Auth created the user with string ID
      user = await User.findOne({ email: req.user.email });
    }

    if (role === 'teacher') {
      let teacherProfile = await TeacherProfile.findOne({ userId });
      if (!teacherProfile) {
        teacherProfile = await TeacherProfile.create({
          userId,
          departmentName: user?.department || 'Department of Computer Science & Artificial Intelligence',
          designation: 'Associate Professor & AI Curriculum Chair'
        });
      }

      return res.json({
        success: true,
        user: {
          id: userId,
          name: req.user.name,
          email: req.user.email,
          role: 'teacher',
          image: req.user.image || '',
          bio: user?.bio || '',
          department: teacherProfile.departmentName,
          designation: teacherProfile.designation,
          officeHours: teacherProfile.officeHours,
          coursesTaught: teacherProfile.coursesTaught || []
        },
        profile: teacherProfile.toSafeObject()
      });
    }

    // Default to student
    let studentProfile = await StudentProfile.findOne({ userId });
    if (!studentProfile) {
      studentProfile = await StudentProfile.create({
        userId,
        departmentName: user?.department || 'Department of Computer Science & Engineering',
        currentSemesterName: user?.semester || 'Fall 2026',
        skills: [
          { tag: 'Python', confidence: 90 },
          { tag: 'Data Structures', confidence: 85 },
          { tag: 'Machine Learning', confidence: 80 }
        ],
        goals: [
          'Score an A grade in CS401 Machine Learning',
          'Master RAG vector retrieval pipelines and dense embeddings',
          'Form an active weekly peer review study group'
        ],
        availability: [
          { day: 1, slots: [18, 19, 20] }, // Mon 6-9 PM
          { day: 2, slots: [18, 19, 20] }, // Tue 6-9 PM
          { day: 3, slots: [18, 19, 20] }, // Wed 6-9 PM
          { day: 4, slots: [18, 19, 20] }, // Thu 6-9 PM
          { day: 6, slots: [9, 10, 11] }   // Sat 9 AM-12 PM
        ],
        lastScope: {
          departmentId: 'cse',
          departmentName: 'Department of Computer Science & Engineering',
          semesterId: 'fall-2026',
          semesterName: 'Fall 2026',
          courseId: 'cs401',
          courseName: 'Advanced Machine Learning & Neural Networks',
          examType: 'midterm'
        }
      });
    }

    return res.json({
      success: true,
      user: {
        id: userId,
        name: req.user.name,
        email: req.user.email,
        role: 'student',
        image: req.user.image || '',
        bio: user?.bio || '',
        department: studentProfile.departmentName,
        semester: studentProfile.currentSemesterName,
        skills: studentProfile.skills,
        goals: studentProfile.goals,
        availability: studentProfile.availability,
        lastScope: studentProfile.lastScope
      },
      profile: studentProfile.toSafeObject()
    });
  } catch (error) {
    console.error('Error fetching profile:', error);
    return res.status(500).json({ success: false, error: 'Internal server error while fetching profile' });
  }
};

/**
 * PUT /api/v1/users/profile
 * Validates and updates user and student/teacher profile
 */
const updateProfile = async (req, res) => {
  try {
    const parseResult = updateProfileSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: 'Validation failed',
        details: parseResult.error.flatten().fieldErrors
      });
    }

    const userId = req.user.id;
    const role = req.user.role || 'student';
    const payload = parseResult.data;

    // Update base User record
    const userUpdate = {};
    if (payload.name) userUpdate.name = payload.name;
    if (payload.bio !== undefined) userUpdate.bio = payload.bio;
    if (payload.department) userUpdate.department = payload.department;
    if (payload.semester) userUpdate.semester = payload.semester;

    await User.findOneAndUpdate(
      { $or: [{ _id: userId }, { email: req.user.email }] },
      { $set: userUpdate },
      { new: true }
    );

    if (role === 'teacher') {
      const teacherUpdate = {};
      if (payload.department || payload.departmentName) {
        teacherUpdate.departmentName = payload.department || payload.departmentName;
      }
      if (payload.designation !== undefined) teacherUpdate.designation = payload.designation;
      if (payload.officeHours !== undefined) teacherUpdate.officeHours = payload.officeHours;
      if (payload.coursesTaught) teacherUpdate.coursesTaught = payload.coursesTaught;

      const updatedTeacher = await TeacherProfile.findOneAndUpdate(
        { userId },
        { $set: teacherUpdate },
        { new: true, upsert: true }
      );

      return res.json({
        success: true,
        message: 'Teacher profile updated successfully',
        profile: updatedTeacher.toSafeObject()
      });
    }

    // Student profile update
    const studentUpdate = {};
    if (payload.department || payload.departmentName) {
      studentUpdate.departmentName = payload.department || payload.departmentName;
    }
    if (payload.departmentId) studentUpdate.departmentId = payload.departmentId;
    if (payload.semester || payload.currentSemesterName) {
      studentUpdate.currentSemesterName = payload.semester || payload.currentSemesterName;
    }
    if (payload.currentSemesterId) studentUpdate.currentSemesterId = payload.currentSemesterId;

    if (payload.skills) {
      // Normalize skills array into [{ tag, confidence }]
      studentUpdate.skills = payload.skills.map((s) => {
        if (typeof s === 'string') return { tag: s, confidence: 80 };
        return { tag: s.tag, confidence: s.confidence !== undefined ? s.confidence : 80 };
      });
    }

    if (payload.goals || payload.learningGoals) {
      studentUpdate.goals = payload.goals || payload.learningGoals;
    }

    if (payload.lastScope) {
      studentUpdate.lastScope = payload.lastScope;
    }

    const updatedStudent = await StudentProfile.findOneAndUpdate(
      { userId },
      { $set: studentUpdate },
      { new: true, upsert: true }
    );

    return res.json({
      success: true,
      message: 'Student profile updated successfully',
      profile: updatedStudent.toSafeObject()
    });
  } catch (error) {
    console.error('Error updating profile:', error);
    return res.status(500).json({ success: false, error: 'Internal server error while updating profile' });
  }
};

/**
 * PUT /api/v1/users/availability
 * Updates weekly 7x24 availability matrix for collaborative study matching
 */
const updateAvailability = async (req, res) => {
  try {
    const parseResult = availabilitySchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid availability matrix format',
        details: parseResult.error.flatten().fieldErrors
      });
    }

    const userId = req.user.id;
    const { availability } = parseResult.data;

    // Clean and sort slots
    const normalizedAvailability = availability.map((daySlot) => ({
      day: daySlot.day,
      slots: Array.from(new Set(daySlot.slots)).sort((a, b) => a - b)
    }));

    const updatedProfile = await StudentProfile.findOneAndUpdate(
      { userId },
      { $set: { availability: normalizedAvailability } },
      { new: true, upsert: true }
    );

    return res.json({
      success: true,
      message: 'Availability matrix updated successfully',
      availability: updatedProfile.availability
    });
  } catch (error) {
    console.error('Error updating availability:', error);
    return res.status(500).json({ success: false, error: 'Internal server error while updating availability' });
  }
};

/**
 * PUT /api/v1/users/scope
 * Persists student's last selected academic scope (Department -> Semester -> Course -> Exam Target)
 */
const updateLastScope = async (req, res) => {
  try {
    const parseResult = lastScopeSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid scope data',
        details: parseResult.error.flatten().fieldErrors
      });
    }

    const userId = req.user.id;
    const scopeData = parseResult.data;

    const updatedProfile = await StudentProfile.findOneAndUpdate(
      { userId },
      { $set: { lastScope: scopeData } },
      { new: true, upsert: true }
    );

    return res.json({
      success: true,
      message: 'Active academic scope persisted successfully',
      lastScope: updatedProfile.lastScope
    });
  } catch (error) {
    console.error('Error updating lastScope:', error);
    return res.status(500).json({ success: false, error: 'Internal server error while updating last scope' });
  }
};

/**
 * GET /api/v1/users/scope/options
 * Returns user-enrolled departments, semesters, and courses in a lightweight structured tree,
 * along with the student's persisted lastScope.
 */
const getScopeOptions = async (req, res) => {
  try {
    const userId = req.user.id;
    const role = req.user.role || 'student';

    const courseQuery = { active: true };
    if (role === 'student') {
      const enrolledCount = await Course.countDocuments({
        active: true,
        enrolledStudentIds: userId
      });
      if (enrolledCount > 0) {
        courseQuery.enrolledStudentIds = userId;
      }
    }

    const courses = await Course.find(courseQuery)
      .select('courseCode title departmentId semesterId contextLastUpdated aiConfig')
      .populate('departmentId', 'name code')
      .populate('semesterId', 'name code year term')
      .sort({ courseCode: 1 })
      .lean();

    const deptMap = new Map();

    for (const course of courses) {
      const deptDoc = course.departmentId;
      const semDoc = course.semesterId;
      if (!deptDoc || !semDoc) continue;

      const deptId = String(deptDoc._id);
      const semId = String(semDoc._id);

      if (!deptMap.has(deptId)) {
        deptMap.set(deptId, {
          id: deptId,
          name: deptDoc.name,
          code: deptDoc.code || '',
          semesters: new Map()
        });
      }

      const deptEntry = deptMap.get(deptId);
      if (!deptEntry.semesters.has(semId)) {
        deptEntry.semesters.set(semId, {
          id: semId,
          name: semDoc.name,
          code: semDoc.code || '',
          courses: []
        });
      }

      deptEntry.semesters.get(semId).courses.push({
        id: String(course._id),
        courseCode: course.courseCode,
        title: course.title,
        contextLastUpdated: course.contextLastUpdated,
        aiConfig: {
          strictCourseMode: course.aiConfig?.strictCourseMode ?? true,
          cumulativeFinalScope: course.aiConfig?.cumulativeFinalScope ?? false
        }
      });
    }

    const departments = Array.from(deptMap.values()).map((dept) => ({
      id: dept.id,
      name: dept.name,
      code: dept.code,
      semesters: Array.from(dept.semesters.values())
    }));

    const studentProfile = await StudentProfile.findOne({ userId }).select('lastScope').lean();

    return res.json({
      success: true,
      departments,
      lastScope: studentProfile?.lastScope || null
    });
  } catch (error) {
    console.error('Error fetching scope options:', error);
    return res.status(500).json({
      success: false,
      error: 'Internal server error while fetching scope options'
    });
  }
};

/**
 * PATCH /api/v1/users/matching/opt-in
 * Allows a student to opt in or opt out of automated study group matching at any time
 */
const updateMatchingOptIn = async (req, res) => {
  try {
    const userId = req.user.id;
    const { matchingOptIn, preferredGroupSize } = req.body || {};

    if (typeof matchingOptIn !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: 'matchingOptIn (boolean) is required'
      });
    }

    const update = { matchingOptIn };
    if (preferredGroupSize !== undefined) {
      const size = Number(preferredGroupSize);
      if (Number.isNaN(size) || size < 2 || size > 8) {
        return res.status(400).json({
          success: false,
          error: 'preferredGroupSize must be between 2 and 8'
        });
      }
      update.preferredGroupSize = size;
    }

    const updated = await StudentProfile.findOneAndUpdate(
      { userId },
      { $set: update },
      { new: true, upsert: true }
    );

    if (matchingOptIn) {
      await refreshStudentFeatureVector(userId).catch(() => {});
    }

    return res.json({
      success: true,
      matchingOptIn: updated.matchingOptIn,
      preferredGroupSize: updated.preferredGroupSize
    });
  } catch (error) {
    console.error('Error updating matching opt-in:', error);
    return res.status(500).json({
      success: false,
      error: 'Internal server error while updating matching preference'
    });
  }
};

/**
 * GET /api/v1/users/matching/compatibility?courseId=...
 * Returns compatibility matrix between opted-in students in the specified course
 */
const getCourseCompatibility = async (req, res) => {
  try {
    const { courseId } = req.query;
    if (!courseId) {
      return res.status(400).json({ success: false, error: 'courseId query parameter is required' });
    }

    const result = await generateCourseCompatibilityMatrix(courseId);
    return res.json({ success: true, ...result });
  } catch (error) {
    const status = error.statusCode || 500;
    return res.status(status).json({ success: false, error: error.message });
  }
};

module.exports = {
  getProfile,
  updateProfile,
  updateAvailability,
  updateLastScope,
  getScopeOptions,
  updateMatchingOptIn,
  getCourseCompatibility
};

