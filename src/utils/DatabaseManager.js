const mongoose = require('mongoose');

class DatabaseManager {
  static #instance = null;
  #connection = null;
  #isConnecting = false;

  constructor() {
    // JavaScript does not support true private constructors,
    // so we prevent direct instantiation if an instance already exists.
    if (DatabaseManager.#instance) {
      throw new Error('Singleton violation: Use DatabaseManager.getInstance() instead of new DatabaseManager().');
    }
  }

  static getInstance() {
    if (!DatabaseManager.#instance) {
      DatabaseManager.#instance = new DatabaseManager();
    }
    return DatabaseManager.#instance;
  }

  async connect() {
    if (this.#connection) {
      return this.#connection;
    }

    if (this.#isConnecting) {
      return mongoose.connection;
    }

    try {
      this.#isConnecting = true;
      const connUri = process.env.MONGODB_URI;
      if (!connUri) {
        throw new Error('MONGODB_URI environment variable is not defined.');
      }

      const conn = await mongoose.connect(connUri, {
        dbName: process.env.MONGODB_DB_NAME || 'icaw-db'
      });

      this.#connection = conn;
      console.log(`MongoDB Connected (Singleton): ${conn.connection.host}/${conn.connection.name}`);
      return this.#connection;
    } catch (error) {
      console.error(`MongoDB connection error: ${error.message}`);
      // Non-fatal exit in development, allows server to retry
      return null;
    } finally {
      this.#isConnecting = false;
    }
  }

  getStatus() {
    return {
      initialized: Boolean(DatabaseManager.#instance),
      connected: mongoose.connection.readyState === 1,
      readyState: mongoose.connection.readyState,
      dbName: mongoose.connection?.name || process.env.MONGODB_DB_NAME || 'icaw-db'
    };
  }
}

module.exports = DatabaseManager;
