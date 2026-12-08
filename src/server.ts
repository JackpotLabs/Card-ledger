import { createApp } from './app';
import { createPool, migrate } from './db';

async function main() {
  const pool = createPool();
  await migrate(pool);
  const port = Number(process.env.PORT ?? 3000);
  createApp(pool).listen(port, () => console.log(`card-ledger listening on :${port}`));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
