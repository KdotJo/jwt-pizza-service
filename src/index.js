const app = require('./service.js');
const logger = require('./logger.js');

process.on('unhandledRejection', (reason) => {
  logger.unhandledErrorLogger(reason instanceof Error ? reason : new Error(String(reason)));
});

process.on('uncaughtException', (err) => {
  logger.unhandledErrorLogger(err);
  console.error('Uncaught exception', err);
  // Give the log a moment to reach Grafana, then exit so ECS restarts the task
  setTimeout(() => process.exit(1), 1000);
});

const port = process.argv[2] || 3000;
app.listen(port, () => {
  console.log(`Server started on port ${port}`);
});
