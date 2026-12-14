const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  optimizeStudyGroups,
  finalizeCourseStudyGroups
} = require('../src/services/groupFormationService');
const { buildAvailabilityBitmask } = require('../src/services/profileVectorService');

function makeStudent(id, strongTopic, weakTopic, commonHours = [18, 19, 20]) {
  const availabilityBitmask = buildAvailabilityBitmask([{ day: 1, slots: commonHours }]);
  const topicMastery = {
    [strongTopic]: 0.92,
    [weakTopic]: 0.35
  };

  return {
    userId: id,
    featureVector: {
      topicMastery,
      availabilityBitmask,
      goalVector: [0.5, 0.5],
      preferredGroupSize: 4,
      compositeVector: [topicMastery[strongTopic], topicMastery[weakTopic], ...availabilityBitmask]
    }
  };
}

describe('Study Group Formation Optimizer (K-Means + GA)', () => {
  it('forms groups of 3-6 members with >= 2 common free hours and complementary skills', () => {
    const students = [
      makeStudent('s1', 'Graphs', 'DP', [18, 19, 20]),
      makeStudent('s2', 'DP', 'Graphs', [18, 19, 21]),
      makeStudent('s3', 'Graphs', 'DP', [18, 19, 22]),
      makeStudent('s4', 'DP', 'Graphs', [18, 19, 20]),
      makeStudent('s5', 'Graphs', 'DP', [10, 11, 12]),
      makeStudent('s6', 'DP', 'Graphs', [10, 11, 13]),
      makeStudent('s7', 'Graphs', 'DP', [10, 11, 14]),
      makeStudent('s8', 'DP', 'Graphs', [10, 11, 12])
    ];

    const groups = optimizeStudyGroups(students, { maxGenerations: 60 });

    assert.equal(groups.length, 2);
    const allAssigned = new Set();

    for (const g of groups) {
      assert.ok(
        g.memberUserIds.length >= 3 && g.memberUserIds.length <= 6,
        `Group size ${g.memberUserIds.length} outside [3, 6]`
      );
      assert.ok(
        g.commonAvailabilitySlots.length >= 2,
        `Expected >= 2 shared hours, got ${g.commonAvailabilitySlots.length}`
      );
      assert.ok(g.complementaryTopics.length >= 1, 'Expected complementary topics');
      for (const uid of g.memberUserIds) allAssigned.add(uid);
    }

    assert.equal(allAssigned.size, 8, 'Every student must be assigned');
  });

  it('finalizes course groups and sends automated in-app notifications to all members', async () => {
    const createdGroups = [];
    const insertedNotifications = [];
    let archivedCalled = false;

    const deps = {
      Course: {
        findById: () => ({
          lean: async () => ({
            _id: 'course_1',
            courseCode: 'CS401',
            title: 'Machine Learning',
            enrolledStudentIds: ['u1', 'u2', 'u3', 'u4']
          })
        })
      },
      StudentProfile: {
        find: () => ({
          lean: async () => [
            {
              userId: 'u1',
              matchingOptIn: true,
              skills: [{ tag: 'Trees', confidence: 92 }, { tag: 'SVM', confidence: 35 }],
              availability: [{ day: 2, slots: [18, 19, 20] }],
              goals: ['Ace midterm']
            },
            {
              userId: 'u2',
              matchingOptIn: true,
              skills: [{ tag: 'Trees', confidence: 30 }, { tag: 'SVM', confidence: 90 }],
              availability: [{ day: 2, slots: [18, 19, 20] }],
              goals: ['Ace midterm']
            },
            {
              userId: 'u3',
              matchingOptIn: true,
              skills: [{ tag: 'Trees', confidence: 88 }, { tag: 'SVM', confidence: 40 }],
              availability: [{ day: 2, slots: [18, 19] }],
              goals: ['Practice SVM']
            },
            {
              userId: 'u4',
              matchingOptIn: true,
              skills: [{ tag: 'Trees', confidence: 45 }, { tag: 'SVM', confidence: 85 }],
              availability: [{ day: 2, slots: [18, 19] }],
              goals: ['Practice Trees']
            }
          ]
        })
      },
      Exam: {
        find: () => ({ lean: async () => [] })
      },
      StudyGroup: {
        updateMany: async () => {
          archivedCalled = true;
        },
        create: async (doc) => {
          const saved = { _id: `grp_${createdGroups.length + 1}`, ...doc };
          createdGroups.push(saved);
          return saved;
        }
      },
      Notification: {
        insertMany: async (docs) => {
          insertedNotifications.push(...docs);
          return docs;
        }
      }
    };

    const groups = await finalizeCourseStudyGroups('course_1', deps);

    assert.equal(archivedCalled, true);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].memberUserIds.length, 4);
    assert.equal(insertedNotifications.length, 4);
    assert.equal(insertedNotifications[0].type, 'study_group_assigned');
  });
});
