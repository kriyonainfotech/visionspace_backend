import express from 'express';
import mongoose from 'mongoose';
import { registerAuth } from './auth.js';
import { startStudentReminders } from './student.js';

const app = express();
const port = Number(process.env.PORT ?? 3000);
const mongoUri = process.env.MONGODB_URI;
registerAuth(app);

app.get(['/', '/api/health'], (_request, response) => {
  const connected = mongoose.connection.readyState === 1;
  response.json({ api: 'online', database: connected ? 'connected' : 'disconnected' });
});

app.listen(port, '127.0.0.1', () => {
  console.log(`Vision Space API listening at http://127.0.0.1:${port}`);
});

try {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
  console.log('MongoDB connected');
  startStudentReminders();
} catch (error) {
  const codes = new Set([error.code, error.cause?.code]);
  for (const server of error.reason?.servers?.values() ?? []) {
    codes.add(server.error?.code);
    codes.add(server.error?.cause?.code);
  }
  const details = [error.name, ...[...codes].filter(Boolean)].join(', ');
  console.error(`MongoDB connection failed (${details}).`);
}
