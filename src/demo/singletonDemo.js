const DatabaseManager = require('../utils/DatabaseManager');

// Simulate two different client modules requesting the database manager
function clientOneAuthModule() {
  const db1 = DatabaseManager.getInstance();
  console.log('Client 1 (AuthModule) acquired DatabaseManager:', db1.getStatus());
  return db1;
}

function clientTwoCourseModule() {
  const db2 = DatabaseManager.getInstance();
  console.log('Client 2 (CourseModule) acquired DatabaseManager:', db2.getStatus());
  return db2;
}

console.log('--- Singleton Pattern Demo ---');
const instance1 = clientOneAuthModule();
const instance2 = clientTwoCourseModule();

console.log('instance1 === instance2 ->', instance1 === instance2);

try {
  console.log('Attempting direct instantiation with new DatabaseManager()...');
  new DatabaseManager();
} catch (err) {
  console.log('Blocked direct instantiation:', err.message);
}
