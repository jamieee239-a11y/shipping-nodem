const mongoose = require('mongoose');
const dns = require('node:dns');

// Prefer Google Public DNS for MongoDB SRV lookups, then fall back to system resolvers.
const systemDnsServers = dns.getServers();
dns.setServers([...new Set(['8.8.8.8', '8.8.4.4', ...systemDnsServers])]);

const MONGODB_URI = process.env.MONGODB_URI;

async function connectDB() {
  if (!MONGODB_URI) {
    throw new Error('MONGODB_URI is not set. Add it to your .env file (see .env.example).');
  }

  mongoose.set('strictQuery', true);

  mongoose.connection.on('connected', () => {
    console.log('MongoDB connected');
  });
  mongoose.connection.on('error', (err) => {
    console.error('MongoDB connection error:', err.message);
  });
  mongoose.connection.on('disconnected', () => {
    console.warn('MongoDB disconnected');
  });

  await mongoose.connect(MONGODB_URI, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 20,
    minPoolSize: 2,
    retryWrites: true,
    w: 'majority',
  });
}

async function disconnectDB() {
  await mongoose.disconnect();
}

module.exports = { connectDB, disconnectDB, mongoose };