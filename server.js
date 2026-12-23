import express from 'express';
import mongoose from 'mongoose';
import { registerAuth } from './auth.js';
import { connectDatabase, logMongoError } from './db.js';
import { startStudentReminders } from './student.js';

const app = express();
const port = Number(process.env.PORT ?? 3000);

app.use('/api', async (req, res, next) => {
  if (req.path === '/health') return next();
  try {
    await connectDatabase();
    next();
  } catch (error) {
    logMongoError(error);
    res.status(503).json({ error: 'Database is unavailable.' });
  }
});

registerAuth(app);

app.get(['/', '/api/health'], async (_request, response) => {
  try {
    await connectDatabase();
  } catch (error) {
    logMongoError(error);
  }
  const connected = mongoose.connection.readyState === 1;
  response.json({ api: 'online', database: connected ? 'connected' : 'disconnected' });
});

app.listen(port, '127.0.0.1', () => {
  console.log(`Vision Space API listening at http://127.0.0.1:${port}`);
});

connectDatabase()
  .then(() => startStudentReminders())
  .catch((error) => logMongoError(error));
