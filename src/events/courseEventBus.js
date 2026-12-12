const EventEmitter = require('events');

class CourseEventBus extends EventEmitter {}

const courseEventBus = new CourseEventBus();

const COURSE_EVENTS = {
  RESOURCE_ADDED: 'resource.added',
  RESOURCE_REPLACED: 'resource.replaced',
  RESOURCE_DELETED: 'resource.deleted',
  RESOURCE_METADATA_UPDATED: 'resource.metadata_updated'
};

module.exports = {
  courseEventBus,
  COURSE_EVENTS
};
