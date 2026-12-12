const DatabaseManager = require('../utils/DatabaseManager');

const connectDB = async () => {
  const dbManager = DatabaseManager.getInstance();
  return dbManager.connect();
};

module.exports = connectDB;

