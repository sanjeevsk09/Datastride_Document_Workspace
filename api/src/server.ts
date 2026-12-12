import { config } from './config';
import { connectDb } from './db';
import { createApp } from './app';
import { startJobs } from './jobs';
import { seedDemoUsers } from './seed';

async function main() {
  await connectDb(config.mongoUrl);
  if (config.seedOnStart) {
    await seedDemoUsers();
    console.log('Demo users ensured.');
  }
  startJobs();
  createApp().listen(config.port, () => console.log(`API listening on :${config.port}`));
}

main().catch((err) => {
  console.error('Failed to start', err);
  process.exit(1);
});
