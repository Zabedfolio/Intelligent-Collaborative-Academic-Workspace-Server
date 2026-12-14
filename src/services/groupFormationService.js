const Course = require('../models/Course');
const StudentProfile = require('../models/StudentProfile');
const Exam = require('../models/Exam');
const StudyGroup = require('../models/StudyGroup');
const Notification = require('../models/Notification');
const { synthesizeStudentVector } = require('./profileVectorService');

const MIN_GROUP_SIZE = 3;
const MAX_GROUP_SIZE = 6;
const TARGET_GROUP_SIZE = 4;
const MAX_GENERATIONS = 100;
const CONVERGENCE_PATIENCE = 15;

function euclideanDistance(a = [], b = []) {
  const len = Math.max(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    const diff = (Number(a[i]) || 0) - (Number(b[i]) || 0);
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

/**
 * Stage 1: K-Means Clustering into K ≈ N / 4 initial groups.
 */
function runKMeansClustering(students, k, maxIterations = 20) {
  const n = students.length;
  if (n === 0 || k <= 1) {
    return Array(n).fill(0);
  }

  const vectors = students.map((s) => s.featureVector?.compositeVector || []);
  const dims = Math.max(...vectors.map((v) => v.length), 1);

  // Deterministic spread initialization
  let centroids = Array.from({ length: k }, (_, idx) => {
    const sampleIdx = Math.min(n - 1, Math.floor((idx * n) / k));
    const v = vectors[sampleIdx];
    return Array.from({ length: dims }, (__, d) => Number(v[d]) || 0);
  });

  let assignments = Array(n).fill(0);

  for (let iter = 0; iter < maxIterations; iter += 1) {
    let changed = false;

    for (let i = 0; i < n; i += 1) {
      let bestCluster = 0;
      let bestDist = Infinity;
      for (let c = 0; c < k; c += 1) {
        const dist = euclideanDistance(vectors[i], centroids[c]);
        if (dist < bestDist) {
          bestDist = dist;
          bestCluster = c;
        }
      }
      if (assignments[i] !== bestCluster) {
        assignments[i] = bestCluster;
        changed = true;
      }
    }

    if (!changed && iter > 0) break;

    const sums = Array.from({ length: k }, () => Array(dims).fill(0));
    const counts = Array(k).fill(0);
    for (let i = 0; i < n; i += 1) {
      const c = assignments[i];
      counts[c] += 1;
      for (let d = 0; d < dims; d += 1) {
        sums[c][d] += Number(vectors[i][d]) || 0;
      }
    }

    centroids = centroids.map((old, c) =>
      counts[c] > 0 ? sums[c].map((val) => val / counts[c]) : old
    );
  }

  return assignments;
}

function getCommonAvailabilitySlots(members) {
  if (!members.length) return [];
  const slots = [];

  for (let h = 0; h < 168; h += 1) {
    const allFree = members.every((m) => Boolean(m.featureVector?.availabilityBitmask?.[h]));
    if (allFree) {
      slots.push({ day: Math.floor(h / 24), hour: h % 24 });
    }
  }
  return slots;
}

function evaluateGroup(members) {
  const commonAvailabilitySlots = getCommonAvailabilitySlots(members);
  const commonCount = commonAvailabilitySlots.length;
  // Rewards >= 2 common hours; smoothly scales up to 8+ hours
  const availabilityOverlapScore =
    commonCount >= 2 ? Math.min(1, 0.6 + (commonCount - 2) * 0.08) : commonCount * 0.2;

  // Skill Complementarity: strong (> 0.80) paired with needing help (< 0.50)
  const masteryMaps = members.map((m) => {
    const raw = m.featureVector?.topicMastery;
    return raw instanceof Map ? Object.fromEntries(raw.entries()) : raw || {};
  });

  const allTopics = Array.from(
    new Set(masteryMaps.flatMap((map) => Object.keys(map)))
  );

  const complementaryTopics = [];
  let skillComplementarityScore = 0.5;

  if (allTopics.length > 0) {
    let compCount = 0;
    for (const topic of allTopics) {
      const scores = masteryMaps.map((map) => Number(map[topic] ?? 0));
      const hasStrong = scores.some((s) => s > 0.8);
      const hasNeedsHelp = scores.some((s) => s < 0.5);
      if (hasStrong && hasNeedsHelp) {
        compCount += 1;
        complementaryTopics.push(topic);
      }
    }
    skillComplementarityScore = Math.min(1, compCount / allTopics.length + 0.25);
  }

  // SizeViolationPenalty: 0 when 3 <= |G| <= 6
  const size = members.length;
  let sizePenalty = 0;
  if (size < MIN_GROUP_SIZE) {
    sizePenalty = (MIN_GROUP_SIZE - size) * 1.5;
  } else if (size > MAX_GROUP_SIZE) {
    sizePenalty = (size - MAX_GROUP_SIZE) * 1.5;
  }

  return {
    commonAvailabilitySlots,
    availabilityOverlapScore: Number(availabilityOverlapScore.toFixed(4)),
    skillComplementarityScore: Number(skillComplementarityScore.toFixed(4)),
    complementaryTopics,
    sizePenalty
  };
}

/**
 * Evaluates chromosome C = [g_1, g_2, ..., g_N] with:
 * Fitness = w1 * AvailabilityOverlap(G) + w2 * SkillComplementarity(G) - w3 * SizeViolationPenalty(G)
 */
function evaluateChromosome(chromosome, students, weights = { w1: 0.45, w2: 0.4, w3: 2.0 }) {
  const groupsMap = new Map();
  for (let i = 0; i < chromosome.length; i += 1) {
    const g = chromosome[i];
    if (!groupsMap.has(g)) groupsMap.set(g, []);
    groupsMap.get(g).push(students[i]);
  }

  const groupMetrics = [];
  let sumAvail = 0;
  let sumComp = 0;
  let totalPenalty = 0;

  for (const [, members] of groupsMap.entries()) {
    const metrics = evaluateGroup(members);
    groupMetrics.push(metrics);
    sumAvail += metrics.availabilityOverlapScore;
    sumComp += metrics.skillComplementarityScore;
    totalPenalty += metrics.sizePenalty;
  }

  const groupCount = Math.max(1, groupMetrics.length);
  const avgAvail = sumAvail / groupCount;
  const avgComp = sumComp / groupCount;
  const fitness =
    weights.w1 * avgAvail + weights.w2 * avgComp - weights.w3 * totalPenalty;

  return {
    fitness: Number(fitness.toFixed(4)),
    avgAvail: Number(avgAvail.toFixed(4)),
    avgComp: Number(avgComp.toFixed(4)),
    totalPenalty
  };
}

function repairGroupSizes(chromosome, k) {
  const n = chromosome.length;
  if (n < MIN_GROUP_SIZE) return chromosome.map(() => 0);

  const next = [...chromosome];
  const getBuckets = () => {
    const map = new Map();
    for (let g = 0; g < k; g += 1) map.set(g, []);
    for (let i = 0; i < n; i += 1) {
      const g = next[i];
      if (!map.has(g)) map.set(g, []);
      map.get(g).push(i);
    }
    return map;
  };

  for (let pass = 0; pass < n * 2; pass += 1) {
    const buckets = getBuckets();
    const entries = Array.from(buckets.entries()).filter(([, list]) => list.length > 0);
    const oversized = entries.find(([, list]) => list.length > MAX_GROUP_SIZE);
    const undersized = entries.find(([, list]) => list.length < MIN_GROUP_SIZE);

    if (!oversized && !undersized) break;

    if (oversized && undersized) {
      const studentIdx = oversized[1][0];
      next[studentIdx] = undersized[0];
    } else if (oversized) {
      const target = entries.find(([, list]) => list.length < MAX_GROUP_SIZE);
      if (target) {
        next[oversized[1][0]] = target[0];
      } else {
        // Create a new group index
        const newGroupId = k;
        k += 1;
        next[oversized[1][0]] = newGroupId;
      }
    } else if (undersized) {
      // Merge undersized into smallest group that stays <= MAX_GROUP_SIZE, or take from largest > MIN_GROUP_SIZE
      const donor = entries.find(([, list]) => list.length > MIN_GROUP_SIZE);
      if (donor) {
        next[donor[1][0]] = undersized[0];
      } else {
        const receiver = entries.find(
          ([g, list]) => g !== undersized[0] && list.length + undersized[1].length <= MAX_GROUP_SIZE
        );
        if (receiver) {
          for (const idx of undersized[1]) next[idx] = receiver[0];
        } else {
          break;
        }
      }
    }
  }

  return next;
}

function tournamentSelect(population, scores, tournamentSize = 3) {
  let bestIdx = Math.floor(Math.random() * population.length);
  for (let i = 1; i < tournamentSize; i += 1) {
    const candidateIdx = Math.floor(Math.random() * population.length);
    if (scores[candidateIdx] > scores[bestIdx]) {
      bestIdx = candidateIdx;
    }
  }
  return population[bestIdx];
}

function uniformCrossover(parentA, parentB) {
  return parentA.map((gene, idx) => (Math.random() < 0.5 ? gene : parentB[idx]));
}

function mutateSwap(chromosome, k) {
  const mutated = [...chromosome];
  if (mutated.length < 2) return mutated;

  if (Math.random() < 0.7) {
    const i = Math.floor(Math.random() * mutated.length);
    const j = Math.floor(Math.random() * mutated.length);
    const temp = mutated[i];
    mutated[i] = mutated[j];
    mutated[j] = temp;
  } else {
    const i = Math.floor(Math.random() * mutated.length);
    mutated[i] = Math.floor(Math.random() * k);
  }
  return mutated;
}

/**
 * 2-Stage Study Group Optimizer:
 * Stage 1: K-Means initial clustering
 * Stage 2: Genetic Algorithm refinement (100 generations or convergence)
 */
function optimizeStudyGroups(students, options = {}) {
  const n = students.length;
  if (n === 0) return [];

  const targetK =
    n < MIN_GROUP_SIZE
      ? 1
      : Math.max(1, Math.min(Math.floor(n / MIN_GROUP_SIZE), Math.round(n / TARGET_GROUP_SIZE)));

  // Stage 1: K-Means seed chromosome
  const seedChromosome = repairGroupSizes(runKMeansClustering(students, targetK), targetK);

  const populationSize = options.populationSize || 24;
  const maxGenerations = options.maxGenerations || MAX_GENERATIONS;

  let population = [seedChromosome];
  for (let p = 1; p < populationSize; p += 1) {
    population.push(repairGroupSizes(mutateSwap(seedChromosome, targetK), targetK));
  }

  let bestChromosome = seedChromosome;
  let bestEval = evaluateChromosome(seedChromosome, students);
  let staleGenerations = 0;

  // Stage 2: Genetic Algorithm refinement
  for (let gen = 0; gen < maxGenerations; gen += 1) {
    const evals = population.map((chrom) => evaluateChromosome(chrom, students));
    const scores = evals.map((e) => e.fitness);

    let improved = false;
    for (let i = 0; i < population.length; i += 1) {
      if (scores[i] > bestEval.fitness) {
        bestEval = evals[i];
        bestChromosome = population[i];
        improved = true;
      }
    }

    staleGenerations = improved ? 0 : staleGenerations + 1;
    if (staleGenerations >= CONVERGENCE_PATIENCE) {
      break;
    }

    const nextPop = [bestChromosome]; // Elitism
    while (nextPop.length < populationSize) {
      const p1 = tournamentSelect(population, scores);
      const p2 = tournamentSelect(population, scores);
      let child = Math.random() < 0.8 ? uniformCrossover(p1, p2) : [...p1];
      if (Math.random() < 0.35) {
        child = mutateSwap(child, targetK);
      }
      nextPop.push(repairGroupSizes(child, targetK));
    }
    population = nextPop;
  }

  // Group students by final chromosome
  const grouped = new Map();
  for (let i = 0; i < bestChromosome.length; i += 1) {
    const g = bestChromosome[i];
    if (!grouped.has(g)) grouped.set(g, []);
    grouped.get(g).push(students[i]);
  }

  const groups = [];
  let groupNumber = 1;
  for (const [, members] of grouped.entries()) {
    const metrics = evaluateGroup(members);
    const groupFitness = Number(
      (
        0.45 * metrics.availabilityOverlapScore +
        0.4 * metrics.skillComplementarityScore
      ).toFixed(4)
    );

    groups.push({
      name: `Study Squad ${groupNumber}`,
      memberUserIds: members.map((m) => m.userId),
      fitnessScore: groupFitness,
      availabilityOverlapScore: metrics.availabilityOverlapScore,
      skillComplementarityScore: metrics.skillComplementarityScore,
      complementaryTopics: metrics.complementaryTopics,
      commonAvailabilitySlots: metrics.commonAvailabilitySlots
    });
    groupNumber += 1;
  }

  return groups;
}

/**
 * Forms study groups for a course, saves them to study_groups, and sends
 * automated in-app notifications to every assigned student.
 */
async function finalizeCourseStudyGroups(courseId, deps = {}) {
  const CourseModel = deps.Course || Course;
  const StudentProfileModel = deps.StudentProfile || StudentProfile;
  const ExamModel = deps.Exam || Exam;
  const StudyGroupModel = deps.StudyGroup || StudyGroup;
  const NotificationModel = deps.Notification || Notification;

  const course = await CourseModel.findById(courseId).lean();
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }

  const enrolledIds = (course.enrolledStudentIds || []).map((id) => String(id));
  const profiles = await StudentProfileModel.find({
    userId: { $in: enrolledIds },
    matchingOptIn: { $ne: false }
  }).lean();

  if (profiles.length === 0) {
    return [];
  }

  const topicSet = new Set();
  const examsMap = new Map();

  for (const profile of profiles) {
    const uid = String(profile.userId);
    const exams = await ExamModel.find({ studentId: uid, courseId: course._id }).lean();
    examsMap.set(uid, exams);
    for (const exam of exams) {
      for (const q of exam.questions || []) {
        if (q.topic) topicSet.add(q.topic.trim());
      }
    }
    for (const s of profile.skills || []) {
      if (s.tag) topicSet.add(s.tag.trim());
    }
  }

  const topicUniverse = Array.from(topicSet).sort();
  const students = profiles.map((profile) => {
    const uid = String(profile.userId);
    const featureVector = synthesizeStudentVector({
      studentProfile: profile,
      exams: examsMap.get(uid) || [],
      topicUniverse
    });
    return { ...profile, userId: uid, featureVector };
  });

  const optimizedGroups = optimizeStudyGroups(students);

  // Archive any previous active groups for this course before saving new ones
  await StudyGroupModel.updateMany(
    { courseId: course._id, status: 'active' },
    { $set: { status: 'archived' } }
  );

  const createdGroups = [];
  const notifications = [];

  for (const g of optimizedGroups) {
    const groupDoc = await StudyGroupModel.create({
      courseId: course._id,
      name: `${course.courseCode || course.title} · ${g.name}`,
      memberUserIds: g.memberUserIds,
      fitnessScore: g.fitnessScore,
      availabilityOverlapScore: g.availabilityOverlapScore,
      skillComplementarityScore: g.skillComplementarityScore,
      complementaryTopics: g.complementaryTopics,
      commonAvailabilitySlots: g.commonAvailabilitySlots,
      status: 'active'
    });
    createdGroups.push(groupDoc);

    for (const memberId of g.memberUserIds) {
      notifications.push({
        recipientId: memberId,
        type: 'study_group_assigned',
        title: 'Study Group Finalized',
        message: `You have been matched into ${groupDoc.name} (${g.memberUserIds.length} members, ${g.commonAvailabilitySlots.length} shared weekly hours).`,
        metadata: {
          courseId: course._id,
          studyGroupId: groupDoc._id,
          fitnessScore: g.fitnessScore
        }
      });
    }
  }

  if (notifications.length > 0) {
    await NotificationModel.insertMany(notifications);
  }

  return createdGroups;
}

module.exports = {
  MIN_GROUP_SIZE,
  MAX_GROUP_SIZE,
  runKMeansClustering,
  evaluateGroup,
  evaluateChromosome,
  repairGroupSizes,
  optimizeStudyGroups,
  finalizeCourseStudyGroups
};
