import mongoose from 'mongoose';

const globalState = globalThis.__visionSpaceMongo ??= {
  promise: null,
  listenersAttached: false,
  loggedConnected: false,
};

export function logMongoError(error) {
  const codes = new Set([error?.code, error?.cause?.code]);
  for (const server of error?.reason?.servers?.values() ?? []) {
    codes.add(server.error?.code);
    codes.add(server.error?.cause?.code);
  }
  const details = [error?.name, ...[...codes].filter(Boolean)].join(', ');
  console.error(`MongoDB connection failed (${details || 'UnknownError'}).`);
}

function attachListeners() {
  if (globalState.listenersAttached) return;
  globalState.listenersAttached = true;
  mongoose.connection.on('disconnected', () => {
    globalState.promise = null;
    globalState.loggedConnected = false;
  });
  mongoose.connection.on('error', () => {
    globalState.promise = null;
    globalState.loggedConnected = false;
  });
}

export async function connectDatabase() {
  attachListeners();
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (globalState.promise) return globalState.promise;

  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    throw Object.assign(new Error('MONGODB_URI is not set.'), { status: 503 });
  }

  const pending = mongoose.connection.readyState === 2
    ? mongoose.connection.asPromise()
    : mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: 10_000,
      connectTimeoutMS: 10_000,
      socketTimeoutMS: 45_000,
      maxPoolSize: 10,
    });

  globalState.promise = pending
    .then(() => {
      if (!globalState.loggedConnected) {
        globalState.loggedConnected = true;
        console.log('MongoDB connected');
      }
      return mongoose.connection;
    })
    .catch((error) => {
      globalState.promise = null;
      globalState.loggedConnected = false;
      throw error;
    });

  return globalState.promise;
}
