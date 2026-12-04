import { spawn } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

let exitCode = 1;
const db = new PGlite();
const postgres = new PGLiteSocketServer({
  db,
  host: '127.0.0.1',
  port: 0,
  maxConnections: 10,
});

try {
  await postgres.start();
  const [, port] = postgres.getServerConn().split(':');
  const databaseUrl = `postgres://postgres:postgres@127.0.0.1:${port}/bastiao_test`;
  const testFiles = process.argv.slice(2);
  console.log(`PostgreSQL de teste descartável iniciado em 127.0.0.1:${port}`);

  const tests = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--test',
      '--test-concurrency=1',
      ...(testFiles.length ? testFiles : ['tests/*.test.js']),
    ], {
      stdio: 'inherit',
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
      },
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
  exitCode = tests ?? 1;
} catch (error) {
  console.error(`Teste isolado falhou: ${error.message}`);
} finally {
  await postgres.stop();
  await db.close();
}

process.exitCode = exitCode;
