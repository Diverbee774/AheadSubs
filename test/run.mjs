import { spawnSync } from 'node:child_process';
const cases = [
  'logic.test.mjs', 'regression-1.3.mjs', 'transport.test.mjs', 'rpc-contract.test.mjs',
  'provider-api.test.mjs', 'provider-settings.test.mjs', 'provider-routing.test.mjs',
  'worker-pool.test.mjs', 'progress.test.mjs', 'translation-pool.test.mjs', 'timing.test.mjs', 'profile-store.test.mjs',
];
for (const name of cases) {
  console.log('\n=== ' + name + ' ===');
  const result = spawnSync(process.execPath, ['test/' + name], { stdio: 'inherit', timeout: 15000 });
  if (result.error) { console.error(result.error.message); process.exit(1); }
  if (result.status !== 0) process.exit(result.status || 1);
}
console.log('\nAll offline tests passed; no real provider requests.');
